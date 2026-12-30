/**
 * Offering to save a login or a card. These pin what matters about it: the
 * captured secret never goes back to the page, only the tab's own top frame
 * can answer, an existing password is only replaced when it is clear which
 * login is meant, and a card is put together across frames without losing a
 * part.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockBrowser, state } = vi.hoisted(() => {
  const state = {
    items: [],
    locked: false,
    exists: true,
    session: {},
    local: {},
    topUrl: 'https://shop.example.com/checkout',
    sent: [],
    saved: [],
    saveResults: [],
    onRemoved: null,
  };
  const area = (bag) => ({
    get: vi.fn(async (key) => (key in state[bag] ? { [key]: state[bag][key] } : {})),
    set: vi.fn(async (obj) => {
      // Stored the way the browser stores it: as a copy.
      Object.assign(state[bag], JSON.parse(JSON.stringify(obj)));
    }),
    remove: vi.fn(async (key) => {
      delete state[bag][key];
    }),
  });
  const mockBrowser = {
    runtime: { id: 'ext-id', getURL: (path = '') => `chrome-extension://ext-id/${path}` },
    storage: { local: area('local'), session: area('session') },
    tabs: {
      query: vi.fn(async () => [{ id: 7 }]),
      sendMessage: vi.fn(async (tabId, message, opts) => {
        state.sent.push({ tabId, message, opts });
        if (message.type === 'AUTOFILL_TOP_URL') return { url: state.topUrl };
        return { success: true };
      }),
      onRemoved: { addListener: vi.fn((fn) => (state.onRemoved = fn)) },
    },
    action: { openPopup: vi.fn(async () => {}) },
    commands: { onCommand: { addListener: vi.fn() } },
  };
  return { mockBrowser, state };
});

vi.mock('webextension-polyfill', () => ({ default: mockBrowser }));
vi.mock('../src/lib/api.js', () => ({ apiRequest: vi.fn() }));
vi.mock('../src/lib/vault-api.js', () => ({}));
vi.mock('../src/background/vault-session.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    // The real one: it is what records password history and merges an edit.
    buildItem: actual.buildItem,
    invalidateItemCache: vi.fn(),
    vaultExists: vi.fn(async () => state.exists),
    getUnlockedItems: vi.fn(async () =>
      state.locked
        ? { success: false, locked: true, error: 'Vault is locked' }
        : { success: true, items: state.items }
    ),
    saveItem: vi.fn(async (item) => {
      const scripted = state.saveResults.shift();
      if (scripted) return scripted;
      state.saved.push(item);
      return { success: true, item };
    }),
  };
});

const { handleAutofillMessage } = await import('../src/background/autofill.js');
const save = await import('../src/background/autofill-save.js');
const vault = await import('../src/background/vault-session.js');

const route = (type, payload, sender) =>
  handleAutofillMessage({ type, payload }, sender) ||
  save.handleAutofillSaveMessage({ type, payload }, sender);
const frame = (url, frameId = 0, tabId = 7) => ({ id: 'ext-id', url, frameId, tab: { id: tabId } });
const popup = { id: 'ext-id', url: 'chrome-extension://ext-id/popup/index.html' };
/** The options page is opened in a tab, so unlike the popup it has one. */
const optionsTab = {
  id: 'ext-id',
  url: 'chrome-extension://ext-id/options/index.html',
  frameId: 0,
  tab: { id: 3 },
};
/** Long enough for a zero-delay timer to run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

const login = (id, uri, username, password, extra = {}) => ({
  id,
  type: 'login',
  name: extra.name || id,
  revision: 3,
  history: [],
  login: { username, password, totp: '', uris: [{ uri, match: 'domain' }] },
  ...extra,
});

const SITE = 'https://example.com/login';
const submit = (payload, sender = frame(SITE)) => route('AUTOFILL_CAPTURE_LOGIN', payload, sender);
const pending = (sender = frame('https://example.com/home')) =>
  route('AUTOFILL_PAGE_READY', undefined, sender);
const answer = (payload, sender = frame('https://example.com/home')) =>
  route('AUTOFILL_PROMPT_ACTION', payload, sender);

beforeEach(async () => {
  state.items = [];
  state.locked = false;
  state.exists = true;
  state.session = {};
  state.local = {};
  state.topUrl = 'https://shop.example.com/checkout';
  state.sent = [];
  state.saved = [];
  state.saveResults = [];
  save.timing.pushDelayMs = 0;
  save.timing.cardSettleMs = 0;
  vi.clearAllMocks();
});

afterEach(async () => {
  vi.useRealTimers();
  // Let any push scheduled by this test fire here, not inside the next one.
  await new Promise((resolve) => setTimeout(resolve, 3));
});

describe('a new login', () => {
  it('is offered, and saved for the site it was typed on when accepted', async () => {
    const res = await submit({ username: 'ann', password: 'hunter2', kind: 'login' });
    expect(res).toEqual({ success: true, prompted: true });

    const { prompt } = await pending();
    expect(prompt).toMatchObject({
      kind: 'login',
      mode: 'save',
      host: 'example.com',
      title: 'Save this login to MarkSyncr?',
      detail: 'ann · example.com',
      primary: 'Save',
    });

    const done = await answer({ id: prompt.id, action: 'save' });
    expect(done).toEqual({ success: true, message: 'Login saved to MarkSyncr' });
    expect(state.saved).toHaveLength(1);
    expect(state.saved[0]).toMatchObject({
      type: 'login',
      name: 'example.com',
      login: {
        username: 'ann',
        password: 'hunter2',
        uris: [{ uri: 'https://example.com', match: 'domain' }],
      },
    });
    expect((await pending()).prompt).toBeNull();
  });

  it('never sends the password back to the page', async () => {
    await submit({ username: 'ann', password: 'correct-horse-battery', kind: 'login' });
    const res = await pending();
    expect(JSON.stringify(res)).not.toContain('correct-horse-battery');
    await new Promise((r) => setTimeout(r, 5));
    const pushed = state.sent.filter((s) => s.message.type === 'AUTOFILL_PROMPT');
    expect(pushed).toHaveLength(1);
    expect(pushed[0].opts).toEqual({ frameId: 0 });
    expect(JSON.stringify(pushed)).not.toContain('correct-horse-battery');
  });

  it('is shown on whatever page the tab lands on, since a sign-in navigates', async () => {
    await submit(
      { username: 'ann', password: 'pw', kind: 'login' },
      frame('https://accounts.example.com/signin')
    );
    const { prompt } = await pending(frame('https://app.example.org/dashboard'));
    expect(prompt.host).toBe('accounts.example.com');
    await answer({ id: prompt.id, action: 'save' }, frame('https://app.example.org/dashboard'));
    // Saved for where it was typed, not where the tab ended up.
    expect(state.saved[0].login.uris).toEqual([
      { uri: 'https://accounts.example.com', match: 'domain' },
    ]);
  });

  it('keeps a port and plain http in the saved website', async () => {
    await submit(
      { username: 'ann', password: 'pw', kind: 'login' },
      frame('http://localhost:8080/login')
    );
    const { prompt } = await pending(frame('http://localhost:8080/'));
    await answer({ id: prompt.id, action: 'save' }, frame('http://localhost:8080/'));
    expect(state.saved[0].login.uris[0].uri).toBe('http://localhost:8080');
  });
});

describe('a login the vault already knows', () => {
  it('is not asked about when nothing changed', async () => {
    state.items = [login('a', 'https://example.com', 'Ann', 'hunter2')];
    expect((await submit({ username: 'ann', password: 'hunter2', kind: 'login' })).prompted).toBe(
      false
    );
    expect((await pending()).prompt).toBeNull();
  });

  it('is offered as an update when the password changed, and keeps the old one in history', async () => {
    state.items = [login('a', 'https://example.com', 'ann', 'old-pw', { name: 'Example' })];
    await submit({ username: 'ann', password: 'new-pw', kind: 'login' });
    const { prompt } = await pending();
    expect(prompt).toMatchObject({
      mode: 'update',
      primary: 'Update',
      title: 'Update this saved login in MarkSyncr?',
    });
    expect(prompt.choices).toEqual([{ id: 'a', label: 'Example (ann)' }]);
    // It names the saved item it would change, not just the username.
    expect(prompt.detail).toBe('Example (ann) · example.com');

    const done = await answer({ id: prompt.id, action: 'save', targetId: 'a' });
    expect(done.message).toBe('Login updated in MarkSyncr');
    expect(state.saved[0].id).toBe('a');
    expect(state.saved[0].revision).toBe(3);
    expect(state.saved[0].login).toMatchObject({ username: 'ann', password: 'new-pw' });
    expect(state.saved[0].history.map((h) => h.password)).toEqual(['old-pw']);
  });

  it('gains its username when it was saved without one', async () => {
    state.items = [login('a', 'https://example.com', '', 'same-pw')];
    await submit({ username: 'ann', password: 'same-pw', kind: 'login' });
    const { prompt } = await pending();
    expect(prompt.mode).toBe('update');
    await answer({ id: prompt.id, action: 'save', targetId: 'a' });
    expect(state.saved[0]).toMatchObject({
      id: 'a',
      login: { username: 'ann', password: 'same-pw' },
    });
    expect(state.saved[0].history).toEqual([]);
  });

  it('prefers the login saved for this exact host over a parent host', async () => {
    state.items = [
      login('parent', 'https://example.com', 'ann', 'p1'),
      login('exact', 'https://app.example.com', 'ann', 'p2'),
    ];
    const decision = save.evaluateLogin(state.items, 'https://app.example.com/login', {
      username: 'ann',
      password: 'new',
    });
    expect(decision).toEqual({ action: 'update', targetIds: ['exact'], allowNew: false });
  });

  it('is a different login when the username differs', async () => {
    state.items = [login('a', 'https://example.com', 'ann', 'pw')];
    await submit({ username: 'bob', password: 'pw2', kind: 'login' });
    expect((await pending()).prompt.mode).toBe('save');
  });

  it('never matches a login for a sibling or look-alike site', async () => {
    state.items = [login('a', 'https://alice.github.io', 'ann', 'old')];
    const decision = save.evaluateLogin(state.items, 'https://mallory.github.io/login', {
      username: 'ann',
      password: 'new',
    });
    expect(decision).toEqual({ action: 'save' });
  });
});

describe('a password with no username to go by', () => {
  beforeEach(() => {
    state.items = [
      login('a', 'https://example.com', 'ann', 'pw-a', { name: 'Work' }),
      login('b', 'https://example.com', 'bob', 'pw-b', { name: 'Home' }),
    ];
  });

  it('asks which login it is, or whether it is a new one', async () => {
    await submit({ username: '', password: 'changed', kind: 'change' });
    const { prompt } = await pending();
    expect(prompt.mode).toBe('update');
    expect(prompt.detail).toBe('No username · example.com');
    expect(prompt.choices).toEqual([
      { id: 'a', label: 'Work (ann)' },
      { id: 'b', label: 'Home (bob)' },
      { id: save.NEW_ITEM, label: 'Save as a new login' },
    ]);
  });

  it('updates the one that was picked', async () => {
    await submit({ username: '', password: 'changed', kind: 'change' });
    const { prompt } = await pending();
    await answer({ id: prompt.id, action: 'save', targetId: 'b' });
    expect(state.saved[0]).toMatchObject({
      id: 'b',
      login: { username: 'bob', password: 'changed' },
    });
  });

  it('saves a new login when that was picked', async () => {
    await submit({ username: '', password: 'changed', kind: 'change' });
    const { prompt } = await pending();
    await answer({ id: prompt.id, action: 'save', targetId: save.NEW_ITEM });
    expect(state.saved[0].id).not.toBe('a');
    expect(state.saved[0].id).not.toBe('b');
    expect(state.saved[0].login).toMatchObject({ username: '', password: 'changed' });
  });

  it('never overwrites a saved password on a guess: with no choice made, it asks', async () => {
    await submit({ username: '', password: 'changed', kind: 'change' });
    const { prompt } = await pending();
    // No choice, and a choice that is not one of the candidates.
    for (const targetId of [undefined, 'not-a-candidate']) {
      const res = await answer({ id: prompt.id, action: 'save', targetId });
      expect(res).toMatchObject({ success: false, choose: true });
      expect(res.prompt.choices.map((c) => c.id)).toEqual(['a', 'b', save.NEW_ITEM]);
    }
    expect(state.saved).toEqual([]);
    // The question is still there, and a real choice goes through.
    await answer({ id: prompt.id, action: 'save', targetId: 'a' });
    expect(state.saved[0]).toMatchObject({ id: 'a', login: { password: 'changed' } });
  });

  it('is not asked about when it is a password one of them already has', async () => {
    expect((await submit({ username: '', password: 'pw-b', kind: 'login' })).prompted).toBe(false);
  });
});

describe('a two-step sign-in', () => {
  it('remembers the username from the first step for the same site', async () => {
    await submit(
      { username: 'ann@example.com', password: '', kind: 'identifier' },
      frame('https://login.example.com/id')
    );
    await submit(
      { username: '', password: 'pw', kind: 'login' },
      frame('https://login.example.com/password')
    );
    expect((await pending()).prompt.detail).toBe('ann@example.com · login.example.com');
  });

  it('does not carry a username from one site to another, or between tabs', async () => {
    await submit(
      { username: 'ann@example.com', password: '', kind: 'identifier' },
      frame('https://one.example/id')
    );
    await submit(
      { username: '', password: 'pw', kind: 'login' },
      frame('https://two.example/password')
    );
    expect((await pending()).prompt.detail).toBe('No username · two.example');

    await submit(
      { username: 'ann@example.com', password: '', kind: 'identifier' },
      frame('https://one.example/id', 0, 8)
    );
    await submit(
      { username: '', password: 'pw', kind: 'login' },
      frame('https://one.example/password', 0, 9)
    );
    expect((await pending(frame('https://one.example/', 0, 9))).prompt.detail).toBe(
      'No username · one.example'
    );
  });

  it('forgets the remembered username after a while', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    await submit({ username: 'ann', password: '', kind: 'identifier' });
    vi.setSystemTime(new Date('2026-01-01T00:11:00Z'));
    await submit({ username: '', password: 'pw', kind: 'login' });
    expect((await pending()).prompt.detail).toBe('No username · example.com');
  });
});

describe('who may ask and who may answer', () => {
  it('ignores anything that is not our content script in a tab', async () => {
    const payload = { username: 'ann', password: 'pw', kind: 'login' };
    expect(await submit(payload, popup)).toEqual({ success: false, error: 'Not allowed' });
    expect(
      await submit(payload, { id: 'other-ext', url: SITE, frameId: 0, tab: { id: 7 } })
    ).toEqual({
      success: false,
      error: 'Not allowed',
    });
    expect(await submit(payload, frame('chrome://settings'))).toEqual({
      success: false,
      error: 'Not allowed',
    });
    expect(state.session).toEqual({});
  });

  it('lets only the top frame of the same tab answer, by the prompt id', async () => {
    await submit({ username: 'ann', password: 'pw', kind: 'login' });
    const { prompt } = await pending();

    expect(
      await answer({ id: prompt.id, action: 'save' }, frame('https://ads.example.net/frame', 3))
    ).toEqual({
      success: false,
      error: 'Not allowed',
    });
    expect(
      await answer({ id: prompt.id, action: 'save' }, frame('https://example.com/', 0, 8))
    ).toEqual({
      success: false,
      gone: true,
    });
    expect(await answer({ id: 'made-up', action: 'save' })).toEqual({ success: false, gone: true });
    expect(await answer({ id: prompt.id, action: 'explode' })).toEqual({
      success: false,
      error: 'Unknown action',
    });
    expect(state.saved).toEqual([]);
    // Still there to be answered properly.
    expect((await pending()).prompt.id).toBe(prompt.id);
  });

  it('hands a pending prompt to a top frame only', async () => {
    await submit({ username: 'ann', password: 'pw', kind: 'login' });
    expect(await pending(frame('https://example.com/widget', 2))).toEqual({
      success: false,
      error: 'Not allowed',
    });
  });

  it('lets only extension pages read or change the never list and the preferences', async () => {
    for (const type of [
      'AUTOFILL_GET_NEVER',
      'AUTOFILL_ADD_NEVER',
      'AUTOFILL_REMOVE_NEVER',
      'AUTOFILL_SET_PREFS',
    ]) {
      expect(
        await route(type, { kind: 'logins', site: 'example.com', askToSave: false }, frame(SITE))
      ).toEqual({
        success: false,
        error: 'Not allowed',
      });
    }
    expect(state.local).toEqual({});
  });

  it('counts the options page as an extension page even though it is a tab', async () => {
    expect((await route('AUTOFILL_SET_PREFS', { askToSave: false }, optionsTab)).askToSave).toBe(
      false
    );
    expect(
      (await route('AUTOFILL_ADD_NEVER', { kind: 'logins', site: 'example.com' }, optionsTab))
        .logins
    ).toEqual(['example.com']);
    expect((await route('AUTOFILL_GET_NEVER', undefined, optionsTab)).logins).toEqual([
      'example.com',
    ]);
  });

  it('is not fooled by a web page with the extension address somewhere in its URL', async () => {
    const lookalikes = [
      frame('https://evil.example/?next=chrome-extension://ext-id/options/index.html'),
      frame('https://chrome-extension.ext-id.evil.example/options/index.html'),
      { id: 'other-ext', url: 'chrome-extension://ext-id/options/index.html' },
      { id: 'ext-id' },
    ];
    for (const sender of lookalikes) {
      expect(await route('AUTOFILL_SET_PREFS', { askToSave: false }, sender)).toEqual({
        success: false,
        error: 'Not allowed',
      });
    }
    expect(state.local).toEqual({});
  });
});

describe('saying no', () => {
  it('dismiss drops the prompt and saves nothing', async () => {
    await submit({ username: 'ann', password: 'pw', kind: 'login' });
    const { prompt } = await pending();
    expect(await answer({ id: prompt.id, action: 'dismiss' })).toEqual({ success: true });
    expect((await pending()).prompt).toBeNull();
    expect(state.saved).toEqual([]);
  });

  it('never stops the asking on that site, and can be undone', async () => {
    await submit(
      { username: 'ann', password: 'pw', kind: 'login' },
      frame('https://www.example.com/login')
    );
    const { prompt } = await pending();
    await answer({ id: prompt.id, action: 'never' });

    expect(await route('AUTOFILL_GET_NEVER', undefined, popup)).toEqual({
      success: true,
      logins: ['example.com'],
      cards: [],
    });
    expect((await submit({ username: 'ann', password: 'pw2', kind: 'login' })).prompted).toBe(
      false
    );
    // Another site is unaffected.
    expect(
      (
        await submit(
          { username: 'ann', password: 'pw', kind: 'login' },
          frame('https://other.example/login')
        )
      ).prompted
    ).toBe(true);

    await route('AUTOFILL_REMOVE_NEVER', { kind: 'logins', host: 'example.com' }, popup);
    expect((await submit({ username: 'ann', password: 'pw2', kind: 'login' })).prompted).toBe(true);
  });

  it('can be added by hand, from a host or a URL, and rejects nonsense', async () => {
    expect(
      (
        await route(
          'AUTOFILL_ADD_NEVER',
          { kind: 'logins', site: 'https://www.Bank.example/login' },
          popup
        )
      ).logins
    ).toEqual(['bank.example']);
    expect(
      (await route('AUTOFILL_ADD_NEVER', { kind: 'cards', site: 'shop.example' }, popup)).cards
    ).toEqual(['shop.example']);
    expect((await route('AUTOFILL_ADD_NEVER', { kind: 'logins', site: '' }, popup)).success).toBe(
      false
    );
  });

  it('does nothing when asking is switched off', async () => {
    await route('AUTOFILL_SET_PREFS', { askToSave: false }, popup);
    expect((await submit({ username: 'ann', password: 'pw', kind: 'login' })).prompted).toBe(false);
    expect(vault.getUnlockedItems).not.toHaveBeenCalled();
  });

  it('changing one preference leaves the others alone', async () => {
    await route('AUTOFILL_SET_PREFS', { askToSaveCards: false }, popup);
    await route('AUTOFILL_SET_PREFS', { menuOnFocus: false }, popup);
    expect(await route('AUTOFILL_GET_PREFS', undefined, popup)).toEqual({
      success: true,
      inlineMenu: true,
      menuOnFocus: false,
      askToSave: true,
      askToSaveCards: false,
      passkeys: true,
      badge: true,
      fillOnLoad: false,
    });
  });
});

describe('a locked vault', () => {
  beforeEach(() => {
    state.locked = true;
  });

  it('still asks, and saves once it is unlocked', async () => {
    await submit({ username: 'ann', password: 'pw', kind: 'login' });
    const { prompt } = await pending();
    expect(prompt).toMatchObject({ mode: 'save', locked: true });

    const refused = await answer({ id: prompt.id, action: 'save' });
    expect(refused).toMatchObject({ success: false, locked: true });
    expect(mockBrowser.action.openPopup).toHaveBeenCalled();
    expect((await pending()).prompt.id).toBe(prompt.id);

    state.locked = false;
    expect((await answer({ id: prompt.id, action: 'save' })).message).toBe(
      'Login saved to MarkSyncr'
    );
    expect(state.saved).toHaveLength(1);
  });

  it('works out on unlock that it was a changed password', async () => {
    state.items = [login('a', 'https://example.com', 'ann', 'old')];
    await submit({ username: 'ann', password: 'new', kind: 'login' });
    const { prompt } = await pending();
    state.locked = false;
    expect((await answer({ id: prompt.id, action: 'save' })).message).toBe(
      'Login updated in MarkSyncr'
    );
    expect(state.saved[0]).toMatchObject({ id: 'a', login: { password: 'new' } });
  });

  it('works out on unlock that it was already saved', async () => {
    state.items = [login('a', 'https://example.com', 'ann', 'pw')];
    await submit({ username: 'ann', password: 'pw', kind: 'login' });
    const { prompt } = await pending();
    state.locked = false;
    expect(await answer({ id: prompt.id, action: 'save' })).toEqual({
      success: true,
      message: 'Already in your vault',
    });
    expect(state.saved).toEqual([]);
  });

  it('does not ask an account that has no vault to save into', async () => {
    state.exists = false;
    expect((await submit({ username: 'ann', password: 'pw', kind: 'login' })).prompted).toBe(false);
  });
});

describe('housekeeping', () => {
  it('drops a prompt nobody answered', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    await submit({ username: 'ann', password: 'pw', kind: 'login' });
    const { prompt } = await pending();
    vi.setSystemTime(new Date('2026-01-01T00:05:01Z'));
    expect((await pending()).prompt).toBeNull();
    expect(await answer({ id: prompt.id, action: 'save' })).toEqual({ success: false, gone: true });
  });

  it('forgets a closed tab', async () => {
    save.initAutofillSave();
    await submit({ username: 'ann', password: 'pw', kind: 'login' });
    state.onRemoved(7);
    await save.forgetTab(7);
    expect((await pending()).prompt).toBeNull();
    expect(state.session).toEqual({});
  });

  it('withdraws the question when the same form is resubmitted with the saved password', async () => {
    state.items = [login('a', 'https://example.com', 'ann', 'right')];
    await submit({ username: 'ann', password: 'typo', kind: 'login' });
    const asked = (await pending()).prompt;
    expect(asked.mode).toBe('update');
    await submit({ username: 'ann', password: 'right', kind: 'login' });
    expect((await pending()).prompt).toBeNull();
    // And takes it off the page, which did not navigate.
    const cleared = state.sent.filter((s) => s.message.type === 'AUTOFILL_PROMPT_CLEAR');
    expect(cleared.map((s) => [s.message.id, s.opts])).toEqual([[asked.id, { frameId: 0 }]]);
  });

  it('retries once when another device changed the item first', async () => {
    state.items = [login('a', 'https://example.com', 'ann', 'old')];
    await submit({ username: 'ann', password: 'new', kind: 'login' });
    const { prompt } = await pending();
    state.saveResults = [{ success: false, conflict: true, error: 'changed elsewhere' }];
    const done = await answer({ id: prompt.id, action: 'save', targetId: 'a' });
    expect(done.success).toBe(true);
    expect(vault.invalidateItemCache).toHaveBeenCalled();
    expect(state.saved).toHaveLength(1);
  });

  it('keeps the prompt when the save fails', async () => {
    await submit({ username: 'ann', password: 'pw', kind: 'login' });
    const { prompt } = await pending();
    state.saveResults = [{ success: false, error: 'Could not save the item' }];
    expect(await answer({ id: prompt.id, action: 'save' })).toEqual({
      success: false,
      error: 'Could not save the item',
    });
    expect((await pending()).prompt.id).toBe(prompt.id);
  });

  it('ignores oversized or empty reports', async () => {
    expect((await submit({ username: 'a'.repeat(257), password: 'pw' })).prompted).toBe(false);
    expect((await submit({ username: 'ann', password: 'p'.repeat(1025) })).prompted).toBe(false);
    expect((await submit({ username: '', password: '' })).prompted).toBe(false);
    expect((await submit({ username: 42, password: { a: 1 } })).prompted).toBe(false);
    expect((await submit(undefined)).prompted).toBe(false);
  });
});

describe('a card used at a checkout', () => {
  const TOP = 'https://shop.example.com/checkout';
  const card = (parts, sender = frame(TOP), submitted = false) =>
    route('AUTOFILL_CAPTURE_CARD', { parts, submitted }, sender);
  const paid = async (parts, sender = frame(TOP)) => {
    await card(parts, sender, true);
    await settle();
  };
  const submitted = async (sender = frame(TOP)) => {
    await route('AUTOFILL_SUBMITTED', undefined, sender);
    await settle();
  };
  const whole = {
    ccNumber: '4242 4242 4242 4242',
    ccExp: '04 / 30',
    ccCsc: '123',
    ccName: 'Ada Lovelace',
  };
  const visa = (extra = {}) => ({
    id: 'visa',
    type: 'card',
    name: 'Visa',
    revision: 2,
    card: {
      brand: 'Visa',
      number: '4242424242424242',
      expMonth: '4',
      expYear: '2030',
      code: '123',
      cardholderName: 'Ada Lovelace',
      ...extra,
    },
  });

  it('is offered once the form is submitted, and saved when accepted', async () => {
    await card(whole);
    await settle();
    expect((await pending(frame(TOP))).prompt).toBeNull();

    await submitted();
    const { prompt } = await pending(frame('https://shop.example.com/thanks'));
    expect(prompt).toMatchObject({
      kind: 'card',
      mode: 'save',
      title: 'Save this card to MarkSyncr?',
      detail: 'Visa •••• 4242 · expires 04/2030',
      neverLabel: 'Never on this site',
    });
    expect(JSON.stringify(prompt)).not.toContain('42424242');

    await answer({ id: prompt.id, action: 'save' }, frame('https://shop.example.com/thanks'));
    expect(state.saved[0]).toMatchObject({
      type: 'card',
      name: 'Visa ending in 4242',
      card: {
        number: '4242424242424242',
        expMonth: '04',
        expYear: '2030',
        code: '123',
        cardholderName: 'Ada Lovelace',
        brand: 'Visa',
      },
    });
  });

  it('is offered when the report itself is the submit', async () => {
    await paid(whole);
    expect((await pending(frame(TOP))).prompt.kind).toBe('card');
  });

  it('is put together from the frames of a split checkout, with no part lost', async () => {
    // Three processor iframes report at the same instant.
    await Promise.all([
      card({ ccNumber: '4242424242424242' }, frame('https://js.stripe.com/v3/number.html', 4)),
      card({ ccExp: '04/30' }, frame('https://js.stripe.com/v3/expiry.html', 5)),
      card({ ccCsc: '123' }, frame('https://js.stripe.com/v3/cvc.html', 6)),
    ]);
    // The page's own Pay button is in the top frame, which was told to watch.
    expect(state.sent.filter((s) => s.message.type === 'AUTOFILL_WATCH_SUBMIT')).toHaveLength(1);
    expect((await pending(frame(TOP))).watchSubmit).toBe(true);

    await submitted();
    const { prompt } = await pending(frame(TOP));
    expect(prompt.detail).toBe('Visa •••• 4242 · expires 04/2030');
    await answer({ id: prompt.id, action: 'save' }, frame(TOP));
    expect(state.saved[0].card).toMatchObject({
      number: '4242424242424242',
      expMonth: '04',
      expYear: '2030',
      code: '123',
    });
  });

  it('waits for the field that is only reported as the Pay button is pressed', async () => {
    // The CVC was typed last. Its frame reports it on losing focus, which is
    // the same click that submits, so the submit can get here first.
    save.timing.cardSettleMs = 30;
    await card({ ccNumber: '4242424242424242' }, frame('https://js.stripe.com/v3/number.html', 4));
    await card({ ccExp: '04/30' }, frame('https://js.stripe.com/v3/expiry.html', 5));
    await route('AUTOFILL_SUBMITTED', undefined, frame(TOP));
    await card({ ccCsc: '123' }, frame('https://js.stripe.com/v3/cvc.html', 6));
    await new Promise((resolve) => setTimeout(resolve, 60));

    const { prompt } = await pending(frame(TOP));
    await answer({ id: prompt.id, action: 'save' }, frame(TOP));
    expect(state.saved[0].card.code).toBe('123');
  });

  it('is taken from a same-site frame, but never from an unrelated one', async () => {
    await paid(whole, frame('https://ads.example.net/frame', 3));
    expect((await pending(frame(TOP))).prompt).toBeNull();

    await paid(whole, frame('https://pay.example.com/frame', 3));
    expect((await pending(frame(TOP))).prompt.kind).toBe('card');
  });

  it('is never captured on a plain-http page, or under one', async () => {
    await paid(whole, frame('http://shop.example.com/checkout'));
    expect(state.session).toEqual({});

    state.topUrl = 'http://shop.example.com/checkout';
    await paid(whole, frame('https://js.stripe.com/v3/card.html', 4));
    expect(state.session).toEqual({});
  });

  it('is not offered when the number fails its check digit or has no expiry', async () => {
    await paid({ ...whole, ccNumber: '4242 4242 4242 4241' });
    await paid({ ccNumber: '4242424242424242' }, frame(TOP, 0, 8));
    expect((await pending(frame(TOP))).prompt).toBeNull();
    expect((await pending(frame(TOP, 0, 8))).prompt).toBeNull();
  });

  it('is not asked about when the vault already has it', async () => {
    state.items = [visa()];
    await paid(whole);
    expect((await pending(frame(TOP))).prompt).toBeNull();
    expect(state.session).toEqual({});
  });

  it('is offered as an update when it was renewed', async () => {
    state.items = [visa({ expMonth: '4', expYear: '2027', cardholderName: '' })];
    await paid(whole);
    const { prompt } = await pending(frame(TOP));
    expect(prompt).toMatchObject({ mode: 'update', title: 'Update this saved card in MarkSyncr?' });
    expect((await answer({ id: prompt.id, action: 'save' }, frame(TOP))).message).toBe(
      'Card updated in MarkSyncr'
    );
    expect(state.saved[0]).toMatchObject({
      id: 'visa',
      revision: 2,
      card: {
        number: '4242424242424242',
        expMonth: '04',
        expYear: '2030',
        cardholderName: 'Ada Lovelace',
      },
    });
  });

  it('counts a page change right after a complete card as the submit', async () => {
    await card(whole);
    const { prompt } = await pending(frame('https://shop.example.com/order/123'));
    expect(prompt.kind).toBe('card');
  });

  it('does not count a reload of the same page, or a much later page', async () => {
    await card(whole);
    expect((await pending(frame(`${TOP}#step2`))).prompt).toBeNull();

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 3 * 60 * 1000);
    expect((await pending(frame('https://shop.example.com/elsewhere'))).prompt).toBeNull();
  });

  it('still asks when the worker was stopped between the submit and the asking', async () => {
    save.timing.cardSettleMs = 60_000;
    await card(whole, frame(TOP), true);
    // The timer is still pending; a restarted worker would never run it.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 63_000);
    expect((await pending(frame('https://shop.example.com/thanks'))).prompt.kind).toBe('card');
  });

  it('has its own never list and its own switch', async () => {
    await paid(whole);
    const { prompt } = await pending(frame(TOP));
    await answer({ id: prompt.id, action: 'never' }, frame(TOP));
    expect((await route('AUTOFILL_GET_NEVER', undefined, popup)).cards).toEqual([
      'shop.example.com',
    ]);
    await paid(whole);
    expect((await pending(frame(TOP))).prompt).toBeNull();
    // Logins on that site are still asked about.
    expect(
      (await submit({ username: 'ann', password: 'pw' }, frame('https://shop.example.com/login')))
        .prompted
    ).toBe(true);

    state.local = {};
    state.session = {};
    await route('AUTOFILL_SET_PREFS', { askToSaveCards: false }, popup);
    await paid(whole);
    expect((await pending(frame(TOP))).prompt).toBeNull();
  });

  it('asks while locked and saves on unlock', async () => {
    state.locked = true;
    await paid(whole);
    const { prompt } = await pending(frame(TOP));
    expect(prompt.locked).toBe(true);
    expect((await answer({ id: prompt.id, action: 'save' }, frame(TOP))).locked).toBe(true);
    state.locked = false;
    expect((await answer({ id: prompt.id, action: 'save' }, frame(TOP))).message).toBe(
      'Card saved to MarkSyncr'
    );
  });
});

/* Each of these is a case a review of this module turned up. */

const withRule = (id, uri, match, username, password, extra = {}) => ({
  ...login(id, uri, username, password, extra),
  login: { username, password, totp: '', uris: [{ uri, match }] },
});

describe('a login whose rule keeps it off this page', () => {
  it('is not offered again as new when it is set never to fill', async () => {
    state.items = [withRule('a', 'https://example.com', 'never', 'ann', 'pw')];
    expect((await submit({ username: 'ann', password: 'pw', kind: 'login' })).prompted).toBe(false);
  });

  it('is not offered again as new when it is pinned to another address', async () => {
    state.items = [withRule('a', 'https://example.com/login', 'exact', 'ann', 'pw')];
    const res = await submit(
      { username: 'ann', password: 'pw', kind: 'login' },
      frame('https://example.com/login?next=/home')
    );
    expect(res.prompted).toBe(false);
  });

  it('is updated in place, rule untouched, when its password changes', async () => {
    state.items = [withRule('a', 'https://example.com/login', 'exact', 'ann', 'old')];
    await submit(
      { username: 'ann', password: 'new', kind: 'login' },
      frame('https://example.com/login?next=/home')
    );
    const { prompt } = await pending();
    expect(prompt.mode).toBe('update');
    await answer({ id: prompt.id, action: 'save', targetId: 'a' });
    expect(state.saved).toHaveLength(1);
    expect(state.saved[0]).toMatchObject({
      id: 'a',
      login: { password: 'new', uris: [{ uri: 'https://example.com/login', match: 'exact' }] },
    });
  });

  it('gives way to a login that does fill here', () => {
    const fills = login('fills', 'https://example.com', 'ann', 'p1');
    const never = withRule('never', 'https://example.com', 'never', 'ann', 'p2');
    expect(
      save.evaluateLogin([never, fills], 'https://example.com/login', {
        username: 'ann',
        password: 'new',
      })
    ).toEqual({ action: 'update', targetIds: ['fills'], allowNew: false });
  });
});

describe('a question asked while the vault was locked', () => {
  it('asks which login when unlocking reveals more than one it could be', async () => {
    // Two saved logins share the username. Asked while locked, the bar could
    // only say "Save this login?"; pressing Save must not pick one of them.
    state.locked = true;
    state.items = [
      login('work', 'https://example.com', 'ann', 'old-work', { name: 'Work' }),
      login('home', 'https://example.com', 'ann', 'old-home', { name: 'Home' }),
    ];
    await submit({ username: 'ann', password: 'new', kind: 'login' });
    const { prompt } = await pending();
    expect(prompt).toMatchObject({ mode: 'save', locked: true, choices: [] });

    state.locked = false;
    const res = await answer({ id: prompt.id, action: 'save' });
    expect(res).toMatchObject({ success: false, choose: true });
    expect(res.prompt).toMatchObject({
      id: prompt.id,
      mode: 'update',
      locked: false,
      primary: 'Update',
    });
    expect(res.prompt.choices).toEqual([
      { id: 'work', label: 'Work (ann)' },
      { id: 'home', label: 'Home (ann)' },
    ]);
    expect(state.saved).toEqual([]);
    // The page that loads next gets the corrected question too.
    expect((await pending()).prompt.choices).toHaveLength(2);

    await answer({ id: prompt.id, action: 'save', targetId: 'home' });
    expect(state.saved).toHaveLength(1);
    expect(state.saved[0]).toMatchObject({ id: 'home', login: { password: 'new' } });
  });
});

describe('pending questions and what they hold', () => {
  it('keeps a question about another account when a saved one signs in', async () => {
    state.items = [login('a', 'https://example.com', 'ann', 'right')];
    await submit({ username: 'second-account', password: 'pw', kind: 'signup' });
    const asked = (await pending()).prompt;
    await submit({ username: 'ann', password: 'right', kind: 'login' });
    expect((await pending()).prompt?.id).toBe(asked.id);
  });

  it('does not attach a remembered address to a change-password form', async () => {
    // A one-field email form (an invite, a newsletter) is not step one of
    // changing a password.
    state.items = [login('a', 'https://example.com', 'ann', 'old')];
    await submit({ username: 'friend@other.test', password: '', kind: 'identifier' });
    await submit({ username: '', password: 'new', kind: 'change' });
    const { prompt } = await pending();
    expect(prompt.detail).not.toContain('friend@other.test');
    expect(prompt.mode).toBe('update');
  });

  it('forgets everything when asked to, as locking by hand does', async () => {
    await submit({ username: 'ann', password: 'pw', kind: 'login' });
    await submit(
      { username: 'bob', password: 'pw', kind: 'login' },
      frame('https://other.example/login', 0, 8)
    );
    await save.forgetAllPending();
    expect(state.session).toEqual({});
    expect((await pending()).prompt).toBeNull();
  });

  it('drops an expired prompt from storage when the purge runs, not only at the next write', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    await submit({ username: 'ann', password: 'still-here-secret', kind: 'login' });
    expect(JSON.stringify(state.session)).toContain('still-here-secret');
    vi.setSystemTime(new Date('2026-01-01T00:06:00Z'));
    await save.purgeExpired();
    expect(state.session).toEqual({});
    expect(save.isAutofillPurgeAlarm('marksyncr-autofill-purge')).toBe(true);
    expect(save.isAutofillPurgeAlarm('something-else')).toBe(false);
  });
});

describe('a card, across pages and partial submits', () => {
  const TOP = 'https://shop.example.com/checkout';
  const card = (parts, sender = frame(TOP), submitted = false) =>
    route('AUTOFILL_CAPTURE_CARD', { parts, submitted }, sender);
  const submitted = async (sender = frame(TOP)) => {
    await route('AUTOFILL_SUBMITTED', undefined, sender);
    await settle();
  };
  const whole = {
    ccNumber: '4242 4242 4242 4242',
    ccExp: '04 / 30',
    ccCsc: '123',
    ccName: 'Ada Lovelace',
  };

  it('does not mix a card left half-used on one page into the next page or site', async () => {
    // Typed on one shop, never paid with.
    await card({
      ccNumber: '4242 4242 4242 4242',
      ccExpMonth: '04',
      ccExpYear: '2030',
      ccCsc: '123',
    });
    // Same tab, another site: a different card, with a combined expiry.
    state.topUrl = 'https://other.example/pay';
    const there = frame('https://other.example/pay');
    expect((await pending(there)).watchSubmit).toBe(false);
    await card({ ccNumber: '5555 5555 5555 4444', ccExp: '09/28' }, there, true);
    await settle();
    const { prompt } = await pending(there);
    expect(prompt.detail).toBe('Mastercard •••• 4444 · expires 09/2028');
    await answer({ id: prompt.id, action: 'save' }, there);
    expect(state.saved[0].card).toMatchObject({
      number: '5555555555554444',
      expMonth: '09',
      expYear: '2028',
      code: '',
    });
  });

  it('does not ask about a stale card when something is submitted on a later page', async () => {
    await card(whole);
    const later = frame('https://shop.example.com/account');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 3 * 60 * 1000);
    expect(await pending(later)).toMatchObject({ prompt: null, watchSubmit: false });
    await submitted(later);
    expect((await pending(later)).prompt).toBeNull();
    expect(state.session).toEqual({});
  });

  it('does not treat a "Continue" pressed before the card was whole as the payment', async () => {
    await card({ ccNumber: '4242 4242 4242 4242' });
    await submitted();
    // The rest is typed a while later, and nothing has been paid.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 5000);
    await card({ ccExp: '04/30' });
    vi.useRealTimers();
    await settle();
    expect((await pending(frame(TOP))).prompt).toBeNull();
    // Paying is still noticed.
    await submitted();
    expect((await pending(frame(TOP))).prompt.kind).toBe('card');
  });

  it('counts a part that arrives just after the submit as typed before it', async () => {
    await card(
      { ccNumber: '4242 4242 4242 4242' },
      frame('https://js.stripe.com/v3/number.html', 4)
    );
    await submitted();
    await card({ ccExp: '04/30' }, frame('https://js.stripe.com/v3/expiry.html', 5));
    await settle();
    expect((await pending(frame(TOP))).prompt.detail).toBe('Visa •••• 4242 · expires 04/2030');
  });

  it('ignores a submit reported by a frame a card would not be read from', async () => {
    await card(whole);
    expect(
      await route('AUTOFILL_SUBMITTED', undefined, frame('https://ads.example.net/frame', 3))
    ).toEqual({ success: true, prompted: false });
    await settle();
    expect((await pending(frame(TOP))).prompt).toBeNull();
  });

  it('asks about the login and the card when a checkout submits both', async () => {
    await submit({ username: 'ann', password: 'new-account', kind: 'signup' }, frame(TOP));
    await card(whole, frame(TOP), true);
    await settle();
    const first = (await pending(frame(TOP))).prompt;
    expect(first.kind).toBe('login');

    const done = await answer({ id: first.id, action: 'save' }, frame(TOP));
    expect(done.success).toBe(true);
    // The card was waiting behind it, and is handed over with the answer.
    expect(done.next).toMatchObject({ kind: 'card', detail: 'Visa •••• 4242 · expires 04/2030' });
    expect(JSON.stringify(done)).not.toContain('42424242');
    await answer({ id: done.next.id, action: 'save' }, frame(TOP));
    expect(state.saved.map((item) => item.type)).toEqual(['login', 'card']);
    expect((await pending(frame(TOP))).prompt).toBeNull();
  });
});

describe('a vault that is open but has not loaded', () => {
  const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const slow = (ms, result) =>
    vault.getUnlockedItems.mockImplementation(async () => {
      await later(ms);
      return result();
    });
  const loaded = () => ({ success: true, items: state.items });
  let before;
  let wait;

  beforeEach(() => {
    before = vault.getUnlockedItems.getMockImplementation();
    wait = save.timing.askWithoutVaultMs;
    save.timing.askWithoutVaultMs = 10;
  });
  afterEach(() => {
    vault.getUnlockedItems.mockImplementation(before);
    save.timing.askWithoutVaultMs = wait;
  });

  it('still asks to save, and saves', async () => {
    slow(60, loaded);
    const res = await submit({ username: 'new@example.com', password: 'pw-1', kind: 'signup' });
    expect(res.prompted).toBe(true);
    const { prompt } = await pending();
    expect(prompt).toMatchObject({ mode: 'save', locked: false });
    expect((await answer({ id: prompt.id, action: 'save' })).success).toBe(true);
    expect(state.saved.at(-1).login).toMatchObject({
      username: 'new@example.com',
      password: 'pw-1',
    });
  });

  it('asks when the vault could not be loaded at all', async () => {
    slow(0, () => ({ success: false, error: 'offline' }));
    const res = await submit({ username: 'new@example.com', password: 'pw-1', kind: 'signup' });
    expect(res.prompted).toBe(true);
    const { prompt } = await pending();
    // Pressing Save says why it did not work, and the question stays.
    expect(await answer({ id: prompt.id, action: 'save' })).toMatchObject({ error: 'offline' });
    expect((await pending()).prompt.id).toBe(prompt.id);
  });

  it('takes the question back when the login turns out to be saved already', async () => {
    state.items = [login('a', 'https://example.com', 'ann', 'pw')];
    slow(60, loaded);
    await submit({ username: 'ann', password: 'pw', kind: 'login' });
    expect((await pending()).prompt).toBeTruthy();
    await later(120);
    expect((await pending()).prompt).toBeNull();
  });

  it('turns the question into an update when the password changed', async () => {
    state.items = [login('a', 'https://example.com', 'ann', 'old')];
    slow(60, loaded);
    await submit({ username: 'ann', password: 'new', kind: 'login' });
    await later(120);
    expect((await pending()).prompt).toMatchObject({ mode: 'update' });
  });
});
