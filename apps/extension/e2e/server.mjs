/**
 * The other end of the browser test: one HTTPS server that is every host the
 * browser talks to. Chromium is started with every hostname resolved here (see
 * run.mjs), so the production build of the extension reaches this instead of
 * marksyncr.com, and the test pages live on made-up hosts of their own.
 *
 * It plays three parts:
 * - marksyncr.com: the vault API, storing ciphertext rows the way the real one
 *   does (it never sees a plaintext item, which the test asserts).
 * - *.example.test: sign-in and checkout pages of the usual kinds.
 * - js.stripe.com: one-field card iframes, standing in for a payment
 *   processor's. The extension only ever sees a hostname; nothing here is, or
 *   talks to, Stripe.
 */

import { createServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const page = (title, body) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<style>
  body { font: 16px system-ui, sans-serif; margin: 40px; }
  label { display: block; margin: 12px 0; }
  input, select, button { font: inherit; padding: 6px 8px; }
  input { width: 280px; }
  iframe { display: block; width: 320px; height: 44px; border: 1px solid #999; margin: 8px 0; }
</style></head><body><h1>${title}</h1>
${body}
</body></html>`;

const PAGES = {
  // An ordinary form that posts and lands on another page.
  '/login': page(
    'Sign in',
    `<form method="post" action="/welcome">
      <label>Email <input id="user" name="email" type="email" autocomplete="username"></label>
      <label>Password <input id="pass" name="password" type="password" autocomplete="current-password"></label>
      <button id="eye" type="button" aria-label="Show password">eye</button>
      <a id="forgot" href="/forgot">Forgot password?</a>
      <button id="go" type="submit">Sign in</button>
    </form>`
  ),
  '/welcome': page('Welcome', '<p id="landed">You are signed in.</p>'),
  '/forgot': page('Reset', '<p>Reset your password.</p>'),

  // A single-page app: no form element, no navigation, a button of its own.
  '/spa': page(
    'App sign in',
    `<div>
      <label>Username <input id="user" name="username"></label>
      <label>Password <input id="pass" type="password"></label>
      <button id="eye" type="button" title="Toggle password visibility">show</button>
      <div id="go" role="button" tabindex="0" style="display:inline-block;padding:8px 14px;background:#ddd">Log in</div>
      <p id="out"></p>
    </div>
    <script>
      document.getElementById('eye').onclick = () => {
        const p = document.getElementById('pass');
        p.type = p.type === 'password' ? 'text' : 'password';
      };
      document.getElementById('go').onclick = () => {
        document.getElementById('out').textContent = 'signed in';
      };
    </script>`
  ),

  // Two steps: the username on one page, the password alone on the next.
  '/step1': page(
    'Step 1',
    `<form method="get" action="/step2">
      <label>Email <input id="user" name="email" type="email"></label>
      <button id="go" type="submit">Next</button>
    </form>`
  ),
  '/step2': page(
    'Step 2',
    `<form method="post" action="/welcome">
      <label>Password <input id="pass" name="password" type="password"></label>
      <button id="go" type="submit">Sign in</button>
    </form>`
  ),

  '/change': page(
    'Change password',
    `<form method="post" action="/welcome">
      <label>Current <input id="cur" type="password" autocomplete="current-password"></label>
      <label>New <input id="new1" type="password" autocomplete="new-password"></label>
      <label>Again <input id="new2" type="password" autocomplete="new-password"></label>
      <button id="go" type="submit">Change password</button>
    </form>`
  ),

  // A site with passkeys. The test plays the site's server: it makes the
  // challenges and checks what comes back.
  '/passkey': page(
    'Passkeys',
    `<form><label>Email <input id="user" name="email" autocomplete="username webauthn"></label></form>
    <script>
      const bytes = (text) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
      window.outcome = null;
      const settle = (promise) => {
        window.outcome = null;
        promise.then(
          (cred) => { window.last = cred; window.outcome = cred.toJSON(); },
          (err) => { window.outcome = { error: err.name }; }
        );
      };
      window.register = (challenge, rpId, exclude = []) => settle(navigator.credentials.create({ publicKey: {
        challenge: bytes(challenge), rp: { id: rpId, name: 'Key Shop' },
        user: { id: bytes('dXNlci0x'), name: 'lee@example.com', displayName: 'Lee' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        excludeCredentials: exclude.map((id) => ({ type: 'public-key', id: bytes(id) })),
        extensions: { credProps: true },
      } }));
      window.signIn = (challenge, rpId, extra = {}) => settle(navigator.credentials.get({
        ...extra, publicKey: { challenge: bytes(challenge), rpId },
      }));
    </script>`
  ),
  '/address': page(
    'Delivery',
    `<form method="post" action="/thanks">
      <label>First name <input id="fn" autocomplete="given-name"></label>
      <label>Last name <input id="ln" autocomplete="family-name"></label>
      <label>Street <input id="st" autocomplete="address-line1"></label>
      <label>City <input id="ct" autocomplete="address-level2"></label>
    </form>`
  ),

  // A sign-up the way most sites write one: no autocomplete hints at all, and
  // the states arrive once a country is chosen.
  '/register': page(
    'Join us',
    `<form method="post" action="/welcome">
      <label>First name <input id="fn" name="first_name"></label>
      <label>Last name <input id="ln" name="last_name"></label>
      <label>Email <input id="user" name="email" type="email"></label>
      <label>Country <select id="co" name="country"><option value="">Choose</option><option>Poland</option><option>United States</option></select></label>
      <label>State <select id="sa" name="state"><option value="">Choose a country</option></select></label>
      <label>Password <input id="pass" name="password" type="password"></label>
      <label>Confirm password <input id="pass2" name="password_confirm" type="password"></label>
      <button id="go" type="submit">Create account</button>
    </form>
    <script>
      document.getElementById('co').onchange = (e) => setTimeout(() => {
        document.getElementById('sa').innerHTML = e.target.value === 'United States'
          ? '<option value="">Choose</option><option>Alaska</option><option>California</option>' : '';
      }, 200);
    </script>`
  ),
  // The shortest sign-up there is.
  '/join': page(
    'Start',
    `<form method="post" action="/welcome">
      <label>Email <input id="user" name="email" type="email"></label>
      <label>Password <input id="pass" name="password" type="password"></label>
      <button id="go" type="submit">Sign up</button>
    </form>`
  ),

  // A checkout with the whole card in the page.
  '/checkout': page(
    'Checkout',
    `<form method="post" action="/thanks">
      <label>Name on card <input id="name" autocomplete="cc-name"></label>
      <label>Card number <input id="num" autocomplete="cc-number" inputmode="numeric"></label>
      <label>Expiry <input id="exp" autocomplete="cc-exp" placeholder="MM / YY"></label>
      <label>CVC <input id="cvc" autocomplete="cc-csc"></label>
      <button id="go" type="submit">Pay now</button>
    </form>`
  ),
  '/thanks': page('Thanks', '<p id="landed">Order placed.</p>'),

  // One form that makes an account and takes a card.
  '/join-and-pay': page(
    'Join and pay',
    `<form method="post" action="/thanks">
      <label>Email <input id="email" type="email" autocomplete="username"></label>
      <label>Choose a password <input id="newpass" type="password" autocomplete="new-password"></label>
      <label>Card number <input id="num" autocomplete="cc-number" inputmode="numeric"></label>
      <label>Expiry <input id="exp" autocomplete="cc-exp" placeholder="MM / YY"></label>
      <label>CVC <input id="cvc" autocomplete="cc-csc"></label>
      <button id="go" type="submit">Create account and pay</button>
    </form>`
  ),

  // A checkout that keeps each card field in a processor's own iframe.
  '/split': page(
    'Checkout',
    `<p>Card</p>
    <iframe id="f-number" src="https://js.stripe.com/frame/number"></iframe>
    <iframe id="f-expiry" src="https://js.stripe.com/frame/expiry"></iframe>
    <iframe id="f-cvc" src="https://js.stripe.com/frame/cvc"></iframe>
    <button id="go" type="button">Place order</button>
    <p id="out"></p>
    <script>document.getElementById('go').onclick = () => { document.getElementById('out').textContent = 'placed'; };</script>`
  ),
};

/** A processor's one-field frame. It tells the server what it holds, for the test to read. */
function framePage(kind) {
  const attrs = {
    number: 'autocomplete="cc-number" placeholder="Card number"',
    expiry: 'autocomplete="cc-exp" placeholder="MM / YY"',
    cvc: 'autocomplete="cc-csc" placeholder="CVC"',
  }[kind];
  if (!attrs) return null;
  return `<!doctype html><html><head><meta charset="utf-8">
<style>html,body{margin:0;height:100%}input{width:100%;height:100%;box-sizing:border-box;border:0;font:16px system-ui;padding:0 8px}</style>
</head><body><input id="f" ${attrs}>
<script>
  const f = document.getElementById('f');
  const tell = () => fetch('/frame-value?kind=${kind}&value=' + encodeURIComponent(f.value)).catch(() => {});
  f.addEventListener('input', tell);
  f.addEventListener('change', tell);
</script></body></html>`;
}

function makeCertificate() {
  const dir = mkdtempSync(join(tmpdir(), 'marksyncr-e2e-cert-'));
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '2',
      '-subj',
      '/CN=marksyncr-e2e',
    ],
    { stdio: 'ignore' }
  );
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

/**
 * Start the server.
 * @returns {Promise<{ port: number, state: Object, close: () => Promise<void> }>}
 */
export async function startServer() {
  /** Everything the "API" holds, exposed so the test can assert on it. */
  const state = {
    meta: null,
    items: new Map(),
    frames: {},
    requests: [],
    failNextUpdateWith: null,
    /** Milliseconds to hold every list of items back, or 0. */
    itemsDelayMs: 0,
    /** Answers for Bitwarden's hosts: (path, body, headers) => { status, body }. */
    bitwarden: null,
    /** Status to refuse this many batches of items with, before taking them. */
    refuseBatches: 0,
    /** Rows of the vault sent out so far. */
    rowsSent: 0,
    /** Status to answer every list of items with, or null for the items. */
    failItemsWith: null,
  };

  const json = (res, status, body) => {
    res.writeHead(status, {
      'content-type': 'application/json',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': '*',
      'access-control-allow-methods': '*',
    });
    res.end(JSON.stringify(body));
  };
  const html = (res, body) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
  };
  const readBody = (req) =>
    new Promise((resolve) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => resolve(raw));
    });
  const publicRow = (row) => ({ ...row });

  const server = createServer(makeCertificate(), async (req, res) => {
    const host = String(req.headers.host || '').split(':')[0];
    const url = new URL(req.url, `https://${host}`);
    const path = url.pathname;

    if (req.method === 'OPTIONS') return json(res, 204, {});

    // Bitwarden's cloud, as far as an import needs it.
    if (/^(identity|api)\.bitwarden\.com$/.test(host) && state.bitwarden) {
      const answer = state.bitwarden(path, await readBody(req), req.headers);
      return json(res, answer.status, answer.body);
    }

    if (host === 'marksyncr.com') {
      const raw = await readBody(req);
      state.requests.push({ method: req.method, path, raw });
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        return json(res, 400, { error: 'Invalid JSON body' });
      }

      // Enough of a session for the popup to show its signed-in tabs.
      if (path === '/api/auth/session') {
        return json(res, 200, { user: { id: 'e2e-user', email: 'tester@example.test' } });
      }

      if (path === '/api/vault/meta') {
        if (req.method === 'GET') {
          return json(
            res,
            200,
            state.meta ? { exists: true, meta: state.meta } : { exists: false, meta: null }
          );
        }
        state.meta = body;
        return json(res, 200, { success: true });
      }

      if (path === '/api/vault/items') {
        if (req.method === 'GET') {
          // A vault that is slow to arrive, or a server that is restarting.
          if (state.itemsDelayMs) await new Promise((r) => setTimeout(r, state.itemsDelayMs));
          if (state.failItemsWith) return json(res, state.failItemsWith, { error: 'forced' });
          const trash = url.searchParams.get('trash') === '1';
          const offset = Number(url.searchParams.get('offset')) || 0;
          const limit = Number(url.searchParams.get('limit')) || 1000;
          const since = url.searchParams.get('since');
          const rows = [...state.items.values()].filter(
            (row) => Boolean(row.deleted_at) === trash && (!since || row.updated_at > since)
          );
          state.rowsSent += rows.slice(offset, offset + limit).length;
          const page = rows.slice(offset, offset + limit);
          return json(res, 200, { items: page.map(publicRow), paged: true });
        }
        const incoming = Array.isArray(body?.items) ? body.items : [body];
        for (const row of incoming) {
          if (!UUID_RE.test(row?.id) || !Number.isInteger(row.type) || !row.ciphertext || !row.iv) {
            return json(res, 400, { error: 'A valid item is required' });
          }
        }
        if (Array.isArray(body?.items) && state.refuseBatches > 0) {
          state.refuseBatches -= 1;
          return json(res, 503, { error: 'forced' });
        }
        let created = 0;
        const made = [];
        for (const row of incoming) {
          if (state.items.has(row.id)) continue;
          const stored = {
            ...row,
            revision: 1,
            deleted_at: null,
            updated_at: new Date().toISOString(),
          };
          state.items.set(row.id, stored);
          made.push(stored);
          created += 1;
        }
        if (Array.isArray(body?.items)) {
          return json(res, 201, { items: made, created, already: incoming.length - created });
        }
        if (!created) return json(res, 409, { error: 'Item already exists' });
        return json(res, 201, { item: publicRow(made[0]) });
      }

      const itemPath = path.match(/^\/api\/vault\/items\/([^/]+)$/);
      if (itemPath) {
        const row = state.items.get(itemPath[1]);
        if (!row) return json(res, 404, { error: 'Item not found' });
        if (req.method === 'PUT') {
          if (state.failNextUpdateWith) {
            const status = state.failNextUpdateWith;
            state.failNextUpdateWith = null;
            return json(res, status, { error: 'forced' });
          }
          if (body.revision !== row.revision) return json(res, 409, { error: 'Stale revision' });
          Object.assign(row, {
            ciphertext: body.ciphertext,
            iv: body.iv,
            type: body.type,
            revision: row.revision + 1,
            updated_at: new Date().toISOString(),
          });
          return json(res, 200, { item: publicRow(row) });
        }
        if (req.method === 'PATCH') {
          row.updated_at = new Date().toISOString();
          row.deleted_at = body.action === 'trash' ? row.updated_at : null;
          row.revision += 1;
          return json(res, 200, { item: publicRow(row) });
        }
        if (req.method === 'DELETE') {
          state.items.delete(itemPath[1]);
          return json(res, 200, { success: true });
        }
      }
      return json(res, 404, { error: 'Not found' });
    }

    if (path === '/frame-value') {
      state.frames[url.searchParams.get('kind')] = url.searchParams.get('value') || '';
      return json(res, 200, { ok: true });
    }
    if (path.startsWith('/frame/')) {
      const body = framePage(path.slice('/frame/'.length));
      if (body) return html(res, body);
    }
    if (req.method === 'POST') await readBody(req);
    if (PAGES[path]) return html(res, PAGES[path]);

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    state,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
