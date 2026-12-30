/**
 * Autofill: the background half.
 *
 * The content script (src/autofill/content.js) finds login and payment fields
 * and draws the in-field menu, but it never decides what it may fill. Every
 * decision is made here, against the URL the *browser* reports for the frame
 * that asked (`sender.url`), never a URL from the message:
 *
 * - AUTOFILL_QUERY returns display metadata only (name, username, card brand
 *   and last four digits). No password or card number leaves the background
 *   until the user picks an item.
 * - AUTOFILL_FILL re-checks the pick against the frame's URL and only then
 *   returns that one item's values to that one frame.
 * - Logins match by site (see ../autofill/match.js); cards fill on any secure
 *   page, since you pay on many sites, but never on plain http.
 *
 * Messages that start a fill from the popup or the keyboard shortcut just tell
 * the tab's frames to try; each frame then asks for the values itself, so the
 * same per-frame check applies however the fill started.
 */

import browser from 'webextension-polyfill';
import { generatePassword } from '@marksyncr/vault';
import { getUnlockedItems, isVerified, vaultExists } from './vault-session.js';
import { passkeyRowsFor } from './passkeys.js';
import { rowOf } from '../lib/vault-list.js';
import {
  loginMatchScore,
  isSecurePage,
  savedHostOf,
  parseUrl,
  sameSite,
  isPaymentFrame,
} from '../autofill/match.js';

export const AUTOFILL_PREFS_KEY = 'autofill-prefs';
export const AUTOFILL_COMMAND = 'autofill';

/**
 * Every autofill preference and its default:
 *
 * - inlineMenu      show the MarkSyncr button in login and payment fields
 * - menuOnFocus     open the suggestions as soon as such a field is focused,
 *                   rather than waiting for a click on the button
 * - askToSave       offer to save a login, or update a saved password, after
 *                   one is submitted
 * - askToSaveCards  offer to save a card after it is used at a checkout
 * - passkeys        offer to keep passkeys, and to sign in with them
 * - badge           show how many logins there are for a site on the toolbar
 * - fillOnLoad      fill a sign-in form as the page opens. Off: a page that
 *                   was broken into would be handed the password unasked.
 */
export const AUTOFILL_PREF_DEFAULTS = Object.freeze({
  inlineMenu: true,
  menuOnFocus: true,
  askToSave: true,
  askToSaveCards: true,
  passkeys: true,
  badge: true,
  fillOnLoad: false,
});

function normalizePrefs(raw) {
  const out = {};
  for (const [key, usual] of Object.entries(AUTOFILL_PREF_DEFAULTS)) {
    out[key] = typeof raw?.[key] === 'boolean' ? raw[key] : usual;
  }
  return out;
}

/** @returns {Promise<Object<string, boolean>>} one entry per {@link AUTOFILL_PREF_DEFAULTS} */
export async function getAutofillPrefs() {
  const stored = await browser.storage.local.get(AUTOFILL_PREFS_KEY);
  return normalizePrefs(stored?.[AUTOFILL_PREFS_KEY]);
}

/**
 * Change some preferences, leaving the rest as they are. A caller that toggles
 * one switch must not reset the others to their defaults.
 * @param {Object} change any subset of {@link AUTOFILL_PREF_DEFAULTS}, as booleans
 */
export async function setAutofillPrefs(change) {
  const next = await getAutofillPrefs();
  for (const key of Object.keys(AUTOFILL_PREF_DEFAULTS)) {
    if (typeof change?.[key] === 'boolean') next[key] = change[key];
  }
  await browser.storage.local.set({ [AUTOFILL_PREFS_KEY]: next });
  return { success: true, ...next };
}

function last4(number) {
  const digits = String(number || '').replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : '';
}

/** What a fill can be of. Anything else a message says is read as a login. */
const KINDS = new Set(['login', 'card', 'identity']);
const kindOf = (payload) => (KINDS.has(payload?.kind) ? payload.kind : 'login');

/** What the menu shows for an item. Never a secret. */
function summarize(item) {
  if (item.type === 'identity') {
    const { firstName, lastName, email, address1 } = item.identity || {};
    const person = [firstName, lastName].filter(Boolean).join(' ');
    return {
      id: item.id,
      type: 'identity',
      name: item.name || person || 'Identity',
      subtitle: [person, email || address1].filter(Boolean).join(' · '),
    };
  }
  if (item.type === 'card') {
    const tail = last4(item.card?.number);
    const brand = item.card?.brand || 'Card';
    return {
      id: item.id,
      type: 'card',
      name: item.name || brand,
      subtitle: [brand, tail && `•••• ${tail}`].filter(Boolean).join(' '),
    };
  }
  return {
    id: item.id,
    type: 'login',
    name: item.name || savedHostOf(item) || 'Login',
    subtitle: item.login?.username || '',
  };
}

/** Items of `kind` that may be filled on `pageUrl`, best first. */
export function candidatesFor(items, kind, pageUrl) {
  if (kind === 'identity') {
    if (!isSecurePage(pageUrl)) return [];
    return items
      .filter((item) => item.type === 'identity')
      .sort((a, b) => Number(Boolean(b.favorite)) - Number(Boolean(a.favorite)) ||
        (a.name || '').localeCompare(b.name || ''));
  }
  if (kind === 'card') {
    if (!isSecurePage(pageUrl)) return [];
    return items
      .filter((item) => item.type === 'card' && item.card?.number)
      .sort((a, b) => Number(Boolean(b.favorite)) - Number(Boolean(a.favorite)) ||
        (a.name || '').localeCompare(b.name || ''));
  }
  if (kind === 'login') {
    return items
      .map((item) => ({ item, score: loginMatchScore(item, pageUrl) }))
      .filter(({ item, score }) => score > 0 && (item.login?.password || item.login?.username))
      .sort((a, b) => b.score - a.score ||
        Number(Boolean(b.item.favorite)) - Number(Boolean(a.item.favorite)) ||
        (a.item.name || '').localeCompare(b.item.name || ''))
      .map(({ item }) => item);
  }
  return [];
}

/** Only our own content scripts, in a real tab, may ask for values. */
export function frameUrl(sender) {
  if (!sender?.tab || typeof sender.url !== 'string') return null;
  if (sender.id && sender.id !== browser.runtime.id) return null;
  return sender.url;
}

/**
 * Matches for the frame that asked.
 * @param {{ kind: 'login'|'card'|'identity'|'new-password' }} payload
 * @param {browser.Runtime.MessageSender} sender
 */
export async function queryForFrame(payload, sender) {
  const url = frameUrl(sender);
  if (!url) return { success: false, error: 'Not allowed' };
  if (payload?.kind === 'new-password') {
    // Useful with the vault locked too: the question that saves it comes later.
    if (!(await vaultExists())) return { success: true, kind: 'new-password', items: [] };
    const password = generatePassword({ length: 20 });
    return {
      success: true,
      kind: 'new-password',
      items: [{ id: 'generate', type: 'generate', name: 'Use a strong password', subtitle: password }],
    };
  }
  const kind = kindOf(payload);

  const res = await getUnlockedItems();
  if (!res.success) {
    // "Locked" is also what a browser with no vault at all looks like: one
    // that only syncs bookmarks, or is signed out. There is nothing to unlock
    // there, so there is nothing to offer, and a sign-in page must not grow a
    // "vault is locked" menu for someone who never made a vault.
    if (res.locked && !(await vaultExists())) return { success: true, kind, items: [] };
    return { success: false, locked: Boolean(res.locked), error: res.error };
  }

  const insecure = kind === 'card' && !isSecurePage(url);
  const matches = candidatesFor(res.items, kind, url).map(summarize);
  if (kind === 'login') matches.unshift(...passkeyRowsFor(sender, res.items));
  return { success: true, kind, items: matches, insecure };
}

/**
 * Whether a message came from one of this extension's own pages (the popup,
 * the options page) rather than from a content script.
 *
 * Not `!sender.tab`: the options page is opened in a tab and has one. What
 * tells them apart is the sender's URL, which the browser sets. A content
 * script's is the web page it runs in; ours start with the extension's own
 * origin, which no web page can have.
 */
export function isExtensionPage(sender) {
  if (!sender || (sender.id && sender.id !== browser.runtime.id)) return false;
  const base = browser.runtime.getURL('');
  return Boolean(base) && typeof sender.url === 'string' && sender.url.startsWith(base);
}

/** The URL of a tab's top frame, as our own content script there reports it. */
export async function topFrameUrl(tabId) {
  try {
    const res = await browser.tabs.sendMessage(tabId, { type: 'AUTOFILL_TOP_URL' }, { frameId: 0 });
    return typeof res?.url === 'string' ? res.url : null;
  } catch {
    return null;
  }
}

/**
 * Whether a card may go to this frame. The top frame always may. A sub-frame
 * may when it is on the same site as the page, belongs to a payment processor,
 * or is where the user just picked the card from the menu (`direct`).
 */
export async function cardFrameAllowed(sender, payload) {
  if (!sender.frameId) return true;
  if (payload?.direct === true) return true;
  if (isPaymentFrame(sender.url)) return true;
  const top = await topFrameUrl(sender.tab.id);
  return Boolean(top) && sameSite(top, sender.url);
}

/**
 * The values of one item, for the frame that asked, if it may have them.
 * @param {{ kind: 'login'|'card'|'identity', itemId: string }} payload
 * @param {browser.Runtime.MessageSender} sender
 */
export async function fillForFrame(payload, sender) {
  const url = frameUrl(sender);
  if (!url) return { success: false, error: 'Not allowed' };
  const kind = kindOf(payload);
  const itemId = payload?.itemId;
  if (!itemId) return { success: false, error: 'No item chosen' };

  const res = await getUnlockedItems();
  if (!res.success) return { success: false, locked: Boolean(res.locked), error: res.error };

  const item = res.items.find((it) => it.id === itemId);
  if (!item || item.type !== kind) return { success: false, error: 'That item is no longer in the vault' };

  const allowed = candidatesFor([item], kind, url).length === 1;
  if (!allowed) {
    if (kind === 'card') {
      return { success: false, error: 'Cards are only filled on secure (https) pages' };
    }
    if (kind === 'identity') {
      return { success: false, error: 'Identities are only filled on secure (https) pages' };
    }
    const saved = savedHostOf(item);
    const here = parseUrl(url)?.host || 'this page';
    return {
      success: false,
      mismatch: true,
      error: saved
        ? `This login is saved for ${saved}, not ${here}`
        : 'This login has no website saved, so it is not filled anywhere',
    };
  }

  if (kind !== 'login' && !(await cardFrameAllowed(sender, payload))) {
    return { success: false, error: `Not filling ${kind === 'card' ? 'a card' : 'an identity'} into a frame from another site` };
  }
  if (!isVerified(item)) {
    return {
      success: false,
      reprompt: true,
      error: 'This item asks for your vault password first. Fill it from the MarkSyncr toolbar button.',
    };
  }

  if (kind === 'identity') return { success: true, kind, identity: { ...item.identity } };

  if (kind === 'card') {
    const { cardholderName, number, expMonth, expYear, code, brand } = item.card || {};
    return { success: true, kind, card: { cardholderName, number, expMonth, expYear, code, brand } };
  }
  const { username, password } = item.login || {};
  return { success: true, kind, login: { username, password } };
}

/**
 * Ask every frame of a tab to fill. Resolves with the first frame that had a
 * matching form, or a "nothing to fill" result.
 */
export async function triggerInTab(tabId, payload) {
  try {
    const res = await browser.tabs.sendMessage(tabId, { type: 'AUTOFILL_TRIGGER', ...payload });
    return res || { success: false, error: 'No login or payment form found on this page' };
  } catch {
    // No content script answered: a browser page, the store, a PDF, or a tab
    // opened before the extension was installed or updated.
    return {
      success: false,
      error: 'Autofill cannot run on this page. If it was open before MarkSyncr updated, reload it.',
    };
  }
}

async function activeTab() {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

/**
 * Fill from the popup: an item the user picked, into the active tab.
 * @param {{ itemId: string, kind: 'login'|'card'|'identity' }} payload
 * @param {browser.Runtime.MessageSender} sender
 */
export async function fillActiveTab(payload, sender) {
  // Only extension pages (the popup) start a fill this way, never a tab.
  if (sender?.tab) return { success: false, error: 'Not allowed' };
  const tab = await activeTab();
  if (!tab?.id) return { success: false, error: 'No active tab' };
  return triggerInTab(tab.id, {
    itemId: payload?.itemId,
    kind: kindOf(payload),
  });
}

/** The keyboard shortcut: fill the login on the current page. */
export async function onAutofillCommand(command) {
  if (command !== AUTOFILL_COMMAND) return;
  const tab = await activeTab();
  if (tab?.id) await triggerInTab(tab.id, { kind: 'login' });
}

/**
 * A card picked in one frame fills every frame: split checkout fields (Stripe
 * and friends put number, expiry and CVC in separate iframes) need it.
 */
export async function fillCardAllFrames(payload, sender) {
  if (!frameUrl(sender)) return { success: false, error: 'Not allowed' };
  return triggerInTab(sender.tab.id, { itemId: payload?.itemId, kind: 'card' });
}

/**
 * A card field was focused in a frame too small to show a menu in.
 *
 * Split checkouts put the card number, expiry and CVC in separate iframes a
 * few pixels tall, where the in-field menu would be clipped to nothing. The
 * frame asks for the offer to be shown in the top frame instead; picking a
 * card there fills every frame through the usual per-frame checks.
 *
 * Only display metadata is relayed, and only for a frame a card could be
 * filled into anyway, so an unrelated frame cannot make the page ask.
 */
export async function offerCardInTop(sender) {
  const url = frameUrl(sender);
  if (!url || !sender.frameId) return { success: false };
  if (!isSecurePage(url) || !(await cardFrameAllowed(sender, {}))) return { success: false };
  const top = await topFrameUrl(sender.tab.id);
  if (!top || !isSecurePage(top)) return { success: false };

  const res = await getUnlockedItems();
  if (!res.success && !res.locked) return { success: false };
  if (!res.success && !(await vaultExists())) return { success: true, shown: false };
  const items = res.success ? candidatesFor(res.items, 'card', url).map(summarize) : [];
  if (res.success && items.length === 0) return { success: true, shown: false };

  try {
    // The top frame says whether it took the offer up. It may not: a save
    // question may be showing, or the person may have closed the offer. The
    // frame that asked then keeps its own in-field button.
    const answer = await browser.tabs.sendMessage(
      sender.tab.id,
      { type: 'AUTOFILL_OFFER', kind: 'card', items, locked: !res.success },
      { frameId: 0 }
    );
    return { success: true, shown: Boolean(answer?.shown) };
  } catch {
    return { success: false };
  }
}

/**
 * Which vault logins belong to the page in the active tab, for the popup's
 * "for this site" list: ids, and a row for each without its secrets.
 */
export async function matchesForActiveTab(sender) {
  if (!isExtensionPage(sender)) return { success: false, error: 'Not allowed' };
  const tab = await activeTab();
  const none = { success: true, host: '', ids: [], rows: [] };
  if (!tab?.id) return none;
  // The popup opening grants activeTab, which exposes the URL; where it does
  // not, the page's own content script is asked.
  const url = (typeof tab.url === 'string' && tab.url) || (await topFrameUrl(tab.id));
  const host = parseUrl(url)?.host || '';
  if (!host) return none;

  const res = await getUnlockedItems();
  if (!res.success) return { success: false, locked: Boolean(res.locked), host, ids: [] };
  const found = candidatesFor(res.items, 'login', url);
  return {
    success: true,
    host,
    origin: new URL(url).origin,
    ids: found.map((item) => item.id),
    rows: found.map(rowOf),
  };
}

/** Put the number of logins for a page on the toolbar button of its tab. */
async function showCount(tabId, url) {
  if (!browser.action?.setBadgeText) return;
  const { badge } = await getAutofillPrefs();
  const vault = badge ? await getUnlockedItems() : null;
  const count = vault?.success ? candidatesFor(vault.items, 'login', url).length : 0;
  try {
    // The Shield counts what it blocked in the same place. A site with logins
    // shows those; null gives the badge back to the Shield everywhere else.
    if (count) await browser.action.setBadgeBackgroundColor?.({ tabId, color: '#2563eb' });
    await browser.action.setBadgeText({ tabId, text: count ? String(count) : null });
  } catch {
    /* the tab closed */
  }
}

/** A page opened, and its top frame says so. */
function countForFrame(sender) {
  const url = frameUrl(sender);
  if (!url || sender.frameId) return Promise.resolve({ success: false });
  return showCount(sender.tab.id, url).then(() => ({ success: true }));
}

/** The vault was unlocked, locked or changed: put the tab in view right. */
export async function refreshBadge() {
  const tab = await activeTab();
  const url = tab?.id && (tab.url || (await topFrameUrl(tab.id)));
  if (url) await showCount(tab.id, url);
}

/** "Unlock" in the in-field menu: open the popup where the vault unlocks. */
export async function openUnlock(sender) {
  if (!frameUrl(sender)) return { success: false };
  try {
    await browser.action.openPopup();
    return { success: true };
  } catch {
    return { success: false, error: 'Click the MarkSyncr toolbar icon to unlock your vault' };
  }
}

/**
 * Route an autofill message, or return undefined when it is not one.
 * @returns {Promise<Object>|undefined}
 */
export function handleAutofillMessage(message, sender) {
  switch (message?.type) {
    case 'AUTOFILL_QUERY':
      return queryForFrame(message.payload, sender);
    case 'AUTOFILL_FILL':
      return fillForFrame(message.payload, sender);
    case 'AUTOFILL_CARD_ALL_FRAMES':
      return fillCardAllFrames(message.payload, sender);
    case 'AUTOFILL_OPEN_UNLOCK':
      return openUnlock(sender);
    case 'AUTOFILL_ACTIVE_TAB':
      return fillActiveTab(message.payload, sender);
    case 'AUTOFILL_COUNT':
      return countForFrame(sender);
    case 'AUTOFILL_OFFER_IN_TOP':
      return offerCardInTop(sender);
    case 'AUTOFILL_ACTIVE_MATCHES':
      return matchesForActiveTab(sender);
    case 'AUTOFILL_GET_PREFS':
      return getAutofillPrefs().then((prefs) => ({ success: true, ...prefs }));
    case 'AUTOFILL_SET_PREFS':
      // Preferences are changed from the popup and the options page only.
      if (!isExtensionPage(sender)) return Promise.resolve({ success: false, error: 'Not allowed' });
      return setAutofillPrefs(message.payload);
    default:
      return undefined;
  }
}

/** Register the shortcut listener. Called synchronously at top level. */
export function initAutofill() {
  browser.commands?.onCommand?.addListener((command) => {
    onAutofillCommand(command).catch(() => {});
  });
}
