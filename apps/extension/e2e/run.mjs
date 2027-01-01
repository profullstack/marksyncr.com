/**
 * Autofill and save prompts, in a real browser.
 *
 *   node e2e/run.mjs            (after `node scripts/build.js chrome`)
 *
 * Loads the production Chrome build, unpacked, into a Chromium started with
 * every hostname resolved to the mock server next door, then signs in, pays
 * and changes passwords on its pages with real clicks and keystrokes. Nothing
 * here reaches the network: marksyncr.com, the shops and the card frames are
 * all ./server.mjs.
 *
 * CHROMIUM_BIN picks the browser. It has to be a Chromium that still honours
 * --load-extension (Chromium, ungoogled-chromium, Chrome for Testing); branded
 * Chrome does not. Not part of `bun test`: it needs a browser binary.
 */

import {
  createCipheriv,
  createHash,
  createHmac,
  createPublicKey,
  generateKeyPairSync,
  pbkdf2Sync,
  randomBytes,
  randomUUID,
  verify,
} from 'node:crypto';
import { mkdtempSync, existsSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { launchBrowser, Page, until, sleep } from './cdp.mjs';
import { startServer } from './server.mjs';
import { bitwardenAccount } from '../../../packages/vault/__tests__/bitwarden-account-fixture.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const EXTENSION_DIR = join(HERE, '..', 'dist', 'chrome');
/** Derived from the `key` in the manifest, so it is the same on every machine. */
const EXTENSION_ID = 'hjcjjcpialiakkalcgadnfnoomdaegjg';

const CANDIDATES = [
  process.env.CHROMIUM_BIN,
  join(process.env.HOME || '', '.local/lib/tron-userlibs/ungoogled-chromium-nosandbox'),
  '/opt/google/chrome/chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

const MASTER = 'correct horse battery staple';

/** Set E2E_SHOTS to a directory to keep a picture of each screen along the way. */
const SHOTS = process.env.E2E_SHOTS || '';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
let shotNumber = 0;
async function shot(page, name) {
  if (!SHOTS) return;
  shotNumber += 1;
  await page.screenshot(join(SHOTS, `${String(shotNumber).padStart(2, '0')}-${name}.png`));
}

/**
 * A password-protected Bitwarden export, written the way Bitwarden writes one
 * and with node:crypto rather than the extension's own code, so the import is
 * tested against a second implementation.
 */
function bitwardenProtectedExport(inner, password) {
  const expand = (prk, info) =>
    createHmac('sha256', prk)
      .update(Buffer.concat([Buffer.from(info), Buffer.from([1])]))
      .digest();
  const seal = (plaintext, encKey, macKey) => {
    const iv = randomBytes(16);
    const cipher = createCipheriv('aes-256-cbc', encKey, iv);
    const ct = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
    const mac = createHmac('sha256', macKey)
      .update(Buffer.concat([iv, ct]))
      .digest();
    return `2.${iv.toString('base64')}|${ct.toString('base64')}|${mac.toString('base64')}`;
  };
  const salt = randomBytes(16).toString('base64');
  const material = pbkdf2Sync(Buffer.from(password), Buffer.from(salt), 600_000, 32, 'sha256');
  const encKey = expand(material, 'enc');
  const macKey = expand(material, 'mac');
  return JSON.stringify(
    {
      encrypted: true,
      passwordProtected: true,
      salt,
      kdfType: 0,
      kdfIterations: 600_000,
      encKeyValidation_DO_NOT_EDIT: seal('3f0b9d1c-6a52-4f3e-9c0d-2b1a7e5f4d33', encKey, macKey),
      data: seal(JSON.stringify(inner, null, '  '), encKey, macKey),
    },
    null,
    '  '
  );
}

const BITWARDEN_EXPORT = {
  encrypted: false,
  folders: [{ id: 'f-1', name: 'Work' }],
  items: [
    {
      id: '0b9f2c1e-5a4d-4e8b-9c3a-1f2e3d4c5b6a',
      folderId: 'f-1',
      type: 1,
      name: 'Intranet',
      notes: 'Imported from Bitwarden',
      favorite: true,
      fields: [
        { name: 'Recovery code', value: 'R3C0V3R', type: 1 },
        { name: 'Employee no', value: 'A-4417', type: 0 },
      ],
      login: {
        username: 'hana@example.com',
        password: 'imported-password',
        totp: 'JBSWY3DPEHPK3PXP',
        uris: [
          { uri: 'https://intranet.example.test/login', match: 3 },
          { uri: 'https://wiki.example.test', match: null },
        ],
        fido2Credentials: [{ credentialId: 'abc' }],
      },
      passwordHistory: [{ lastUsedDate: '2026-01-01T00:00:00.000Z', password: 'older-password' }],
    },
    {
      id: '1c8e3d2f-6b5e-4f9c-8d4b-2a3f4e5d6c7b',
      type: 3,
      name: 'Travel card',
      card: {
        cardholderName: 'Hana Example',
        brand: 'Amex',
        number: '378282246310005',
        expMonth: '9',
        expYear: '2031',
        code: '1234',
      },
    },
    {
      id: '2d7f4e3a-7c6f-4a0d-9e5c-3b4a5f6e7d8c',
      type: 2,
      name: 'Wifi',
      notes: 'guest / guest',
      secureNote: { type: 0 },
    },
    {
      id: '3e6a5f4b-8d7a-4b1e-8f6d-4c5b6a7f8e9d',
      type: 5,
      name: 'Deploy key',
      sshKey: {
        privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----',
        publicKey: 'ssh-ed25519 AAAA deploy',
        keyFingerprint: 'SHA256:abc',
      },
    },
    { type: 9, name: 'Something newer than this importer' },
  ],
};
const FILE_PASSWORD = 'export file password';
const results = [];
let current = '';

function check(name, condition, detail = '') {
  results.push({ scenario: current, name, ok: Boolean(condition), detail });
  const mark = condition ? '  ok  ' : ' FAIL ';
  console.log(`${mark} ${name}${condition || !detail ? '' : `\n        ${detail}`}`);
}

async function scenario(name, body) {
  current = name;
  console.log(`\n${name}`);
  try {
    await body();
  } catch (err) {
    check(
      `completes (${err.message})`,
      false,
      err.stack?.split('\n').slice(1, 4).join('\n        ')
    );
  }
}

const bin = CANDIDATES.find((candidate) => existsSync(candidate));
if (!bin) {
  console.error('No Chromium found. Set CHROMIUM_BIN to one that honours --load-extension.');
  process.exit(2);
}
if (!existsSync(join(EXTENSION_DIR, 'manifest.json'))) {
  console.error('dist/chrome is missing. Run `node scripts/build.js chrome` first.');
  process.exit(2);
}

const server = await startServer();
const userDataDir = mkdtempSync(join(tmpdir(), 'marksyncr-e2e-profile-'));
const browser = await launchBrowser({
  bin,
  extensionDir: EXTENSION_DIR,
  userDataDir,
  hostRules: `MAP * 127.0.0.1:${server.port}, EXCLUDE localhost, EXCLUDE 127.0.0.1`,
});
const { cdp } = browser;
console.log(`Browser: ${bin}\nMock server: 127.0.0.1:${server.port}`);

/** An extension page, to talk to the background the way the popup does. */
let ext;
const tell = (message) => ext.eval(`chrome.runtime.sendMessage(${JSON.stringify(message)})`);
const vaultItems = async () => (await tell({ type: 'VAULT_LIST', payload: {} })).items || [];
const barOf = (page, what = 'the question') => until(async () => (await page.ui()).bar, { what });
const noBar = async (page, ms = 2600) => {
  await sleep(ms);
  return !(await page.ui()).bar;
};
const act = async (page, label) => {
  const bar = await barOf(page);
  const button = bar.actions.find((action) => action.text === label);
  if (!button)
    throw new Error(`No "${label}" button; have ${bar.actions.map((a) => a.text).join(', ')}`);
  await page.clickNode(button.nodeId);
};

try {
  await scenario('The extension loads and a vault can be made', async () => {
    ext = await until(
      async () => {
        try {
          return await Page.open(cdp, `chrome-extension://${EXTENSION_ID}/options/index.html`);
        } catch {
          return null;
        }
      },
      { what: 'the options page', timeout: 20000, interval: 500 }
    );
    const status = await until(() => tell({ type: 'VAULT_STATUS' }), { what: 'the background' });
    check('background answers, no vault yet', status.success && status.exists === false);

    // Someone who only syncs bookmarks has no vault. A sign-in page must look
    // exactly as it does without the extension: no button, no "locked" menu,
    // no question after signing in.
    const bare = await Page.open(cdp, 'https://shop.example.test/login');
    await bare.click('#user');
    await sleep(900);
    const untouched = await bare.ui();
    check(
      'with no vault, a sign-in field gets no button and no menu',
      !untouched.menu && !untouched.button
    );
    await bare.type('nobody@example.com');
    await bare.fill('#pass', 'no-vault-password');
    const gone = bare.loaded();
    await bare.click('#go');
    await gone;
    check('and signing in asks nothing', await noBar(bare, 2200));
    await bare.close();
    const made = await tell({ type: 'VAULT_SETUP', payload: { password: MASTER } });
    check('vault created and unlocked', made.success && made.unlocked);
    check(
      'the server was sent key material, not the password',
      !JSON.stringify(server.state.meta).includes(MASTER)
    );
  });

  await scenario('Signing in somewhere new offers to save the login', async () => {
    const page = await Page.open(cdp, 'https://shop.example.test/login');
    await page.fill('#user', 'ann@example.com');
    await page.fill('#pass', 'first-password');
    check('nothing is asked while still typing', !(await page.ui()).bar);

    const landed = page.loaded();
    await page.click('#go');
    await landed;
    check('the form went through', (await page.eval('document.title')) === 'Welcome');

    const bar = await barOf(page);
    await shot(page, 'save-login-question');
    check(
      'asks on the page the sign-in landed on',
      bar.title === 'Save this login to MarkSyncr?',
      bar.title
    );
    check(
      'says which login and site',
      bar.detail === 'ann@example.com · shop.example.test',
      bar.detail
    );
    check(
      'offers Save and Never',
      bar.actions.map((a) => a.text).join('|') === 'Save|Never for this site'
    );
    check('the question holds no password', !bar.text.includes('first-password'));

    const ui = await page.ui();
    check('drawn in a closed shadow root', ui.shadowType === 'closed');
    check(
      'the page cannot reach into it',
      (await page.eval('document.querySelector("marksyncr-autofill").shadowRoot === null')) === true
    );
    check(
      'the page cannot find the password anywhere in its own document',
      !(await page.eval('document.documentElement.outerHTML')).includes('first-password')
    );

    await act(page, 'Save');
    const done = await until(
      async () => ((await page.ui()).bar?.status || '').includes('saved') && (await page.ui()).bar,
      {
        what: 'the saved message',
      }
    );
    check('says it saved', done.status === 'Login saved to MarkSyncr', done.status);

    const items = await vaultItems();
    check('one login in the vault', items.length === 1 && items[0].type === 'login');
    check(
      'with the username and password typed',
      items[0]?.login.username === 'ann@example.com' &&
        items[0]?.login.password === 'first-password'
    );
    check(
      'saved for the site it was typed on',
      items[0]?.login.uris?.[0]?.uri === 'https://shop.example.test'
    );
    const wire = server.state.requests.map((r) => r.raw).join('\n');
    check(
      'the server only ever saw ciphertext',
      !wire.includes('first-password') && !wire.includes('ann@example.com')
    );
    check(
      'the bar clears itself',
      await until(async () => !(await page.ui()).bar, { what: 'the bar to clear' })
    );
    await page.close();
  });

  await scenario('Coming back offers to fill it, and filling does not ask again', async () => {
    const page = await Page.open(cdp, 'https://shop.example.test/login');
    await page.click('#user');
    const menu = await until(async () => (await page.ui()).menu, { what: 'the suggestions' });
    await shot(page, 'suggestions-on-focus');
    check(
      'suggestions open as soon as the field is focused',
      menu.text.startsWith('Fill login'),
      menu.text
    );
    check(
      'listing the saved login',
      menu.items.length === 1 && menu.items[0].text.includes('ann@example.com')
    );
    check('without the password in it', !menu.text.includes('first-password'));

    await page.clickNode(menu.items[0].nodeId);
    await until(
      async () => (await page.eval('document.querySelector("#pass").value')) === 'first-password',
      {
        what: 'the fill',
      }
    );
    check(
      'both fields filled',
      (await page.eval('document.querySelector("#user").value')) === 'ann@example.com'
    );
    await sleep(400);
    check('the menu does not reopen after the fill', !(await page.ui()).menu);

    const landed = page.loaded();
    await page.click('#go');
    await landed;
    check('no question about a login the vault already has', await noBar(page));
    await page.close();
  });

  await scenario('A login for another site is not offered', async () => {
    const page = await Page.open(cdp, 'https://shop.example.test.evil.test/login');
    await page.click('#user');
    await sleep(700);
    const ui = await page.ui();
    check('no button and no menu on a look-alike host', !ui.menu && !ui.button);
    await page.close();
  });

  await scenario('Pressing Escape, typing, and the settings are respected', async () => {
    const page = await Page.open(cdp, 'https://shop.example.test/login');
    await page.click('#user');
    await until(async () => (await page.ui()).menu, { what: 'the suggestions' });
    await page.press('Escape');
    await sleep(200);
    check('Escape closes the suggestions', !(await page.ui()).menu);
    await page.click('#pass');
    await sleep(500);
    await page.click('#user');
    await sleep(500);
    check('and they stay closed for that field', !(await page.ui()).menu);
    check('while the button stays, to ask for them', Boolean((await page.ui()).button));
    await page.close();

    await tell({ type: 'AUTOFILL_SET_PREFS', payload: { menuOnFocus: false } });
    const quiet = await Page.open(cdp, 'https://shop.example.test/login');
    await quiet.click('#user');
    await until(async () => (await quiet.ui()).button, { what: 'the button' });
    // One snapshot: reading the document again would retire these node ids.
    const shown = await quiet.ui();
    check('with open-on-focus off, only the button shows', Boolean(shown.button) && !shown.menu);
    await quiet.clickNode(shown.button.nodeId);
    check(
      'and a click on it opens the suggestions',
      Boolean(await until(async () => (await quiet.ui()).menu, { what: 'the menu' }))
    );
    await tell({ type: 'AUTOFILL_SET_PREFS', payload: { menuOnFocus: true } });
    await quiet.close();
  });

  await scenario('A changed password offers to update, and keeps the old one', async () => {
    const page = await Page.open(cdp, 'https://shop.example.test/login');
    await page.fill('#user', 'ann@example.com');
    await page.fill('#pass', 'second-password');
    const landed = page.loaded();
    await page.click('#go');
    await landed;

    const bar = await barOf(page);
    await shot(page, 'update-login-question');
    check('asks to update', bar.title === 'Update this saved login in MarkSyncr?', bar.title);
    check('offers Update, and no Never', bar.actions.map((a) => a.text).join('|') === 'Update');
    await act(page, 'Update');
    await until(
      async () => ((await page.ui()).bar?.status || '') === 'Login updated in MarkSyncr',
      { what: 'the update' }
    );

    const items = await vaultItems();
    check('still one login', items.length === 1);
    check('with the new password', items[0]?.login.password === 'second-password');
    check('and the old one in its history', items[0]?.history?.[0]?.password === 'first-password');
    await page.close();
  });

  await scenario('Buttons that are not a submit do not trigger the question', async () => {
    const page = await Page.open(cdp, 'https://app.example.test/spa');
    await page.fill('#user', 'bob');
    await page.fill('#pass', 'spa-password');
    await page.click('#eye');
    check('the show-password button asks nothing', await noBar(page, 2200));
    check(
      'and the password is still read after it became a text field',
      (await page.eval('document.querySelector("#pass").type')) === 'text'
    );

    await page.click('#go');
    const bar = await barOf(page);
    check(
      'a script-driven sign-in with no form and no navigation still asks',
      bar.title === 'Save this login to MarkSyncr?'
    );
    check('with the right login', bar.detail === 'bob · app.example.test', bar.detail);

    await page.clickNode(bar.close.nodeId);
    await until(async () => !(await page.ui()).bar, { what: 'the bar to close' });
    check('closing it saves nothing', (await vaultItems()).length === 1);
    await page.goto('https://app.example.test/welcome');
    check('and it does not come back on the next page', await noBar(page, 1200));
    await page.close();

    const other = await Page.open(cdp, 'https://shop.example.test/login');
    await other.fill('#user', 'carol@example.com');
    await other.fill('#pass', 'never-sent');
    const left = other.loaded();
    await other.click('#forgot');
    await left;
    check('a "Forgot password?" link asks nothing', await noBar(other, 2200));
    await other.close();
  });

  await scenario('"Never for this site" is remembered and can be undone', async () => {
    const page = await Page.open(cdp, 'https://news.example.test/login');
    await page.fill('#user', 'dave@example.com');
    await page.fill('#pass', 'news-password');
    let landed = page.loaded();
    await page.click('#go');
    await landed;
    await act(page, 'Never for this site');
    await until(async () => !(await page.ui()).bar, { what: 'the bar to close' });
    const never = await tell({ type: 'AUTOFILL_GET_NEVER' });
    check(
      'the site is on the never list',
      never.logins.includes('news.example.test'),
      JSON.stringify(never)
    );

    await page.goto('https://news.example.test/login');
    await page.fill('#user', 'dave@example.com');
    await page.fill('#pass', 'news-password');
    landed = page.loaded();
    await page.click('#go');
    await landed;
    check('it is not asked about again', await noBar(page));

    await tell({
      type: 'AUTOFILL_REMOVE_NEVER',
      payload: { kind: 'logins', host: 'news.example.test' },
    });
    await page.goto('https://news.example.test/login');
    await page.fill('#user', 'dave@example.com');
    await page.fill('#pass', 'news-password');
    landed = page.loaded();
    await page.click('#go');
    await landed;
    check('until the site is taken off the list', Boolean(await barOf(page)));
    await page.clickNode((await page.ui()).bar.close.nodeId);
    await page.close();
  });

  await scenario('A two-step sign-in is saved with its username', async () => {
    const page = await Page.open(cdp, 'https://id.example.test/step1');
    await page.fill('#user', 'erin@example.com');
    let landed = page.loaded();
    await page.press('Enter');
    await landed;
    check('on the password step', (await page.eval('document.title')) === 'Step 2');
    await sleep(300);
    await page.fill('#pass', 'two-step-password');
    landed = page.loaded();
    await page.click('#go');
    await landed;
    const bar = await barOf(page);
    check(
      'the username from the first page is carried over',
      bar.detail === 'erin@example.com · id.example.test',
      bar.detail
    );
    await act(page, 'Save');
    await until(async () => ((await page.ui()).bar?.status || '').includes('saved'), {
      what: 'the save',
    });
    const saved = (await vaultItems()).find((item) => item.login?.username === 'erin@example.com');
    check('saved with username and password', saved?.login.password === 'two-step-password');
    await page.close();
  });

  await scenario('A change-password form updates the saved login', async () => {
    const page = await Page.open(cdp, 'https://id.example.test/change');
    await page.fill('#cur', 'two-step-password');
    await page.fill('#new1', 'rotated-password');
    await page.fill('#new2', 'rotated-password');
    const landed = page.loaded();
    await page.click('#go');
    await landed;
    const bar = await barOf(page);
    await shot(page, 'which-login-to-update');
    check(
      'asks to update, with no username to go by',
      bar.title === 'Update this saved login in MarkSyncr?' && bar.detail.startsWith('No username'),
      `${bar.title} / ${bar.detail}`
    );
    check(
      'lets the person say which login, or a new one',
      bar.options.length === 2 && bar.options[1].label === 'Save as a new login',
      JSON.stringify(bar.options)
    );
    await page.chooseOption(bar.select.nodeId, bar.options[0].value);
    await act(page, 'Update');
    await until(
      async () => ((await page.ui()).bar?.status || '') === 'Login updated in MarkSyncr',
      { what: 'the update' }
    );
    const saved = (await vaultItems()).find((item) => item.login?.username === 'erin@example.com');
    check(
      'the new password, not the current one, was saved',
      saved?.login.password === 'rotated-password'
    );
    check('with the previous one kept', saved?.history?.[0]?.password === 'two-step-password');
    await page.close();
  });

  await scenario('Paying with a new card offers to save it', async () => {
    const page = await Page.open(cdp, 'https://shop.example.test/checkout');
    await page.fill('#name', 'Ann Example');
    await page.fill('#num', '4242 4242 4242 4242');
    await page.fill('#exp', '04 / 30');
    await page.fill('#cvc', '123');
    check('nothing is asked before paying', !(await page.ui()).bar);
    const landed = page.loaded();
    await page.click('#go');
    await landed;

    const bar = await barOf(page);
    await shot(page, 'save-card-question');
    check('asks to save the card', bar.title === 'Save this card to MarkSyncr?', bar.title);
    check(
      'naming it by brand, last four and expiry',
      bar.detail === 'Visa •••• 4242 · expires 04/2030',
      bar.detail
    );
    check(
      'never showing the number',
      !bar.text.includes('4242424242424242') && !bar.text.includes('4242 4242')
    );
    await act(page, 'Save');
    await until(async () => ((await page.ui()).bar?.status || '') === 'Card saved to MarkSyncr', {
      what: 'the save',
    });
    const card = (await vaultItems()).find((item) => item.type === 'card');
    check(
      'the card is in the vault',
      card?.card.number === '4242424242424242' &&
        card?.card.expMonth === '04' &&
        card?.card.expYear === '2030'
    );
    check(
      'with its name and code',
      card?.card.cardholderName === 'Ann Example' &&
        card?.card.code === '123' &&
        card?.card.brand === 'Visa'
    );
    check(
      'the server never saw the number',
      !server.state.requests
        .map((r) => r.raw)
        .join('\n')
        .includes('4242424242424242')
    );
    await page.close();
  });

  await scenario('The next checkout offers to fill the saved card', async () => {
    const page = await Page.open(cdp, 'https://other-shop.example.test/checkout');
    await page.click('#num');
    const menu = await until(async () => (await page.ui()).menu, { what: 'the card suggestions' });
    await shot(page, 'card-suggestions');
    check('suggestions open on the card field', menu.text.startsWith('Fill card'), menu.text);
    check(
      'listing the card by last four only',
      menu.items[0]?.text.includes('•••• 4242') && !menu.text.includes('42424242')
    );
    await page.clickNode(menu.items[0].nodeId);
    await until(
      async () => (await page.eval('document.querySelector("#num").value')) === '4242424242424242',
      { what: 'the fill' }
    );
    check(
      'number, expiry, code and name filled',
      (await page.eval(
        '[..."name exp cvc".split(" ")].map((id) => document.getElementById(id).value).join("|")'
      )) === 'Ann Example|04 / 30|123'
    );
    const landed = page.loaded();
    await page.click('#go');
    await landed;
    check('no question about a card the vault already has', await noBar(page));
    await page.close();
  });

  await scenario('A checkout split across processor iframes', async () => {
    server.state.frames = {};
    const page = await Page.open(cdp, 'https://store.example.test/split');
    await sleep(800);
    const number = await page.center('#f-number');
    await page.clickAt(number.x, number.y);
    const offer = await barOf(page, 'the offer in the top frame');
    await shot(page, 'card-offer-for-split-checkout');
    check(
      'the offer appears in the page, not clipped inside the frame',
      offer.title === 'Fill card with MarkSyncr',
      offer.title
    );
    check(
      'listing the saved card',
      offer.items.length === 1 && offer.items[0].text.includes('•••• 4242')
    );
    await page.clickNode(offer.items[0].nodeId);
    await until(
      () => server.state.frames.number === '4242424242424242' && server.state.frames.cvc === '123',
      { what: 'the frames to fill' }
    );
    check(
      'all three frames were filled',
      server.state.frames.expiry === '04 / 30',
      JSON.stringify(server.state.frames)
    );
    check(
      'the offer closes',
      await until(async () => !(await page.ui()).bar, { what: 'the offer to close' })
    );
    await page.close();

    // And a new card typed into those frames is put together and offered.
    const fresh = await Page.open(cdp, 'https://store.example.test/split');
    await sleep(800);
    const typeInto = async (id, text) => {
      const at = await fresh.center(id);
      await fresh.clickAt(at.x, at.y);
      await sleep(250);
      const bar = (await fresh.ui()).bar;
      if (bar?.close) {
        // Not taking the offer: typing a different card.
        await fresh.clickNode(bar.close.nodeId);
        await sleep(150);
        await fresh.clickAt(at.x, at.y);
        await sleep(150);
      }
      await fresh.type(text);
    };
    await typeInto('#f-number', '5555 5555 5555 4444');
    await typeInto('#f-expiry', '11 / 31');
    await typeInto('#f-cvc', '999');
    await until(() => server.state.frames.cvc === '999', { what: 'the typing to land' });
    await fresh.click('#go');
    const bar = await barOf(fresh, 'the save question');
    check(
      'a card typed across three frames is offered as one',
      bar.title === 'Save this card to MarkSyncr?',
      bar.title
    );
    check(
      'put together correctly',
      bar.detail === 'Mastercard •••• 4444 · expires 11/2031',
      bar.detail
    );
    await act(fresh, 'Save');
    await until(async () => ((await fresh.ui()).bar?.status || '') === 'Card saved to MarkSyncr', {
      what: 'the save',
    });
    const cards = (await vaultItems()).filter((item) => item.type === 'card');
    check('two cards in the vault', cards.length === 2);
    check(
      'the new one complete',
      cards.some(
        (c) =>
          c.card.number === '5555555555554444' && c.card.code === '999' && c.card.expMonth === '11'
      )
    );
    await fresh.close();
  });

  await scenario('With the vault locked it still asks, and saves after unlocking', async () => {
    await tell({ type: 'VAULT_LOCK' });
    const page = await Page.open(cdp, 'https://bank.example.test/login');
    await page.click('#user');
    const menu = await until(async () => (await page.ui()).menu, { what: 'the locked notice' });
    check(
      'a login field says the vault is locked',
      menu.text.startsWith('MarkSyncr vault is locked'),
      menu.text
    );
    await page.type('frank@example.com');
    await page.fill('#pass', 'bank-password');
    const landed = page.loaded();
    await page.click('#go');
    await landed;
    const bar = await barOf(page);
    await shot(page, 'question-while-locked');
    check('asks, saying the vault is locked', bar.status.includes('locked'), bar.status);
    const before = (await tell({ type: 'VAULT_STATUS' })).unlocked;
    await act(page, 'Save');
    await until(async () => ((await page.ui()).bar?.status || '').includes('Unlock MarkSyncr'), {
      what: 'the unlock hint',
    });
    check(
      'nothing is saved while locked',
      before === false && server.state.items.size === 4,
      String(server.state.items.size)
    );

    const opened = await tell({ type: 'VAULT_UNLOCK', payload: { password: MASTER } });
    check('unlocks with the master password', opened.success);
    await act(page, 'Save');
    await until(async () => ((await page.ui()).bar?.status || '') === 'Login saved to MarkSyncr', {
      what: 'the save',
    });
    check(
      'saved once unlocked',
      (await vaultItems()).some(
        (item) =>
          item.login?.username === 'frank@example.com' && item.login.password === 'bank-password'
      )
    );
    await page.close();
  });

  await scenario(
    'Importing a password-protected Bitwarden export from the options page',
    async () => {
      const exportPath = join(userDataDir, 'bitwarden_encrypted_export.json');
      writeFileSync(exportPath, bitwardenProtectedExport(BITWARDEN_EXPORT, FILE_PASSWORD));
      const before = (await vaultItems()).length;

      const page = await Page.open(
        cdp,
        `chrome-extension://${EXTENSION_ID}/options/index.html#import-bitwarden`
      );
      await until(() => page.hasText('Where are your passwords now?'), {
        what: 'the import section',
      });
      check('the Bitwarden steps are showing', await page.hasText('Password protected'));
      check(
        'the autofill settings are on the page too',
        await page.hasText('Ask to save cards used at checkout')
      );
      await shot(page, 'options-import-bitwarden');

      await page.setFile('input[aria-label="Export file"]', exportPath);
      await until(() => page.hasText('is a password-protected Bitwarden export'), {
        what: 'the file to be recognised',
      });

      await page.fill('input[type="password"]', 'not the password');
      await page.clickText('button', 'Open file');
      await until(() => page.hasText('That is not the password this file was exported with'), {
        what: 'the wrong-password message',
        timeout: 20000,
      });
      check(
        'a wrong file password is refused, and says which password is meant',
        await page.hasText('not your Bitwarden master password')
      );
      check('nothing was imported by the failed attempt', (await vaultItems()).length === before);

      await page.eval(`document.querySelector('input[type="password"]').select()`);
      await page.type(FILE_PASSWORD);
      await page.clickText('button', 'Open file');
      await until(() => page.hasText('holds 1 login, 1 card, 1 note, 1 key'), {
        what: 'the preview',
        timeout: 20000,
      });
      check(
        'says the folder is kept',
        await page.hasText('1 item keeps its folder (1 folder).')
      );
      check(
        'says a passkey with no key in it could not be read',
        await page.hasText('1 login has a passkey that could not be read')
      );
      check(
        'says custom fields and the authenticator key are kept',
        (await page.hasText('2 custom fields are kept.')) &&
          (await page.hasText('1 authenticator key is kept.'))
      );
      check('reports the row it could not read', await page.hasText('1 row could not be read'));
      check('nothing is written by looking', (await vaultItems()).length === before);
      await shot(page, 'options-import-preview');

      await page.clickText('button', 'Import 4 items into vault');
      await until(() => page.hasText('Imported 4.'), { what: 'the import to finish' });
      check(
        'says the encrypted file can be deleted later',
        await page.hasText('is still encrypted with its password')
      );
      await shot(page, 'options-import-done');

      const items = await vaultItems();
      const login = items.find((item) => item.name === 'Intranet');
      check('four more items in the vault', items.length === before + 4);
      check(
        'the login came across whole',
        login?.login.username === 'hana@example.com' &&
          login?.login.password === 'imported-password' &&
          login?.login.totp === 'JBSWY3DPEHPK3PXP'
      );
      check(
        'with both websites and the exact-match rule',
        JSON.stringify(login?.login.uris) ===
          JSON.stringify([
            { uri: 'https://intranet.example.test/login', match: 'exact' },
            { uri: 'https://wiki.example.test', match: 'domain' },
          ]),
        JSON.stringify(login?.login.uris)
      );
      check(
        'its custom fields, the hidden one marked',
        JSON.stringify(login?.fields) ===
          JSON.stringify([
            { name: 'Recovery code', value: 'R3C0V3R', type: 'hidden', hidden: true },
            { name: 'Employee no', value: 'A-4417', type: 'text' },
          ]),
        JSON.stringify(login?.fields)
      );
      check('its password history', login?.history?.[0]?.password === 'older-password');
      check(
        "and Bitwarden's own id, so a second import duplicates nothing",
        login?.id === '0b9f2c1e-5a4d-4e8b-9c3a-1f2e3d4c5b6a'
      );
      check(
        'the card',
        items.some(
          (item) =>
            item.type === 'card' &&
            item.card.number === '378282246310005' &&
            item.card.code === '1234'
        )
      );
      check(
        'the SSH key',
        items.some(
          (item) =>
            item.type === 'key' &&
            item.key.keyType === 'ssh' &&
            item.key.fingerprint === 'SHA256:abc'
        )
      );

      // Again: every item is already there.
      await page.clickText('button', 'Import another file');
      await page.setFile('input[aria-label="Export file"]', exportPath);
      await until(() => page.hasText('is a password-protected Bitwarden export'), {
        what: 'the file again',
      });
      await page.fill('input[type="password"]', FILE_PASSWORD);
      await page.clickText('button', 'Open file');
      await until(() => page.hasText('holds 1 login, 1 card, 1 note, 1 key'), {
        what: 'the preview again',
        timeout: 20000,
      });
      await page.clickText('button', 'Import 4 items into vault');
      await until(() => page.hasText('Imported 0, 4 already in the vault.'), {
        what: 'the second import',
      });
      check(
        'importing the same file twice duplicates nothing',
        (await vaultItems()).length === before + 4
      );
      await page.close();

      // The rule the import carried is enforced where it matters.
      const exact = await Page.open(cdp, 'https://intranet.example.test/login');
      await exact.click('#user');
      const menu = await until(async () => (await exact.ui()).menu, { what: 'the suggestions' });
      check(
        'the imported login is offered on its exact address',
        menu.items.some((item) => item.text.includes('hana@example.com'))
      );
      await exact.close();
      const elsewhere = await Page.open(cdp, 'https://intranet.example.test/spa');
      await elsewhere.click('#user');
      await sleep(700);
      check(
        'and not on another page of the same site, as Bitwarden had it pinned',
        !(await elsewhere.ui()).menu && !(await elsewhere.ui()).button
      );
      await elsewhere.close();
      const wiki = await Page.open(cdp, 'https://team.wiki.example.test/login');
      await wiki.click('#user');
      check(
        'while its second website still matches by site',
        Boolean(await until(async () => (await wiki.ui()).menu, { what: 'the suggestions' }))
      );
      await wiki.close();
    }
  );

  await scenario(
    'The popup lists the vault, and the settings page manages the never list',
    async () => {
      const popup = await Page.open(cdp, `chrome-extension://${EXTENSION_ID}/popup/index.html`);
      await until(() => popup.hasText('Vault'), { what: 'the popup' });
      await popup.clickText('button', 'Vault');
      await until(() => popup.hasText('Intranet'), { what: 'the vault list' });
      check('the popup shows the imported login', await popup.hasText('hana@example.com'));
      await shot(popup, 'popup-vault');

      await popup.clickText('button', 'Settings');
      await until(() => popup.hasText('Ask to save new logins and changed passwords'), {
        what: 'the switches',
      });
      check(
        'the popup has every switch',
        (await popup.eval('document.querySelectorAll("input[type=checkbox]").length')) === 7
      );
      await shot(popup, 'popup-autofill-switches');

      await popup.clickText('span', 'Intranet');
      await until(() => popup.hasText('Edit login'), { what: 'the editor' });
      check(
        'the editor shows both websites',
        (await popup.eval(
          'document.querySelectorAll("input[aria-label^=\\"Website\\"]").length'
        )) === 2
      );
      check(
        'and the rule on the first',
        (await popup.eval(
          'document.querySelector("select[aria-label^=\\"Where website 1\\"]").value'
        )) === 'exact'
      );
      check(
        'and the custom fields',
        (await popup.eval(
          'document.querySelector("input[aria-label=\\"Custom field 2 value\\"]").value'
        )) === 'A-4417'
      );
      check(
        'with the hidden one masked',
        (await popup.eval(
          'document.querySelector("input[aria-label=\\"Custom field 1 value\\"]").type'
        )) === 'password'
      );
      await shot(popup, 'popup-editor');

      // Change only the name, and save: nothing else may be lost.
      await popup.click('input[autofocus], form input');
      await popup.eval('document.querySelector("form input").select()');
      await popup.type('Intranet (work)');
      await popup.clickText('button', 'Save');
      await until(
        async () =>
          (await popup.hasText('Intranet (work)')) && !(await popup.hasText('Edit login')),
        {
          what: 'the save',
        }
      );
      await sleep(300);
      const edited = (await vaultItems()).find((item) => item.name === 'Intranet (work)');
      check(
        'renaming a login keeps both websites and their rules',
        JSON.stringify(edited?.login.uris) ===
          JSON.stringify([
            { uri: 'https://intranet.example.test/login', match: 'exact' },
            { uri: 'https://wiki.example.test', match: 'domain' },
          ]),
        JSON.stringify(edited?.login.uris)
      );
      check(
        'and its custom fields, authenticator key and history',
        edited?.fields?.length === 2 &&
          edited?.login.totp === 'JBSWY3DPEHPK3PXP' &&
          edited?.history?.length === 1
      );
      await popup.close();

      const settings = await Page.open(
        cdp,
        `chrome-extension://${EXTENSION_ID}/options/index.html#autofill`
      );
      await until(() => settings.hasText('Never ask to save logins on'), { what: 'the settings' });
      await settings.fill(
        'input[aria-label="Never ask to save logins on: add a site"]',
        'https://www.Bank.example.test/login'
      );
      await settings.press('Enter');
      await until(() => settings.hasText('bank.example.test'), { what: 'the site to be listed' });
      check(
        'a site can be added by hand, from a pasted address',
        (await tell({ type: 'AUTOFILL_GET_NEVER' })).logins.includes('bank.example.test')
      );
      await shot(settings, 'options-autofill-settings');
      await settings.clickText('button', 'Ask again');
      await until(
        async () =>
          !(await tell({ type: 'AUTOFILL_GET_NEVER' })).logins.includes('bank.example.test'),
        { what: 'the removal' }
      );
      check('and taken off again', true);

      await settings.clickText('span', 'Ask to save cards used at checkout');
      await until(
        async () => (await tell({ type: 'AUTOFILL_GET_PREFS' })).askToSaveCards === false,
        { what: 'the switch' }
      );
      check(
        'a switch on the settings page is saved',
        (await tell({ type: 'AUTOFILL_GET_PREFS' })).askToSave === true
      );
      await settings.clickText('span', 'Ask to save cards used at checkout');
      await until(
        async () => (await tell({ type: 'AUTOFILL_GET_PREFS' })).askToSaveCards === true,
        { what: 'the switch back' }
      );
      await settings.close();
    }
  );

  await scenario('A form filled and submitted by the page itself asks nothing', async () => {
    const page = await Page.open(cdp, 'https://scripted.example.test/login');
    await page.eval(`(() => {
      const user = document.getElementById('user');
      const pass = document.getElementById('pass');
      user.focus();
      user.value = 'planted@example.com';
      user.dispatchEvent(new Event('input', { bubbles: true }));
      pass.focus();
      pass.value = 'planted-password';
      pass.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      document.getElementById('go').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    })()`);
    check('nothing nobody typed is offered for saving', await noBar(page, 2500));
    await page.close();
  });

  await scenario(
    'A mistyped password that is then typed right takes the question back',
    async () => {
      const page = await Page.open(cdp, 'https://retry.example.test/spa');
      await page.fill('#user', 'ivy');
      await page.fill('#pass', 'right-password');
      await page.click('#go');
      await act(page, 'Save');
      await until(async () => !(await page.ui()).bar, {
        what: 'the first save to finish',
        timeout: 10000,
      });

      await page.goto('https://retry.example.test/spa');
      await page.click('#user');
      await sleep(300);
      await page.press('Escape');
      await page.type('ivy');
      await page.fill('#pass', 'wrong-password');
      await page.click('#go');
      const asked = await barOf(page);
      check(
        'a different password asks to update',
        asked.title === 'Update this saved login in MarkSyncr?',
        asked.title
      );
      check('naming the saved item it would change', asked.detail.includes('(ivy)'), asked.detail);

      await page.eval('document.querySelector("#pass").select()');
      await page.type('right-password');
      await page.click('#go');
      check(
        'typing the saved password takes the question off the page',
        await until(async () => !(await page.ui()).bar, { what: 'the bar to be withdrawn' })
      );
      const saved = (await vaultItems()).filter((item) => item.login?.username === 'ivy');
      check(
        'and nothing was changed',
        saved.length === 1 &&
          saved[0].login.password === 'right-password' &&
          saved[0].history.length === 0
      );
      await page.close();
    }
  );

  await scenario('One form that makes an account and takes a card asks about both', async () => {
    const page = await Page.open(cdp, 'https://club.example.test/join-and-pay');
    await page.fill('#email', 'jo@example.com');
    await page.fill('#newpass', 'club-password');
    await page.fill('#num', '6011 1111 1111 1117');
    await page.fill('#exp', '07 / 29');
    await page.fill('#cvc', '321');
    const landed = page.loaded();
    await page.click('#go');
    await landed;

    const first = await barOf(page);
    check(
      'first the login',
      first.title === 'Save this login to MarkSyncr?' &&
        first.detail === 'jo@example.com · club.example.test',
      `${first.title} / ${first.detail}`
    );
    await act(page, 'Save');
    const second = await until(
      async () => {
        const bar = (await page.ui()).bar;
        return bar && bar.title === 'Save this card to MarkSyncr?' ? bar : null;
      },
      { what: 'the card question to follow', timeout: 10000 }
    );
    check(
      'then the card, which was waiting behind it',
      second.detail === 'Discover •••• 1117 · expires 07/2029',
      second.detail
    );
    await act(page, 'Save');
    await until(async () => ((await page.ui()).bar?.status || '') === 'Card saved to MarkSyncr', {
      what: 'the card save',
    });
    const items = await vaultItems();
    check(
      'both are in the vault',
      items.some(
        (i) => i.login?.username === 'jo@example.com' && i.login.password === 'club-password'
      ) && items.some((i) => i.card?.number === '6011111111111117' && i.card.code === '321')
    );
    await page.close();
  });

  await scenario(
    'Unlocking to find two logins it could be asks which, and guesses nothing',
    async () => {
      for (const name of ['Twin work', 'Twin home']) {
        await tell({
          type: 'VAULT_SAVE_ITEM',
          payload: {
            type: 'login',
            fields: {
              name,
              login: {
                username: 'kai@example.com',
                password: `old-${name}`,
                uris: [{ uri: 'https://twins.example.test', match: 'domain' }],
              },
            },
          },
        });
      }
      await tell({ type: 'VAULT_LOCK' });
      const page = await Page.open(cdp, 'https://twins.example.test/login');
      await page.click('#user');
      await sleep(400);
      await page.press('Escape');
      await page.type('kai@example.com');
      await page.fill('#pass', 'new-twin-password');
      const landed = page.loaded();
      await page.click('#go');
      await landed;
      const locked = await barOf(page);
      check(
        'while locked it can only ask to save',
        locked.title === 'Save this login to MarkSyncr?' && !locked.select,
        locked.title
      );

      await tell({ type: 'VAULT_UNLOCK', payload: { password: MASTER } });
      await act(page, 'Save');
      const choosing = await until(
        async () => {
          const bar = (await page.ui()).bar;
          return bar?.select ? bar : null;
        },
        { what: 'the list of logins' }
      );
      check(
        'pressing Save changes nothing yet',
        (await vaultItems())
          .filter((i) => i.login?.username === 'kai@example.com')
          .every((i) => i.login.password.startsWith('old-'))
      );
      check(
        'it lists both and asks which',
        choosing.options.map((o) => o.label).join('|') ===
          'Twin home (kai@example.com)|Twin work (kai@example.com)' &&
          choosing.status.includes('Choose which'),
        `${JSON.stringify(choosing.options)} / ${choosing.status}`
      );

      const work = choosing.options.find((o) => o.label.startsWith('Twin work'));
      await page.chooseOption(choosing.select.nodeId, work.value);
      await act(page, 'Update');
      await until(
        async () => ((await page.ui()).bar?.status || '') === 'Login updated in MarkSyncr',
        { what: 'the update' }
      );
      const twins = (await vaultItems()).filter((i) => i.login?.username === 'kai@example.com');
      check(
        'only the one that was chosen is updated',
        twins.find((i) => i.name === 'Twin work')?.login.password === 'new-twin-password' &&
          twins.find((i) => i.name === 'Twin home')?.login.password === 'old-Twin home'
      );
      await page.close();
    }
  );

  await scenario('A vault that is slow or unreachable is not an empty one', async () => {
    const popupUrl = `chrome-extension://${EXTENSION_ID}/popup/index.html`;
    const shows = (page, text) =>
      page.eval(`document.body.innerText.includes(${JSON.stringify(text)})`);
    /** Lock and unlock on a device with no copy of the vault, as on a first sign-in. */
    const reopen = async () => {
      await tell({ type: 'VAULT_LOCK' });
      await sleep(500);
      await ext.eval(`new Promise((done) => {
        const gone = indexedDB.deleteDatabase('marksyncr-vault');
        gone.onsuccess = gone.onerror = gone.onblocked = done;
      }).then(() => true)`);
      await tell({ type: 'VAULT_UNLOCK', payload: { password: MASTER } });
    };

    // Longer than the question waits for the vault.
    server.state.itemsDelayMs = 7000;
    await reopen();
    const page = await Page.open(cdp, 'https://slow.example.test/login');
    await page.fill('#user', 'slow@example.com');
    await page.fill('#pass', 'slow-password');
    const landed = page.loaded();
    await page.click('#go');
    await landed;
    const bar = await barOf(page);
    check(
      'asks to save although the vault has not loaded',
      bar.title === 'Save this login to MarkSyncr?',
      bar.title
    );
    await act(page, 'Save');
    await until(async () => ((await page.ui()).bar?.status || '') === 'Login saved to MarkSyncr', {
      what: 'the save',
      timeout: 20000,
    });
    await page.close();

    await reopen();
    const popup = await Page.open(cdp, popupUrl);
    await popup.clickText('button', 'Vault');
    await until(() => shows(popup, 'Loading'), { what: 'the loading message' });
    let saidEmpty = false;
    await until(
      async () => {
        saidEmpty = saidEmpty || (await shows(popup, 'Your vault is empty'));
        return shows(popup, 'slow.example.test');
      },
      { what: 'the items', timeout: 20000 }
    );
    check('the popup never calls a loading vault empty', !saidEmpty);
    await popup.close();

    server.state.itemsDelayMs = 0;
    server.state.failItemsWith = 502;
    await reopen();
    const failing = await Page.open(cdp, popupUrl);
    await failing.clickText('button', 'Vault');
    await until(() => shows(failing, 'could not load your vault'), { what: 'the error' });
    check('a failed load says so, and not "empty"', !(await shows(failing, 'vault is empty')));
    await shot(failing, 'vault-could-not-load');
    server.state.failItemsWith = null;
    await failing.clickText('button', 'Try again');
    await until(() => shows(failing, 'slow.example.test'), { what: 'the items after a retry' });
    check('trying again brings the items back', true);
    await failing.close();
  });

  /** Stop the background worker, as the browser does after half a minute idle. */
  const stopWorker = async () => {
    const { targetInfos } = await cdp.send('Target.getTargets');
    const worker = targetInfos.find((t) => t.type === 'service_worker' && t.url.includes(EXTENSION_ID));
    if (worker) await cdp.send('Target.closeTarget', { targetId: worker.targetId });
    await sleep(300);
    return Boolean(worker);
  };
  const popupUrl = `chrome-extension://${EXTENSION_ID}/popup/index.html`;

  await scenario('A vault of nine thousand opens at once, and stays unlocked', async () => {
    const many = Array.from({ length: 9000 }, (_, i) => ({
      v: 1,
      id: randomUUID(),
      type: 'login',
      name: `Bulk ${String(i).padStart(4, '0')}`,
      favorite: false,
      notes: '',
      login: {
        username: `bulk${i}@example.com`,
        password: `bulk-password-${i}`,
        totp: '',
        uris: [{ uri: `https://bulk${i}.example.org`, match: 'domain' }],
      },
      history: [],
    }));
    await tell({ type: 'VAULT_IMPORT', payload: { items: many } });
    await until(async () => (await tell({ type: 'VAULT_IMPORT_PROGRESS' })).job?.running === false, {
      what: 'the import',
      timeout: 60000,
    });
    await tell({ type: 'VAULT_SYNC' });
    await sleep(1500);

    check('the worker was stopped', await stopWorker());
    const before = server.state.rowsSent;
    // Everything a slow connection would hold up.
    server.state.itemsDelayMs = 5000;
    const popup = await Page.open(cdp);
    await popup.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `localStorage.setItem('marksyncr-popup-tab', 'vault');
        new MutationObserver(() => {
          if (!window.shownAt && document.body?.innerText.includes('Bulk 0000')) window.shownAt = performance.now();
        }).observe(document, { subtree: true, childList: true, characterData: true });`,
    });
    await popup.goto(popupUrl);
    const shownAt = await until(() => popup.eval('window.shownAt'), { what: 'the list', timeout: 10000 });
    console.log(`    list on screen after ${Math.round(shownAt)} ms, from a stopped worker`);
    check('the list is on screen within a second and a half', shownAt < 1500, `${shownAt} ms`);
    check('without asking for the password again', !(await popup.hasText('Unlock your vault')));
    check('and without downloading the vault again', server.state.rowsSent - before < 100);
    await shot(popup, 'vault-all-items');
    server.state.itemsDelayMs = 0;
    await popup.close();
  });

  await scenario('The vault opens on the logins for the site', async () => {
    const site = await Page.open(cdp, 'https://bulk42.example.org/login');
    const popup = await Page.open(cdp, popupUrl);
    await cdp.send('Target.activateTarget', { targetId: site.targetId });
    await popup.goto(popupUrl);
    await until(() => popup.hasText('bulk42.example.org (1)'), { what: 'the site tab' });
    await until(() => popup.hasText('Bulk 0042'), { what: 'the login' });
    check('only that site is listed', !(await popup.hasText('Bulk 0000')));
    await shot(popup, 'vault-this-site');
    check(
      'and its toolbar button counts one',
      (await until(
        () =>
          ext.eval(`chrome.tabs.query({}).then(async (tabs) => {
            const texts = await Promise.all(tabs.map((t) => chrome.action.getBadgeText({ tabId: t.id })));
            return texts.filter(Boolean).join();
          })`),
        { what: 'the badge' }
      )) === '1'
    );
    check(
      'the popup holds no password it was not asked for',
      !(await popup.eval('document.documentElement.outerHTML')).includes('bulk-password')
    );
    await popup.click('[role=tab]:nth-child(2)');
    await until(() => popup.hasText('Bulk 0000'), { what: 'all items' });
    check('all of them are one press away', true);

    await cdp.send('Target.activateTarget', { targetId: site.targetId });
    await site.goto('https://nothing-saved.example.test/login');
    await popup.goto(popupUrl);
    await until(() => popup.hasText('No logins saved for nothing-saved.example.test.'), {
      what: 'the empty site',
    });
    await popup.clickText('button', 'Add a login for nothing-saved.example.test');
    check(
      'a new login starts with the site filled in',
      (await until(() => popup.eval('document.querySelector("[aria-label=\\"Website 1\\"]")?.value'), {
        what: 'the editor',
      })) === 'https://nothing-saved.example.test'
    );
    await popup.close();
    await site.close();
  });

  await scenario('Passkeys: made, used and brought over from Bitwarden', async () => {
    const b64u = (data) => Buffer.from(data).toString('base64url');
    const raw = (text) => Buffer.from(text, 'base64url');
    const sha = (data) => createHash('sha256').update(data).digest();
    const askWindow = async () => {
      const target = await until(
        async () =>
          (await cdp.send('Target.getTargets')).targetInfos.find((t) =>
            t.url.startsWith(`chrome-extension://${EXTENSION_ID}/passkey/`)
          ),
        { what: 'the passkey window' }
      );
      const page = await Page.attach(cdp, target.targetId);
      await until(() => page.eval('Boolean(document.querySelector("main"))'), { what: 'the question' });
      return page;
    };
    const outcome = (page) => until(() => page.eval('window.outcome'), { what: 'the answer' });
    /** What a site's server checks before letting someone in. */
    const signedBy = (key, got, challenge, rpId, origin) => {
      const client = JSON.parse(raw(got.response.clientDataJSON));
      const auth = raw(got.response.authenticatorData);
      return (
        client.type === 'webauthn.get' &&
        client.challenge === challenge &&
        client.origin === origin &&
        auth.subarray(0, 32).equals(sha(rpId)) &&
        (auth[32] & 5) === 5 &&
        verify(
          'sha256',
          Buffer.concat([auth, sha(raw(got.response.clientDataJSON))]),
          key,
          raw(got.response.signature)
        )
      );
    };

    const origin = 'https://keys.keyshop.test';
    const page = await Page.open(cdp, `${origin}/passkey`);
    check(
      'the site is told passkeys can be kept here',
      await page.eval('PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()')
    );

    // Making one.
    await page.eval(`register('${b64u('reg-1')}', 'keyshop.test')`);
    let ask = await askWindow();
    await until(() => ask.hasText('Save a passkey'), { what: 'the save question' });
    check('the window names the site and the account', await ask.hasText('keys.keyshop.test as lee@example.com'));
    await shot(ask, 'passkey-save');
    await ask.clickText('button', 'Save passkey').catch((err) => {
      if (!/closed|detached/i.test(err.message)) throw err;
    });
    const made = await outcome(page);
    check('the site gets a registration', Boolean(made.response?.attestationObject), JSON.stringify(made));
    check(
      'of the type it expects',
      await page.eval(
        `last instanceof PublicKeyCredential && last.response instanceof AuthenticatorAttestationResponse
          && last.rawId instanceof ArrayBuffer && last.getClientExtensionResults().credProps.rk === true`
      )
    );
    const key = createPublicKey({ key: raw(made.response.publicKey), type: 'spki', format: 'der' });
    const kept = (await vaultItems()).find((item) => item.name === 'Key Shop');
    check('it is in the vault as a login', kept?.login.fido2Credentials?.[0]?.rpId === 'keyshop.test');
    check(
      'and the private key reached neither the page nor the server',
      !JSON.stringify(made).includes(kept.login.fido2Credentials[0].keyValue) &&
        !server.state.requests.some((r) => r.raw.includes(kept.login.fido2Credentials[0].keyValue))
    );

    // Using it.
    await page.eval(`signIn('${b64u('login-1')}', 'keyshop.test')`);
    ask = await askWindow();
    await until(() => ask.hasText('lee@example.com'), { what: 'the passkey' });
    await shot(ask, 'passkey-sign-in');
    await ask.clickText('button', 'Sign in').catch((err) => {
      if (!/closed|detached/i.test(err.message)) throw err;
    });
    check(
      'signing in passes the checks of the site',
      signedBy(key, await outcome(page), b64u('login-1'), 'keyshop.test', origin)
    );

    // Saying no.
    await page.eval(`signIn('${b64u('login-2')}', 'keyshop.test')`);
    ask = await askWindow();
    await until(() => ask.hasText('lee@example.com'), { what: 'the passkey' });
    await cdp.send('Target.closeTarget', { targetId: ask.targetId });
    check('closing the window refuses', (await outcome(page)).error === 'NotAllowedError');

    // From the sign-in field.
    await page.eval(`signIn('${b64u('login-3')}', 'keyshop.test', { mediation: 'conditional' })`);
    await sleep(500);
    await page.click('#user');
    const menu = await until(async () => (await page.ui()).menu, { what: 'the field menu' });
    const row = menu.items.find((item) => item.text.includes('Passkey'));
    check('the sign-in field offers the passkey', Boolean(row), menu.text);
    await page.clickNode(row.nodeId);
    check(
      'and picking it signs in',
      signedBy(key, await outcome(page), b64u('login-3'), 'keyshop.test', origin)
    );

    // Another site cannot ask for it.
    const evil = await Page.open(cdp, 'https://keyshop.test.evil.test/passkey');
    await evil.eval(`signIn('${b64u('x')}', 'keyshop.test')`);
    check('another site asking for it gets an error, not a window', Boolean((await outcome(evil)).error));
    await evil.close();

    // Brought over, into a login an older version imported without its passkey.
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const exported = {
      id: randomUUID(),
      type: 1,
      name: 'Moved',
      login: {
        username: 'mo@example.com',
        password: 'moved-password',
        uris: [{ uri: 'https://moved.test', match: null }],
      },
    };
    const importFile = async (item) => {
      const file = join(userDataDir, `bw-${randomUUID()}.json`);
      writeFileSync(file, JSON.stringify({ encrypted: false, folders: [], items: [item] }));
      const options = await Page.open(cdp, `chrome-extension://${EXTENSION_ID}/options/index.html#import`);
      await until(() => options.hasText('Import into the vault'), { what: 'the options page' });
      await options.setFile('#import input[type=file]', file);
      await until(() => options.hasText('Import 1 item into vault'), { what: 'the preview' });
      const note = await options.hasText('has a passkey, which will work from MarkSyncr');
      await options.clickText('button', 'Import 1 item into vault');
      await until(() => options.hasText('Imported '), { what: 'the import' });
      const text = await options.eval('document.querySelector("[role=status]").innerText');
      await options.close();
      return { note, text };
    };
    await importFile(exported);
    const second = await importFile({
      ...exported,
      notes: 'recovery code 1234',
      login: {
        ...exported.login,
        fido2Credentials: [
          {
            credentialId: randomUUID(),
            keyType: 'public-key',
            keyAlgorithm: 'ECDSA',
            keyCurve: 'P-256',
            keyValue: pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
            rpId: 'moved.test',
            userHandle: 'dXNlci05',
            userName: 'mo@example.com',
            counter: '0',
            rpName: 'Moved',
            userDisplayName: 'Mo',
            discoverable: 'true',
            creationDate: '2026-01-01T00:00:00.000Z',
          },
        ],
      },
    });
    check('the import says the passkey will work', second.note);
    check('and adds it to the login already there', second.text.includes('added missing notes, passkeys or other details to 1'), second.text);
    check(
      'with its notes',
      (await vaultItems()).find((item) => item.name === 'Moved')?.notes === 'recovery code 1234'
    );
    check('without a second copy', (await vaultItems()).filter((item) => item.name === 'Moved').length === 1);

    await page.goto('https://moved.test/passkey');
    // Locked, and after a restart of the worker: the window unlocks first.
    await tell({ type: 'VAULT_LOCK' });
    await page.eval(`signIn('${b64u('login-9')}', 'moved.test')`);
    ask = await askWindow();
    await until(() => ask.hasText('Unlock your vault'), { what: 'the unlock form' });
    await ask.fill('#vault-password', MASTER);
    await ask.press('Enter');
    await until(() => ask.hasText('mo@example.com'), { what: 'the passkey' });
    await ask.clickText('button', 'Sign in').catch((err) => {
      if (!/closed|detached/i.test(err.message)) throw err;
    });
    check(
      'the passkey from Bitwarden signs in',
      signedBy(pair.publicKey, await outcome(page), b64u('login-9'), 'moved.test', 'https://moved.test')
    );

    // The worker stopped while the window is up: the browser's own question
    // must not open, and the window must still be able to answer.
    await page.goto('https://moved.test/passkey');
    await tell({ type: 'VAULT_LOCK' });
    await page.eval(`signIn('${b64u('login-10')}', 'moved.test')`);
    ask = await askWindow();
    await until(() => ask.hasText('Unlock your vault'), { what: 'the unlock form' });
    check('the worker was stopped under the window', await stopWorker());
    await sleep(1000);
    const early = await page.eval('window.outcome');
    check('the page is still waiting', early === null, JSON.stringify(early));
    await ask.fill('#vault-password', MASTER);
    await ask.press('Enter');
    await until(() => ask.hasText('mo@example.com'), { what: 'the passkey' });
    await ask.clickText('button', 'Sign in').catch((err) => {
      if (!/closed|detached/i.test(err.message)) throw err;
    });
    check(
      'the same window signs in',
      signedBy(pair.publicKey, await outcome(page), b64u('login-10'), 'moved.test', 'https://moved.test')
    );
    await page.close();
  });

  await scenario('Addresses, new passwords, and items that ask again', async () => {
    await tell({
      type: 'VAULT_SAVE_ITEM',
      payload: {
        type: 'identity',
        fields: {
          name: 'Home',
          identity: { firstName: 'Lee', lastName: 'Park', address1: '1 Main St', city: 'Gdynia' },
        },
      },
    });
    const page = await Page.open(cdp, 'https://delivery.example.test/address');
    await page.click('#fn');
    const menu = await until(async () => (await page.ui()).menu, { what: 'the identities' });
    await page.clickNode(menu.items[0].nodeId);
    await until(async () => (await page.eval('document.querySelector("#ct").value')) === 'Gdynia', {
      what: 'the address',
    });
    check('an address form is filled', (await page.eval('document.querySelector("#ln").value')) === 'Park');

    await page.goto('https://fresh.example.test/change');
    await page.click('#new1');
    const offer = await until(async () => (await page.ui()).menu, { what: 'the new password' });
    await page.clickNode(offer.items[0].nodeId);
    const typed = await until(() => page.eval('document.querySelector("#new1").value'), {
      what: 'the new password',
    });
    check(
      'a strong password goes in both boxes and not the current one',
      typed.length === 20 &&
        (await page.eval('document.querySelector("#new2").value')) === typed &&
        (await page.eval('document.querySelector("#cur").value')) === ''
    );

    await tell({
      type: 'VAULT_SAVE_ITEM',
      payload: {
        type: 'login',
        fields: {
          name: 'Careful',
          reprompt: 1,
          login: {
            username: 'care@example.com',
            password: 'careful-password',
            uris: [{ uri: 'https://careful.example.test', match: 'domain' }],
          },
        },
      },
    });
    await page.goto('https://careful.example.test/login');
    await page.click('#user');
    const careful = await until(async () => (await page.ui()).menu, { what: 'the login' });
    await page.clickNode(careful.items[0].nodeId);
    await until(async () => (await page.ui()).menu?.text.includes('vault password first'), {
      what: 'the refusal',
    });
    check('is not filled from the page', (await page.eval('document.querySelector("#pass").value')) === '');
    await page.close();
  });

  await scenario('One click brings a whole Bitwarden account over', async () => {
    const bitwarden = bitwardenAccount({
      email: 'mia@example.com',
      password: 'bitwarden master pw',
      twoFactorCode: '246810',
      folders: ['Home'],
      items: [
        {
          type: 1, name: 'Bw shop', folder: 'Home',
          login: {
            username: 'mia@example.com', password: 'from-bitwarden',
            uris: [{ uri: 'https://bwshop.example.test', match: null }],
          },
        },
        {
          type: 3, name: 'Bw visa',
          card: { cardholderName: 'Mia Example', brand: 'Visa', number: '4012888888881881', expMonth: '4', expYear: '2033', code: '321' },
        },
        {
          type: 4, name: 'Bw me',
          identity: { firstName: 'Mia', lastName: 'Example', email: 'mia@example.com', country: 'US', state: 'CA' },
        },
        // Enough to go up in several batches.
        ...Array.from({ length: 450 }, (_, i) => ({
          type: 1, name: `Bulk ${i}`, login: { username: `u${i}`, password: `p${i}`, uris: [] },
        })),
      ],
    });
    server.state.bitwarden = bitwarden.answer;
    const before = (await vaultItems()).length;
    await tell({ type: 'VAULT_LOCK' });

    const page = await Page.open(cdp, `chrome-extension://${EXTENSION_ID}/options/index.html#import-bitwarden`);
    await until(() => page.hasText('Your MarkSyncr vault is locked'), { what: 'the lock notice' });
    await page.fill('input[aria-label="MarkSyncr vault password"]', MASTER);
    await page.clickText('button', 'Unlock');
    await until(async () => !(await page.hasText('Your MarkSyncr vault is locked')), { what: 'the unlock' });
    check('the vault unlocks on the import page itself', true);
    await shot(page, 'bitwarden-account');

    await page.fill('form input[type="email"]', 'Mia@Example.com');
    await page.fill('input[aria-label="Bitwarden master password"]', 'wrong');
    await page.clickText('button', 'Import from Bitwarden');
    await until(() => page.hasText('did not accept that email and master password'), { what: 'the refusal' });
    await page.eval(`document.querySelector('input[aria-label="Bitwarden master password"]').select()`);
    await page.type('bitwarden master pw');
    await page.clickText('button', 'Import from Bitwarden');
    await until(() => page.hasText('The 6-digit code'), { what: 'the two-step question' });
    server.state.refuseBatches = 1;
    await page.fill('input[aria-label="Verification code"]', '246 810');
    await page.clickText('button', 'Continue');
    await until(() => page.hasText('Imported 453'), { what: 'the import', timeout: 30000 });
    await shot(page, 'bitwarden-account-done');
    const items = await vaultItems();
    check('everything is in the vault, through a server hiccup', items.length === before + 453, String(items.length - before));
    check('says what came over, by kind', await page.hasText('Bitwarden held 451 logins, 1 card, 1 identity.'));
    check('the login keeps its folder', items.find((item) => item.name === 'Bw shop')?.folder === 'Home');
    check(
      'the master password went nowhere, to either server',
      !bitwarden.seen.join('\n').includes('bitwarden master pw') &&
        !server.state.requests.some((request) => request.raw.includes('from-bitwarden'))
    );
    check('nothing is asked of Bitwarden but to read', bitwarden.paths.every((path) => /prelogin|token|sync/.test(path)));

    // And again: nothing twice.
    await page.clickText('button', 'Import again');
    await until(() => page.hasText('Import everything from Bitwarden'), { what: 'the sign-in again' });
    await page.fill('form input[type="email"]', 'mia@example.com');
    await page.fill('input[aria-label="Bitwarden master password"]', 'bitwarden master pw');
    await page.clickText('button', 'Import from Bitwarden');
    await until(() => page.hasText('The 6-digit code'), { what: 'the code again' });
    await page.fill('input[aria-label="Verification code"]', '246810');
    await page.clickText('button', 'Continue');
    await until(() => page.hasText('Imported 0, 453 already in the vault'), { what: 'the second import' });
    check('a second import adds nothing', (await vaultItems()).length === before + 453);
    await page.close();
    server.state.bitwarden = null;
  });

  await scenario('Registering with an identity from the vault', async () => {
    const pickNamed = async (page, name) => {
      const menu = await until(
        async () => (await page.ui()).menu?.items.some((item) => item.text.includes(name)) && (await page.ui()).menu,
        { what: `"${name}" in the menu` }
      );
      await page.clickNode(menu.items.find((item) => item.text.includes(name)).nodeId);
    };
    const value = (page, id) => page.eval(`document.querySelector("#${id}").value`);

    const page = await Page.open(cdp, 'https://signup.example.test/register');
    // From the email box, which used to be taken for a sign-in's.
    await page.click('#user');
    await pickNamed(page, 'Bw me');
    await until(async () => (await value(page, 'sa')) === 'California', { what: 'the state, loaded late' });
    check('name and email are filled', (await value(page, 'fn')) === 'Mia' && (await value(page, 'user')) === 'mia@example.com');
    check('"US" picks "United States"', (await value(page, 'co')) === 'United States');
    check('"CA" picks "California" once the list arrives', (await value(page, 'sa')) === 'California');

    await page.click('#pass');
    await pickNamed(page, 'Use a strong password');
    const made = await until(() => value(page, 'pass'), { what: 'the password' });
    check('a strong password goes in both boxes, unmarked as they are', made.length === 20 && (await value(page, 'pass2')) === made);
    await shot(page, 'registration');
    const landed = page.loaded();
    await page.click('#go');
    await landed;
    const bar = await until(async () => (await page.ui()).bar, { what: 'the save question' });
    check('and the new account is offered for saving', bar.text.includes('mia@example.com'), bar.text);

    await page.goto('https://tiny.example.test/join');
    await page.click('#user');
    await pickNamed(page, 'Bw me');
    await until(async () => (await value(page, 'user')) === 'mia@example.com', { what: 'the email' });
    check('a two-box sign-up gets the email', true);

    await page.goto('https://plain.example.test/login');
    await page.click('#user');
    await sleep(700);
    check('a sign-in form with nothing saved is left alone', !(await page.ui()).menu);
    await page.close();
  });

  await scenario('Turning the asking off turns it off', async () => {
    await tell({
      type: 'AUTOFILL_SET_PREFS',
      payload: { askToSave: false, askToSaveCards: false },
    });
    const page = await Page.open(cdp, 'https://quiet.example.test/login');
    await page.fill('#user', 'gina@example.com');
    await page.fill('#pass', 'quiet-password');
    const landed = page.loaded();
    await page.click('#go');
    await landed;
    check('no question with "ask to save" off', await noBar(page));
    await tell({ type: 'AUTOFILL_SET_PREFS', payload: { askToSave: true, askToSaveCards: true } });
    await page.close();
  });
} finally {
  browser.stop();
  await server.close();
  rmSync(userDataDir, { recursive: true, force: true });
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length} of ${results.length} checks passed.`);
if (failed.length) {
  console.log('\nFailed:');
  for (const result of failed) console.log(`  ${result.scenario}: ${result.name}`);
  process.exit(1);
}
