/**
 * Passkeys: answering a page that asks for one.
 *
 * The page half (src/passkey/page.js) stands in for `navigator.credentials` and
 * passes the request here through the content script. This decides whether it
 * is ours to answer, asks the person in a window of our own, and only then
 * makes or uses a key:
 *
 * - The site is the one the *browser* says sent the message (`sender`), never
 *   one named in it. A page may only ask about its own domain or a parent of
 *   it, exactly as the browser's own implementation insists.
 * - Every use is confirmed by a click in an extension window, which a page can
 *   neither draw over nor press.
 * - The private key does not leave the background. The page gets a signature.
 *
 * "Not ours" is `{ fallback: true }`: the page half then hands the request to
 * the browser, or to another password manager, as if this one were not here.
 */

import browser from 'webextension-polyfill';
import {
  COSE_ES256,
  createItem,
  createPasskey,
  passkeyId,
  passkeysOf,
  signWithPasskey,
} from '@marksyncr/vault';
import {
  getFreshItems,
  getUnlockedItems,
  getVaultStatus,
  isVerified,
  saveItem,
  vaultExists,
  verifyPassword,
} from './vault-session.js';
import { getAutofillPrefs, isExtensionPage, topFrameUrl } from './autofill.js';
import { isPublicSuffix, loginMatchScore, sameSite } from '../autofill/match.js';

const FALLBACK = Object.freeze({ fallback: true });
/** Port name the content script opens for one request. */
export const PASSKEY_PORT = 'marksyncr-passkey';
/** Port name of the window that asks the person (src/passkey/PasskeyPrompt.jsx). */
export const PASSKEY_WINDOW_PORT = 'marksyncr-passkey-window';
const WINDOW = Object.freeze({ width: 400, height: 560 });

const refuse = (name, message) => ({ error: { name, message } });
const denied = () =>
  refuse('NotAllowedError', 'The operation either timed out or was not allowed.');

/**
 * The origin and site a request may be for, or null when it may not be made.
 * @param {browser.Runtime.MessageSender} sender
 * @param {string} [asked] the rpId in the request; the page's own host if absent
 */
export function siteOf(sender, asked) {
  let url;
  try {
    url = new URL(sender?.url);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const local = host === 'localhost' || host.endsWith('.localhost');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return null;
  // An address has no domain for a passkey to belong to.
  if (/^[\d.]+$/.test(host) || host.startsWith('[')) return null;
  const rpId = String(asked || host).toLowerCase();
  const own = rpId === host;
  const parent = host.endsWith(`.${rpId}`) && !isPublicSuffix(rpId);
  return own || parent ? { origin: url.origin, rpId, host } : null;
}

/** Stored passkeys that could answer a sign-in request, newest first. */
export function matchingPasskeys(items, { rpId, allow }) {
  const wanted = new Set(allow || []);
  const found = [];
  for (const item of items) {
    for (const passkey of passkeysOf(item)) {
      if (passkey.rpId !== rpId) continue;
      if (wanted.size > 0 ? !wanted.has(passkeyId(passkey)) : passkey.discoverable === 'false') {
        continue;
      }
      found.push({ item, passkey });
    }
  }
  return found.sort((a, b) =>
    String(b.passkey.creationDate).localeCompare(String(a.passkey.creationDate))
  );
}

/**
 * Passkeys kept for the site that it did not ask for. A site names the ones it
 * knows, so these are for another account, or were removed there.
 */
function unaskedPasskeys(items, request) {
  const asked = new Set(matchingPasskeys(items, request).map(({ passkey }) => passkey));
  return items.flatMap((item) =>
    passkeysOf(item)
      .filter((passkey) => passkey.rpId === request.rpId && !asked.has(passkey))
      .map((passkey) => ({ item, passkey }))
  );
}

/** What a person needs to tell one passkey from another. No key material. */
function describe({ item, passkey }) {
  return {
    id: passkeyId(passkey),
    itemId: item.id,
    name: item.name || passkey.rpName || passkey.rpId,
    user: passkey.userName || passkey.userDisplayName || item.login?.username || '',
    reprompt: !isVerified(item),
  };
}

/** Logins a new passkey could be kept with, best first. */
function homesFor(items, request) {
  return items
    .map((item) => ({
      item,
      score:
        loginMatchScore(item, request.origin) +
        (item.login?.username && item.login.username === request.userName ? 4 : 0),
    }))
    .filter(({ item }) => loginMatchScore(item, request.origin) > 0)
    .sort((a, b) => b.score - a.score)
    .map(({ item }) => ({
      id: item.id,
      name: item.name || request.rpId,
      user: item.login?.username || '',
      same: Boolean(item.login?.username) && item.login.username === request.userName,
      replaces: passkeysOf(item).some((passkey) => sameAccount(passkey, request)),
    }));
}

const sameAccount = (passkey, request) =>
  passkey.rpId === request.rpId && passkey.userHandle === request.userHandle;

/* ---------- requests waiting for the person ---------- */

/** @type {Map<string, Object>} */
const waiting = new Map();

function settle(id, answer) {
  const request = waiting.get(id);
  if (!request) return;
  waiting.delete(id);
  clearTimeout(request.timer);
  if (request.windowId !== undefined) browser.windows.remove(request.windowId).catch(() => {});
  request.resolve(answer);
}

const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Our windows that are open now, by the id of the question in them. */
const openWindows = new Map();
/** How long a window gets to find the worker that took over. */
const WINDOW_WAIT_MS = 3000;

/** A window of ours says which question it is showing, for as long as it is open. */
function onWindowPort(port) {
  const windowId = port.sender?.tab?.windowId;
  if (!isExtensionPage(port.sender) || windowId === undefined) return;
  let id = null;
  port.onMessage.addListener((message) => {
    id = String(message?.id || '');
    openWindows.set(id, windowId);
  });
  port.onDisconnect.addListener(() => openWindows.delete(id));
}

/** The browser window in which a question is still open, if it is. */
async function windowAsking(id) {
  for (const end = Date.now() + WINDOW_WAIT_MS; Date.now() < end; ) {
    if (openWindows.has(id)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return openWindows.get(id);
}

/**
 * Open the window that asks. Resolves with what the page is to be told.
 *
 * @param {Object} request
 * @param {{ resume?: string, asking?: (id: string) => void }} [link] `asking`
 *   is told the question's id once it is being put to the person; `resume` is
 *   that id coming back, after the worker that asked was stopped.
 */
async function ask(request, { resume, asking } = {}) {
  // One question per tab. A page that asks again has given up on the last one.
  for (const [id, other] of waiting) {
    if (other.tabId === request.tabId) settle(id, denied());
  }
  const resumed = Boolean(resume) && UUID_RE.test(resume) && !waiting.has(resume);
  const id = resumed ? resume : globalThis.crypto.randomUUID();
  const answer = new Promise((resolve) => {
    waiting.set(id, {
      ...request,
      resolve,
      timer: setTimeout(() => settle(id, denied()), request.timeout),
    });
  });
  request.onCancel(() => settle(id, denied()));
  asking?.(id);

  if (resumed) {
    const windowId = await windowAsking(id);
    const held = waiting.get(id);
    // Closed while no worker was running to see it: that was a no.
    if (windowId === undefined) settle(id, denied());
    else if (held) held.windowId = windowId;
    return answer;
  }

  try {
    const at = await browser.windows.get(request.browserWindowId).catch(() => null);
    const created = await browser.windows.create({
      url: browser.runtime.getURL(`passkey/index.html#${id}`),
      type: 'popup',
      ...WINDOW,
      ...(at?.width
        ? {
            left: Math.round(at.left + (at.width - WINDOW.width) / 2),
            top: Math.round(at.top + Math.max(0, at.height - WINDOW.height) / 3),
          }
        : {}),
    });
    const held = waiting.get(id);
    if (held) held.windowId = created.id;
    else browser.windows.remove(created.id).catch(() => {});
  } catch {
    settle(id, FALLBACK);
  }
  return answer;
}

/** Between one and ten minutes, whatever the page says: it has to be readable. */
function patience(timeout) {
  const ms = Number(timeout) || 5 * 60 * 1000;
  return Math.min(10 * 60 * 1000, Math.max(60 * 1000, ms));
}

/**
 * Whether to answer at all, and for which site.
 * @returns {Promise<{ site?: Object, answer?: Object }>}
 */
async function admit(payload, sender) {
  if (!sender?.tab || (sender.id && sender.id !== browser.runtime.id)) return { answer: FALLBACK };
  const site = siteOf(sender, payload?.rpId);
  // An rpId that is not the page's own may still be valid (related origins),
  // and is for the browser to judge.
  if (!site) return { answer: FALLBACK };
  if (sender.frameId) {
    const top = await topFrameUrl(sender.tab.id);
    if (!top || !sameSite(top, sender.url)) return { answer: FALLBACK };
  }
  if (!(await getAutofillPrefs()).passkeys) return { answer: FALLBACK };
  if (!(await vaultExists())) return { answer: FALLBACK };
  return { site };
}

const common = (payload, sender, site, onCancel) => ({
  ...site,
  tabId: sender.tab.id,
  browserWindowId: sender.tab.windowId,
  challenge: String(payload.challenge || ''),
  timeout: patience(payload.timeout),
  onCancel,
});

/** `navigator.credentials.create({ publicKey })` */
export async function createForPage(payload, sender, onCancel = () => {}, link = {}) {
  // A security key was asked for by name, or an algorithm this cannot do.
  if (payload?.attachment === 'cross-platform') return FALLBACK;
  const algorithms = Array.isArray(payload?.algorithms) ? payload.algorithms : [];
  if (algorithms.length > 0 && !algorithms.includes(COSE_ES256)) return FALLBACK;
  const { site, answer } = await admit(payload, sender);
  if (!site) return answer;
  return ask({
    ...common(payload, sender, site, onCancel),
    kind: 'create',
    rpName: String(payload.rpName || '').slice(0, 200),
    userHandle: String(payload.userHandle || ''),
    userName: String(payload.userName || '').slice(0, 300),
    userDisplayName: String(payload.userDisplayName || '').slice(0, 300),
    exclude: Array.isArray(payload.exclude) ? payload.exclude.map(String) : [],
  }, link);
}

/**
 * The vault's items, to look for a passkey in. What this device holds may be
 * older than a passkey added elsewhere, so nobody is told there is none before
 * the server has been asked.
 */
async function itemsFor(request) {
  const vault = await getUnlockedItems();
  if (!vault.success || request.checked) return vault;
  if (matchingPasskeys(vault.items, request).length > 0) return vault;
  request.checked = true;
  const fresh = await getFreshItems();
  return fresh.success || fresh.locked ? fresh : vault;
}

/** `navigator.credentials.get({ publicKey })` */
export async function getForPage(payload, sender, onCancel = () => {}, link = {}) {
  const { site, answer } = await admit(payload, sender);
  if (!site) return answer;
  const request = {
    ...common(payload, sender, site, onCancel),
    kind: 'get',
    allow: Array.isArray(payload.allow) ? payload.allow.map(String) : [],
  };
  if (link.resume) return ask(request, link);
  // With the vault open and nothing saved for this site, stay out of the way.
  // While it is locked, or cannot be read, that is not known, so the window
  // asks. It also explains when the site wants another passkey than the one
  // kept for it, rather than the browser asking for a key nobody has.
  const vault = await itemsFor(request);
  if (
    vault.success &&
    matchingPasskeys(vault.items, request).length === 0 &&
    unaskedPasskeys(vault.items, request).length === 0
  ) {
    return FALLBACK;
  }
  return ask(request, link);
}

/* ---------- passkeys offered in the sign-in field ("conditional" requests) ---------- */

/** Requests a page left open for the person to pick from the field menu. */
const offered = new Map();
const frameKey = (sender) => `${sender.tab.id}:${sender.frameId || 0}`;

/** Remember a conditional request; it is answered from the field menu, if ever. */
export async function offerForPage(payload, sender, onCancel = () => {}) {
  const { site, answer } = await admit(payload, sender);
  if (!site) return answer;
  const key = frameKey(sender);
  offered.get(key)?.resolve(FALLBACK);
  return new Promise((resolve) => {
    const entry = {
      ...common(payload, sender, site, onCancel),
      kind: 'get',
      allow: Array.isArray(payload.allow) ? payload.allow.map(String) : [],
      resolve: (value) => {
        if (offered.get(key) === entry) offered.delete(key);
        resolve(value);
      },
    };
    offered.set(key, entry);
    onCancel(() => entry.resolve(denied()));
  });
}

/** Rows for the field menu of the frame that asked. */
export function passkeyRowsFor(sender, items) {
  const request = offered.get(frameKey(sender));
  if (!request) return [];
  return matchingPasskeys(items, request).map((match) => {
    const row = describe(match);
    return { id: row.id, type: 'passkey', name: row.name, subtitle: `Passkey · ${row.user || request.rpId}` };
  });
}

/** A passkey was picked in the field menu. */
async function pickOffered(payload, sender) {
  const request = sender?.tab && offered.get(frameKey(sender));
  if (!request) return { success: false, error: 'This page is no longer asking for a passkey' };
  const res = await useKey(request, payload?.id);
  if (res.success) request.resolve({ response: res.response });
  return res.success ? { success: true } : res;
}

/* ---------- making and using keys ---------- */

/** Sign for a request with the passkey the person chose. */
async function useKey(request, id) {
  const vault = await getUnlockedItems();
  if (!vault.success) return { success: false, locked: Boolean(vault.locked), error: vault.error };
  const match = matchingPasskeys(vault.items, request).find((m) => passkeyId(m.passkey) === id);
  if (!match) return { success: false, error: 'That passkey is no longer in the vault' };
  if (!isVerified(match.item)) {
    return {
      success: false,
      reprompt: true,
      itemId: match.item.id,
      error: 'This passkey asks for your vault password first. Open MarkSyncr to use it.',
    };
  }
  // Unlocking the vault took its password, which is the person being verified.
  const { response, counter } = await signWithPasskey(match.passkey, {
    challenge: request.challenge,
    origin: request.origin,
    userVerified: true,
  });
  if (counter !== match.passkey.counter) {
    // Stored before it is used: a counter that goes backwards locks the key out.
    const saved = await saveItem({
      ...match.item,
      login: {
        ...match.item.login,
        fido2Credentials: match.item.login.fido2Credentials.map((passkey) =>
          passkey === match.passkey ? { ...passkey, counter } : passkey
        ),
      },
    });
    if (!saved.success) return { success: false, error: saved.error };
  }
  return { success: true, response };
}

/** Make a key for a request and store it, in a login that exists or a new one. */
async function makeKey(request, itemId) {
  const vault = await getUnlockedItems();
  if (!vault.success) return { success: false, locked: Boolean(vault.locked), error: vault.error };
  const { passkey, response } = await createPasskey({ ...request, userVerified: true });

  let item;
  if (itemId) {
    const existing = vault.items.find((it) => it.id === itemId && it.type === 'login');
    if (!existing) return { success: false, error: 'That login is no longer in the vault' };
    const kept = (existing.login.fido2Credentials || []).filter((p) => !sameAccount(p, request));
    item = {
      ...existing,
      login: { ...existing.login, fido2Credentials: [...kept, passkey] },
      updatedAt: new Date().toISOString(),
    };
  } else {
    item = createItem('login', {
      name: request.rpName || request.rpId,
      login: {
        username: request.userName,
        uris: [{ uri: `https://${request.rpId}`, match: 'domain' }],
        fido2Credentials: [passkey],
      },
    });
  }
  // The site is told only once the key is safely stored. The other way round,
  // a failed save would leave an account whose passkey nobody has.
  const saved = await saveItem(item);
  if (!saved.success) return { success: false, error: saved.error };
  return { success: true, response };
}

/* ---------- messages from our own window ---------- */

/** What the window shows for a request. */
async function pending(id) {
  const request = waiting.get(id);
  if (!request) return { success: false, gone: true };
  const base = {
    success: true,
    kind: request.kind,
    host: request.host,
    rpId: request.rpId,
    rpName: request.rpName || '',
    user: request.userName || request.userDisplayName || '',
  };
  const vault = request.kind === 'get' ? await itemsFor(request) : await getUnlockedItems();
  if (vault.locked) {
    const status = await getVaultStatus();
    return { ...base, locked: true, exists: status.exists !== false };
  }
  if (!vault.success) return { ...base, error: vault.error };
  if (request.kind === 'get') {
    return {
      ...base,
      passkeys: matchingPasskeys(vault.items, request).map(describe),
      unasked: unaskedPasskeys(vault.items, request).map((match) => describe(match).user),
    };
  }
  const has = matchingPasskeys(vault.items, { rpId: request.rpId, allow: request.exclude });
  return {
    ...base,
    already: request.exclude.length > 0 && has.length > 0,
    logins: homesFor(vault.items, request),
  };
}

async function answerWindow({ id, action, choice }) {
  const request = waiting.get(id);
  if (!request) return { success: false, gone: true, error: 'This request has ended' };
  if (action === 'cancel') settle(id, denied());
  else if (action === 'other') settle(id, FALLBACK);
  else if (action === 'already') {
    settle(
      id,
      refuse('InvalidStateError', 'The authenticator was previously registered')
    );
  } else {
    const res = request.kind === 'get' ? await useKey(request, choice) : await makeKey(request, choice);
    if (!res.success) return res;
    settle(id, { response: res.response });
  }
  return { success: true };
}

/**
 * Route a passkey message, or return undefined when it is not one.
 * @returns {Promise<Object>|undefined}
 */
export function handlePasskeyMessage(message, sender) {
  switch (message?.type) {
    case 'PASSKEY_AVAILABLE':
      return getAutofillPrefs()
        .then((prefs) => prefs.passkeys && vaultExists())
        .then((available) => ({ available: Boolean(available) }));
    case 'PASSKEY_PICK':
      return pickOffered(message.payload, sender);
    case 'PASSKEY_PENDING':
    case 'PASSKEY_ANSWER':
    case 'PASSKEY_VERIFY': {
      if (!isExtensionPage(sender)) return Promise.resolve({ success: false, error: 'Not allowed' });
      const payload = message.payload || {};
      if (message.type === 'PASSKEY_PENDING') return pending(payload.id);
      if (message.type === 'PASSKEY_VERIFY') return verifyPassword(payload.password, payload.itemId);
      return answerWindow(payload);
    }
    default:
      return undefined;
  }
}

/** One request per port: the port closing is the page going away or giving up. */
function onPort(port) {
  if (port.name === PASSKEY_WINDOW_PORT) {
    onWindowPort(port);
    return;
  }
  if (port.name !== PASSKEY_PORT) return;
  let cancel = null;
  let over = false;
  const onCancel = (fn) => {
    cancel = fn;
    if (over) fn();
  };
  port.onDisconnect.addListener(() => {
    over = true;
    cancel?.();
  });
  port.onMessage.addListener(async (message) => {
    // A message every so often only keeps the worker alive while a person reads.
    const handler = { create: createForPage, get: getForPage, offer: offerForPage }[message?.kind];
    if (!handler) return;
    let answer;
    try {
      answer = await handler(message.payload || {}, port.sender, onCancel, {
        resume: typeof message.resume === 'string' ? message.resume : undefined,
        asking: (id) => {
          if (!over) port.postMessage({ asking: id });
        },
      });
    } catch (err) {
      console.error('[MarkSyncr] Passkey request failed:', err?.message);
      answer = FALLBACK;
    }
    if (over) return;
    try {
      port.postMessage(answer);
    } catch {
      /* the page left */
    }
  });
}

/** Register listeners. Called synchronously at top level. */
export function initPasskeys() {
  browser.runtime.onConnect?.addListener(onPort);
  browser.windows?.onRemoved?.addListener((windowId) => {
    for (const [id, request] of waiting) {
      if (request.windowId !== windowId) continue;
      request.windowId = undefined;
      settle(id, denied());
    }
  });
}
