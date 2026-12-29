/**
 * The background decides what a frame may receive. These pin the sender
 * checks: values only for the frame's own site, never from a tab-less sender,
 * cards only on secure pages and only into trusted frames.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockBrowser, state } = vi.hoisted(() => {
  const state = { items: [], locked: false, exists: true, offerShown: true, topUrl: 'https://shop.example.com/checkout', sent: [] };
  const mockBrowser = {
    runtime: { id: 'ext-id', getURL: (path = '') => `chrome-extension://ext-id/${path}` },
    storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) } },
    tabs: {
      query: vi.fn(async () => [{ id: 7 }]),
      sendMessage: vi.fn(async (tabId, message, opts) => {
        state.sent.push({ tabId, message, opts });
        if (message.type === 'AUTOFILL_TOP_URL') return { url: state.topUrl };
        if (message.type === 'AUTOFILL_OFFER') return { shown: state.offerShown };
        return { success: true, filled: 2 };
      }),
    },
    action: { openPopup: vi.fn(async () => {}) },
    commands: { onCommand: { addListener: vi.fn() } },
  };
  return { mockBrowser, state };
});

vi.mock('webextension-polyfill', () => ({ default: mockBrowser }));
vi.mock('../src/background/vault-session.js', () => ({
  vaultExists: vi.fn(async () => state.exists),
  getUnlockedItems: vi.fn(async () =>
    state.locked ? { success: false, locked: true, error: 'Vault is locked' } : { success: true, items: state.items }
  ),
}));

const { handleAutofillMessage } = await import('../src/background/autofill.js');

const gh = {
  id: 'gh', type: 'login', name: 'GitHub',
  login: { username: 'ada', password: 'pw-gh', uris: [{ uri: 'https://github.com' }] },
};
const visa = {
  id: 'visa', type: 'card', name: 'Visa',
  card: { brand: 'Visa', number: '4242424242424242', expMonth: '07', expYear: '2027', code: '123', cardholderName: 'Ada' },
};
const frame = (url, frameId = 0) => ({ id: 'ext-id', url, frameId, tab: { id: 7 } });
const ask = (type, payload, sender) => handleAutofillMessage({ type, payload }, sender);

beforeEach(() => {
  state.items = [gh, visa];
  state.locked = false;
  state.exists = true;
  state.offerShown = true;
  state.topUrl = 'https://shop.example.com/checkout';
  state.sent = [];
});

describe('AUTOFILL_QUERY', () => {
  it('returns metadata only, never secrets', async () => {
    const res = await ask('AUTOFILL_QUERY', { kind: 'login' }, frame('https://github.com/login'));
    expect(res.items).toEqual([{ id: 'gh', type: 'login', name: 'GitHub', subtitle: 'ada' }]);
    expect(JSON.stringify(res)).not.toContain('pw-gh');

    const cards = await ask('AUTOFILL_QUERY', { kind: 'card' }, frame('https://shop.example.com'));
    expect(cards.items).toEqual([{ id: 'visa', type: 'card', name: 'Visa', subtitle: 'Visa •••• 4242' }]);
    expect(JSON.stringify(cards)).not.toContain('4242424242424242');
  });

  it('matches by the frame URL the browser reports', async () => {
    const res = await ask('AUTOFILL_QUERY', { kind: 'login' }, frame('https://github.com.evil.net/'));
    expect(res.items).toEqual([]);
  });

  it('reports a locked vault', async () => {
    state.locked = true;
    expect(await ask('AUTOFILL_QUERY', { kind: 'login' }, frame('https://github.com'))).toMatchObject({
      success: false, locked: true,
    });
  });

  it('refuses a sender without a tab (not a content script)', async () => {
    const res = await ask('AUTOFILL_QUERY', { kind: 'login' }, { id: 'ext-id', url: 'https://github.com' });
    expect(res.success).toBe(false);
  });
});

describe('AUTOFILL_FILL', () => {
  it('hands a login to its own site', async () => {
    const res = await ask('AUTOFILL_FILL', { kind: 'login', itemId: 'gh' }, frame('https://github.com/login'));
    expect(res).toEqual({ success: true, kind: 'login', login: { username: 'ada', password: 'pw-gh' } });
  });

  it('refuses a login on another site, even when the id is known', async () => {
    const res = await ask('AUTOFILL_FILL', { kind: 'login', itemId: 'gh' }, frame('https://evil.example/'));
    expect(res.success).toBe(false);
    expect(res.mismatch).toBe(true);
    expect(res.error).toContain('github.com');
    expect(JSON.stringify(res)).not.toContain('pw-gh');
  });

  it('refuses a login on plain http', async () => {
    const res = await ask('AUTOFILL_FILL', { kind: 'login', itemId: 'gh' }, frame('http://github.com/login'));
    expect(res.success).toBe(false);
  });

  it('refuses a kind that does not match the item', async () => {
    const res = await ask('AUTOFILL_FILL', { kind: 'card', itemId: 'gh' }, frame('https://github.com'));
    expect(res.success).toBe(false);
  });

  it('fills a card in the top frame of a secure page, never on http', async () => {
    const ok = await ask('AUTOFILL_FILL', { kind: 'card', itemId: 'visa' }, frame('https://shop.example.com'));
    expect(ok.card.number).toBe('4242424242424242');
    const http = await ask('AUTOFILL_FILL', { kind: 'card', itemId: 'visa' }, frame('http://shop.example.com'));
    expect(http.success).toBe(false);
  });

  it('fills a card into payment and same-site frames but not a third-party frame', async () => {
    const stripe = await ask('AUTOFILL_FILL', { kind: 'card', itemId: 'visa' }, frame('https://js.stripe.com/v3/x.html', 3));
    expect(stripe.success).toBe(true);
    const same = await ask('AUTOFILL_FILL', { kind: 'card', itemId: 'visa' }, frame('https://pay.example.com/f', 4));
    expect(same.success).toBe(true);
    const ad = await ask('AUTOFILL_FILL', { kind: 'card', itemId: 'visa' }, frame('https://ads.tracker.net/f', 5));
    expect(ad.success).toBe(false);
    expect(JSON.stringify(ad)).not.toContain('4242424242424242');
  });

  it('allows a third-party frame the user picked the card in directly', async () => {
    const res = await ask('AUTOFILL_FILL', { kind: 'card', itemId: 'visa', direct: true }, frame('https://pay.vendor.io/f', 5));
    expect(res.success).toBe(true);
  });
});

describe('starting a fill', () => {
  it('fills the active tab from the popup only', async () => {
    const res = await ask('AUTOFILL_ACTIVE_TAB', { itemId: 'gh', kind: 'login' }, { id: 'ext-id' });
    expect(res.success).toBe(true);
    expect(state.sent[0]).toMatchObject({ tabId: 7, message: { type: 'AUTOFILL_TRIGGER', itemId: 'gh', kind: 'login' } });

    const fromTab = await ask('AUTOFILL_ACTIVE_TAB', { itemId: 'gh', kind: 'login' }, frame('https://evil.example'));
    expect(fromTab.success).toBe(false);
  });

  it('reports pages where no content script answers', async () => {
    mockBrowser.tabs.sendMessage.mockRejectedValueOnce(new Error('no receiver'));
    const res = await ask('AUTOFILL_ACTIVE_TAB', { itemId: 'gh', kind: 'login' }, { id: 'ext-id' });
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/cannot run on this page/);
  });

  it('ignores messages that are not autofill', () => {
    expect(handleAutofillMessage({ type: 'VAULT_LIST' }, {})).toBeUndefined();
  });
});

describe('a browser with no vault', () => {
  it('is not told its vault is locked: there is nothing to unlock', async () => {
    state.locked = true;
    state.exists = false;
    const res = await ask('AUTOFILL_QUERY', { kind: 'login' }, frame('https://github.com/login'));
    expect(res).toEqual({ success: true, kind: 'login', items: [] });
  });

  it('is told so when there is a vault and it is locked', async () => {
    state.locked = true;
    const res = await ask('AUTOFILL_QUERY', { kind: 'login' }, frame('https://github.com/login'));
    expect(res).toMatchObject({ success: false, locked: true });
  });
});

describe('offering a card on behalf of a small payment frame', () => {
  const stripe = () => frame('https://js.stripe.com/v3/number.html', 4);

  it('relays display text to the top frame, and reports whether it was taken up', async () => {
    expect(await ask('AUTOFILL_OFFER_IN_TOP', undefined, stripe())).toEqual({ success: true, shown: true });
    const offer = state.sent.find((s) => s.message.type === 'AUTOFILL_OFFER');
    expect(offer.opts).toEqual({ frameId: 0 });
    expect(offer.message.items).toEqual([{ id: 'visa', type: 'card', name: 'Visa', subtitle: 'Visa •••• 4242' }]);
    expect(JSON.stringify(offer)).not.toContain('4242424242424242');

    // The top frame may decline: a save question is showing, or it was closed.
    state.offerShown = false;
    expect(await ask('AUTOFILL_OFFER_IN_TOP', undefined, stripe())).toEqual({ success: true, shown: false });
  });

  it('is not relayed for the top frame, an unrelated frame, or an account with no vault', async () => {
    expect((await ask('AUTOFILL_OFFER_IN_TOP', undefined, frame('https://shop.example.com/checkout'))).success).toBe(false);
    expect((await ask('AUTOFILL_OFFER_IN_TOP', undefined, frame('https://ads.example.net/x', 3))).success).toBe(false);
    state.locked = true;
    state.exists = false;
    expect(await ask('AUTOFILL_OFFER_IN_TOP', undefined, stripe())).toEqual({ success: true, shown: false });
    expect(state.sent.filter((s) => s.message.type === 'AUTOFILL_OFFER')).toHaveLength(0);
  });
});
