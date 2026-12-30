/**
 * Which passkey requests are answered, and with what.
 * @module __tests__/passkeys-background.test
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createItem, createPasskey } from '@marksyncr/vault';

const { state, browserMock } = vi.hoisted(() => {
  const state = { items: [], locked: false, exists: true, prefs: { passkeys: true }, top: null, url: '' };
  const browserMock = {
    runtime: { id: 'ext', getURL: (path) => `chrome-extension://ext/${path}` },
    windows: {
      get: vi.fn(async () => null),
      create: vi.fn(async ({ url }) => {
        state.url = url;
        return { id: 7 };
      }),
      remove: vi.fn(async () => {}),
    },
  };
  return { state, browserMock };
});
vi.mock('webextension-polyfill', () => ({ default: browserMock }));
vi.mock('../src/background/vault-session.js', () => ({
  getUnlockedItems: vi.fn(async () =>
    state.locked ? { success: false, locked: true } : { success: true, items: state.items }
  ),
  getVaultStatus: vi.fn(async () => ({ success: true, exists: state.exists })),
  isVerified: (item) => item.reprompt !== 1,
  saveItem: vi.fn(async (item) => {
    state.items = [...state.items.filter((it) => it.id !== item.id), item];
    return { success: true, item };
  }),
  vaultExists: vi.fn(async () => state.exists),
  verifyPassword: vi.fn(),
}));
vi.mock('../src/background/autofill.js', () => ({
  getAutofillPrefs: async () => state.prefs,
  isExtensionPage: (sender) => sender.url.startsWith('chrome-extension://ext/'),
  topFrameUrl: async () => state.top,
}));

const { createForPage, getForPage, offerForPage, passkeyRowsFor, handlePasskeyMessage, siteOf } =
  await import('../src/background/passkeys.js');

const from = (url, frameId = 0) => ({ id: 'ext', url, frameId, tab: { id: 1, windowId: 2 } });
const ours = { id: 'ext', url: 'chrome-extension://ext/passkey/index.html' };
const PAGE = from('https://login.shop.test/signin');
const FALLBACK = { fallback: true };

const requestId = () => state.url.split('#')[1];
const windowAsk = async (type, payload) => {
  await vi.waitFor(() => expect(state.url).not.toBe(''));
  return handlePasskeyMessage({ type, payload: { id: requestId(), ...payload } }, ours);
};

async function loginWithPasskey(rpId, extra = {}) {
  const { passkey, response } = await createPasskey({
    rpId,
    userHandle: 'dQ',
    userName: 'ann',
    challenge: 'YQ',
    origin: `https://${rpId}`,
  });
  const item = createItem('login', {
    name: rpId,
    login: { username: 'ann', uris: [{ uri: `https://${rpId}` }], fido2Credentials: [passkey] },
    ...extra,
  });
  return { item, id: response.credentialId };
}

beforeEach(() => {
  Object.assign(state, {
    items: [],
    locked: false,
    exists: true,
    prefs: { passkeys: true },
    top: null,
    url: '',
  });
  browserMock.windows.create.mockClear();
});

describe('which site a request is for', () => {
  it('is the page itself or a parent of it, and nobody else', () => {
    expect(siteOf(PAGE).rpId).toBe('login.shop.test');
    expect(siteOf(PAGE, 'shop.test')).toMatchObject({
      rpId: 'shop.test',
      origin: 'https://login.shop.test',
    });
    for (const other of ['test', 'hop.test', 'evil.test', 'a.login.shop.test']) {
      expect(siteOf(PAGE, other)).toBeNull();
    }
    expect(siteOf(from('https://alice.github.io/'), 'github.io')).toBeNull();
  });

  it('needs a secure page with a name', () => {
    expect(siteOf(from('http://shop.test/'))).toBeNull();
    expect(siteOf(from('https://127.0.0.1/'))).toBeNull();
    expect(siteOf(from('http://localhost:3000/')).rpId).toBe('localhost');
  });
});

describe('requests left to the browser', () => {
  it.each([
    ['passkeys are switched off', () => (state.prefs = { passkeys: false })],
    ['there is no vault', () => (state.exists = false)],
    ['nothing is saved for the site', () => {}],
  ])('when %s', async (_why, set) => {
    set();
    expect(await getForPage({ challenge: 'YQ' }, PAGE)).toEqual(FALLBACK);
    expect(browserMock.windows.create).not.toHaveBeenCalled();
  });

  it('when a frame from another site asks', async () => {
    state.items = [(await loginWithPasskey('login.shop.test')).item];
    state.top = 'https://news.test/';
    expect(await getForPage({ challenge: 'YQ' }, from(PAGE.url, 3))).toEqual(FALLBACK);
  });

  it('when a security key or another algorithm is asked for', async () => {
    const base = { challenge: 'YQ', userHandle: 'dQ' };
    expect(await createForPage({ ...base, attachment: 'cross-platform' }, PAGE)).toEqual(FALLBACK);
    expect(await createForPage({ ...base, algorithms: [-257] }, PAGE)).toEqual(FALLBACK);
  });
});

describe('signing in', () => {
  it('signs only after the window says so, for the origin the browser reported', async () => {
    const mine = await loginWithPasskey('shop.test');
    const other = await loginWithPasskey('evil.test');
    state.items = [mine.item, other.item];
    const answer = getForPage(
      { challenge: 'Y2g', rpId: 'shop.test', origin: 'https://evil.test' },
      PAGE
    );
    const shown = await windowAsk('PASSKEY_PENDING');
    expect(shown.passkeys.map((p) => p.id)).toEqual([mine.id]);
    expect(JSON.stringify(shown)).not.toContain(mine.item.login.fido2Credentials[0].keyValue);

    // A passkey for another site cannot be chosen by asking for it.
    expect(await windowAsk('PASSKEY_ANSWER', { action: 'use', choice: other.id })).toMatchObject({
      success: false,
    });
    await windowAsk('PASSKEY_ANSWER', { action: 'use', choice: mine.id });
    const { response } = await answer;
    expect(JSON.parse(Buffer.from(response.clientDataJSON, 'base64url'))).toMatchObject({
      type: 'webauthn.get',
      challenge: 'Y2g',
      origin: 'https://login.shop.test',
    });
  });

  it('cannot be answered, or read, by a web page', async () => {
    state.items = [(await loginWithPasskey('shop.test')).item];
    const answer = getForPage({ challenge: 'YQ', rpId: 'shop.test' }, PAGE);
    await vi.waitFor(() => expect(state.url).not.toBe(''));
    for (const type of ['PASSKEY_PENDING', 'PASSKEY_ANSWER', 'PASSKEY_VERIFY']) {
      const res = await handlePasskeyMessage({ type, payload: { id: requestId(), action: 'use' } }, PAGE);
      expect(res).toEqual({ success: false, error: 'Not allowed' });
    }
    await windowAsk('PASSKEY_ANSWER', { action: 'cancel' });
    expect((await answer).error.name).toBe('NotAllowedError');
  });

  it('holds back an item that asks for the vault password', async () => {
    const mine = await loginWithPasskey('shop.test', { reprompt: 1 });
    state.items = [mine.item];
    const answer = getForPage({ challenge: 'YQ', rpId: 'shop.test' }, PAGE);
    expect(await windowAsk('PASSKEY_ANSWER', { action: 'use', choice: mine.id })).toMatchObject({
      success: false,
      reprompt: true,
    });
    await windowAsk('PASSKEY_ANSWER', { action: 'other' });
    expect(await answer).toEqual(FALLBACK);
  });

  it('asks to unlock when the vault is locked, and ends when the page gives up', async () => {
    state.locked = true;
    let cancel;
    const answer = getForPage({ challenge: 'YQ' }, PAGE, (fn) => (cancel = fn));
    expect(await windowAsk('PASSKEY_PENDING')).toMatchObject({ locked: true });
    cancel();
    expect((await answer).error.name).toBe('NotAllowedError');
    expect(browserMock.windows.remove).toHaveBeenCalledWith(7);
  });

  it('offers passkeys in the field menu of the frame that asked, and no other', async () => {
    const mine = await loginWithPasskey('shop.test');
    state.items = [mine.item];
    const answer = offerForPage({ challenge: 'YQ', rpId: 'shop.test' }, PAGE);
    await vi.waitFor(() => expect(passkeyRowsFor(PAGE, state.items)).toHaveLength(1));
    expect(passkeyRowsFor(from(PAGE.url, 9), state.items)).toEqual([]);
    const picked = await handlePasskeyMessage({ type: 'PASSKEY_PICK', payload: { id: mine.id } }, PAGE);
    expect(picked).toEqual({ success: true });
    expect((await answer).response.credentialId).toBe(mine.id);
    expect(passkeyRowsFor(PAGE, state.items)).toEqual([]);
  });
});

describe('making one', () => {
  const ASK = {
    challenge: 'YQ',
    rpId: 'shop.test',
    rpName: 'Shop',
    userHandle: 'dQ',
    userName: 'ann',
    algorithms: [-7, -257],
  };

  it('keeps it with the login it belongs to, replacing the one for that account', async () => {
    const mine = await loginWithPasskey('shop.test');
    state.items = [mine.item];
    const answer = createForPage(ASK, PAGE);
    const shown = await windowAsk('PASSKEY_PENDING');
    expect(shown.logins).toMatchObject([{ id: mine.item.id, same: true, replaces: true }]);
    await windowAsk('PASSKEY_ANSWER', { action: 'use', choice: mine.item.id });
    const { response } = await answer;
    expect(state.items).toHaveLength(1);
    expect(state.items[0].login.fido2Credentials).toHaveLength(1);
    expect(response.credentialId).not.toBe(mine.id);
    expect(JSON.stringify(response)).not.toContain(
      state.items[0].login.fido2Credentials[0].keyValue
    );
  });

  it('makes a new login when asked to', async () => {
    const answer = createForPage(ASK, PAGE);
    await windowAsk('PASSKEY_ANSWER', { action: 'use' });
    await answer;
    expect(state.items[0]).toMatchObject({
      name: 'Shop',
      login: { username: 'ann', uris: [{ uri: 'https://shop.test' }] },
    });
  });

  it('tells the site nothing when the vault did not take it', async () => {
    const { saveItem } = await import('../src/background/vault-session.js');
    saveItem.mockResolvedValueOnce({ success: false, error: 'offline' });
    const answer = createForPage(ASK, PAGE);
    expect(await windowAsk('PASSKEY_ANSWER', { action: 'use' })).toMatchObject({ error: 'offline' });
    await windowAsk('PASSKEY_ANSWER', { action: 'cancel' });
    expect((await answer).response).toBeUndefined();
  });

  it('says when this account already has one here', async () => {
    const mine = await loginWithPasskey('shop.test');
    state.items = [mine.item];
    const answer = createForPage({ ...ASK, exclude: [mine.id] }, PAGE);
    expect((await windowAsk('PASSKEY_PENDING')).already).toBe(true);
    await windowAsk('PASSKEY_ANSWER', { action: 'already' });
    expect((await answer).error.name).toBe('InvalidStateError');
  });
});
