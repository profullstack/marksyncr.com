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
import { getUnlockedItems } from './vault-session.js';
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

/** @returns {Promise<{ inlineMenu: boolean }>} */
export async function getAutofillPrefs() {
  const stored = await browser.storage.local.get(AUTOFILL_PREFS_KEY);
  const prefs = stored?.[AUTOFILL_PREFS_KEY] || {};
  return { inlineMenu: prefs.inlineMenu !== false };
}

export async function setAutofillPrefs(prefs) {
  const next = { inlineMenu: prefs?.inlineMenu !== false };
  await browser.storage.local.set({ [AUTOFILL_PREFS_KEY]: next });
  return { success: true, ...next };
}

function last4(number) {
  const digits = String(number || '').replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : '';
}

/** What the menu shows for an item. Never a secret. */
function summarize(item) {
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
function frameUrl(sender) {
  if (!sender?.tab || typeof sender.url !== 'string') return null;
  if (sender.id && sender.id !== browser.runtime.id) return null;
  return sender.url;
}

/**
 * Matches for the frame that asked.
 * @param {{ kind: 'login'|'card' }} payload
 * @param {browser.Runtime.MessageSender} sender
 */
export async function queryForFrame(payload, sender) {
  const url = frameUrl(sender);
  if (!url) return { success: false, error: 'Not allowed' };
  const kind = payload?.kind === 'card' ? 'card' : 'login';

  const res = await getUnlockedItems();
  if (!res.success) return { success: false, locked: Boolean(res.locked), error: res.error };

  const insecure = kind === 'card' && !isSecurePage(url);
  const matches = candidatesFor(res.items, kind, url).map(summarize);
  return { success: true, kind, items: matches, insecure };
}

/** The URL of a tab's top frame, as our own content script there reports it. */
async function topFrameUrl(tabId) {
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
async function cardFrameAllowed(sender, payload) {
  if (!sender.frameId) return true;
  if (payload?.direct === true) return true;
  if (isPaymentFrame(sender.url)) return true;
  const top = await topFrameUrl(sender.tab.id);
  return Boolean(top) && sameSite(top, sender.url);
}

/**
 * The values of one item, for the frame that asked, if it may have them.
 * @param {{ kind: 'login'|'card', itemId: string }} payload
 * @param {browser.Runtime.MessageSender} sender
 */
export async function fillForFrame(payload, sender) {
  const url = frameUrl(sender);
  if (!url) return { success: false, error: 'Not allowed' };
  const kind = payload?.kind === 'card' ? 'card' : 'login';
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

  if (kind === 'card' && !(await cardFrameAllowed(sender, payload))) {
    return { success: false, error: 'Not filling a card into a frame from another site' };
  }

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
 * @param {{ itemId: string, kind: 'login'|'card' }} payload
 * @param {browser.Runtime.MessageSender} sender
 */
export async function fillActiveTab(payload, sender) {
  // Only extension pages (the popup) start a fill this way, never a tab.
  if (sender?.tab) return { success: false, error: 'Not allowed' };
  const tab = await activeTab();
  if (!tab?.id) return { success: false, error: 'No active tab' };
  return triggerInTab(tab.id, {
    itemId: payload?.itemId,
    kind: payload?.kind === 'card' ? 'card' : 'login',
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
    case 'AUTOFILL_GET_PREFS':
      return getAutofillPrefs().then((prefs) => ({ success: true, ...prefs }));
    case 'AUTOFILL_SET_PREFS':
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
