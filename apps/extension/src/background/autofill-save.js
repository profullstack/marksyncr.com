/**
 * Offering to save what was just typed: the background half.
 *
 * The content script notices a login or a card being submitted and reports
 * what was typed. It decides nothing. Here, against the URL the *browser*
 * reports for the frame that sent it (`sender.url`), the background works out
 * whether this is new, a changed password, or already in the vault, and if it
 * is worth asking, keeps a pending prompt for that tab.
 *
 * What the page side ever gets back is the wording of the question: a host, a
 * username, a card brand and last four digits. The captured password or card
 * number stays here until the person answers, and is written to the vault by
 * this module, never by the page.
 *
 * Pending prompts live in `storage.session`, for the same reason the unlocked
 * key does (see ./vault-session.js): the service worker is stopped after about
 * thirty seconds idle, and a sign-in usually navigates, so the question has to
 * outlive both the worker and the page it was asked on. Session storage is
 * memory only, never written to disk, closed to content scripts, and cleared
 * when the browser closes. A prompt nobody answers expires after a few minutes.
 */

import browser from 'webextension-polyfill';
import {
  getUnlockedItems,
  saveItem,
  buildItem,
  vaultExists,
  invalidateItemCache,
} from './vault-session.js';
import {
  frameUrl,
  topFrameUrl,
  cardFrameAllowed,
  getAutofillPrefs,
  isExtensionPage,
} from './autofill.js';
import { loginMatchScore, parseUrl, isSecurePage, registrableDomain } from '../autofill/match.js';
import {
  assembleCard,
  isCompleteCard,
  cardLabel,
  cardDigits,
  expiryLabel,
  sameCardNumber,
  sameExpiry,
} from '../autofill/cards.js';

const PENDING_KEY = 'autofill-pending';
export const AUTOFILL_NEVER_KEY = 'autofill-never';

/** A prompt nobody answered is dropped after this long. */
const PROMPT_TTL_MS = 5 * 60 * 1000;
/** Card parts typed into a checkout that was never submitted. */
const CARD_DRAFT_TTL_MS = 15 * 60 * 1000;
/** A username from the first step of a two-step sign-in. */
const USERNAME_TTL_MS = 10 * 60 * 1000;
/** A page that changes this soon after a complete card was typed was a checkout. */
const CARD_NAVIGATION_MS = 2 * 60 * 1000;

/**
 * How long to wait before showing the question on the page it was asked on.
 * A sign-in usually navigates within this, and the next page shows it instead;
 * waiting avoids a bar that flashes up and is torn down with the page.
 * Exported so the tests do not have to wait.
 */
export const timing = {
  pushDelayMs: 1200,
  /**
   * How long after a submit a card is put together. The field typed last,
   * usually the CVC, is only reported when it loses focus, and it loses focus
   * to the very click that submits. In a split checkout that report comes from
   * another frame and can arrive just after the submit does.
   */
  cardSettleMs: 400,
};

/** The choice that means "do not update any of these, save a new login". */
export const NEW_ITEM = '__new__';

const MAX_USERNAME_LENGTH = 256;
const MAX_PASSWORD_LENGTH = 1024;
const LOGIN_KINDS = new Set(['login', 'signup', 'change', 'identifier']);
const CARD_PART_KINDS = ['ccNumber', 'ccExp', 'ccExpMonth', 'ccExpYear', 'ccCsc', 'ccName'];

/* ------------------------------------------------------------ pending state
   One record per tab: { prompt?, card?, user? }. Every read-modify-write goes
   through `exclusive`, because a split checkout reports its card from several
   frames at the same instant and two interleaved writes would lose a part. */

const memory = new Map();
let chain = Promise.resolve();

function exclusive(task) {
  const run = chain.then(task, task);
  chain = run.catch(() => {});
  return run;
}

async function readAll() {
  if (!browser.storage.session) return Object.fromEntries(memory);
  try {
    const stored = await browser.storage.session.get(PENDING_KEY);
    return stored?.[PENDING_KEY] || {};
  } catch {
    return {};
  }
}

async function writeAll(all) {
  const now = Date.now();
  for (const [tabId, state] of Object.entries(all)) {
    if (state.prompt && now - state.prompt.at > PROMPT_TTL_MS) delete state.prompt;
    if (state.card && now - state.card.at > CARD_DRAFT_TTL_MS) delete state.card;
    if (state.user && now - state.user.at > USERNAME_TTL_MS) delete state.user;
    if (!state.prompt && !state.card && !state.user) delete all[tabId];
  }
  if (!browser.storage.session) {
    memory.clear();
    for (const [tabId, state] of Object.entries(all)) memory.set(tabId, state);
    return;
  }
  try {
    if (Object.keys(all).length === 0) await browser.storage.session.remove(PENDING_KEY);
    else await browser.storage.session.set({ [PENDING_KEY]: all });
  } catch {
    /* nothing pending is better than throwing into a message handler */
  }
}

/** A prompt that is still current, or null. */
function livePrompt(state) {
  const prompt = state?.prompt;
  return prompt && Date.now() - prompt.at <= PROMPT_TTL_MS ? prompt : null;
}

/** Forget everything pending for a tab. */
export function forgetTab(tabId) {
  return exclusive(async () => {
    const all = await readAll();
    if (!(tabId in all)) return;
    delete all[tabId];
    await writeAll(all);
  });
}

/** Forget everything pending, everywhere. */
export function forgetAllPending() {
  return exclusive(() => writeAll({}));
}

/* ----------------------------------------------------------- the never list */

/** @returns {Promise<{ logins: string[], cards: string[] }>} */
export async function getNeverList() {
  const stored = await browser.storage.local.get(AUTOFILL_NEVER_KEY);
  const raw = stored?.[AUTOFILL_NEVER_KEY] || {};
  const clean = (list) =>
    Array.isArray(list) ? [...new Set(list.filter((h) => typeof h === 'string' && h))].sort() : [];
  return { logins: clean(raw.logins), cards: clean(raw.cards) };
}

async function setNeverList(list) {
  await browser.storage.local.set({ [AUTOFILL_NEVER_KEY]: list });
}

function neverKind(kind) {
  return kind === 'cards' || kind === 'card' ? 'cards' : 'logins';
}

async function isNever(kind, host) {
  if (!host) return false;
  const list = await getNeverList();
  return list[neverKind(kind)].includes(host);
}

/** Stop asking to save on a site. `site` may be a host or a URL. */
export async function addNever(kind, site) {
  const host = parseUrl(site)?.host;
  if (!host) return { success: false, error: 'Enter a website, like example.com' };
  const list = await getNeverList();
  const key = neverKind(kind);
  if (!list[key].includes(host)) list[key] = [...list[key], host].sort();
  await setNeverList(list);
  return { success: true, ...list };
}

/** Start asking again on a site. */
export async function removeNever(kind, host) {
  const list = await getNeverList();
  const key = neverKind(kind);
  list[key] = list[key].filter((entry) => entry !== host);
  await setNeverList(list);
  return { success: true, ...list };
}

/* ------------------------------------------------------------------- logins */

const normalizeUsername = (value) =>
  String(value || '')
    .trim()
    .toLowerCase();

/**
 * What to do about a login that was just submitted.
 *
 * - `none`: it is already in the vault, exactly.
 * - `update`: a login for this site exists and this is a different password
 *   for it (or the password of one saved without a username). `targetIds` are
 *   the logins it could be; `allowNew` says it might equally be a new one.
 * - `save`: nothing saved for this site matches.
 *
 * "This site" is the same test that decides where a login may be filled
 * (../autofill/match.js), so the question is only ever about a login that
 * would actually be offered here.
 *
 * @param {Object[]} items decrypted vault items
 * @param {string} pageUrl the frame's URL, from the browser
 * @param {{ username: string, password: string }} captured
 * @returns {{ action: 'none' }
 *   | { action: 'save' }
 *   | { action: 'update', targetIds: string[], allowNew: boolean }}
 */
export function evaluateLogin(items, pageUrl, captured) {
  const scored = items
    .filter((item) => item.type === 'login')
    .map((item) => ({ item, score: loginMatchScore(item, pageUrl) }))
    .filter(({ score }) => score > 0);
  const all = scored.map(({ item }) => item);
  // A login saved for this exact host is a better guess than one saved for a
  // parent or child host, where the same username may be a different account.
  const sameHost = new Set(scored.filter(({ score }) => score === 2).map(({ item }) => item.id));
  const preferSameHost = (list) => {
    const exact = list.filter((item) => sameHost.has(item.id));
    return (exact.length ? exact : list).map((item) => item.id);
  };

  const username = normalizeUsername(captured.username);
  if (username) {
    const same = all.filter((item) => normalizeUsername(item.login?.username) === username);
    if (same.some((item) => item.login?.password === captured.password)) return { action: 'none' };
    if (same.length) return { action: 'update', targetIds: preferSameHost(same), allowNew: false };

    // Saved without a username (an import often does that) but with this very
    // password: it is the same login, and what it lacks is the username.
    const blank = all.filter(
      (item) =>
        !normalizeUsername(item.login?.username) && item.login?.password === captured.password
    );
    if (blank.length)
      return { action: 'update', targetIds: preferSameHost(blank), allowNew: false };
    return { action: 'save' };
  }

  if (all.some((item) => item.login?.password === captured.password)) return { action: 'none' };
  if (all.length === 0) return { action: 'save' };
  // No username to go by, and a password nothing here has: it could be a
  // changed password for any of them, or another account altogether.
  return { action: 'update', targetIds: preferSameHost(all), allowNew: true };
}

function loginChoiceLabel(item) {
  const username = item.login?.username;
  return username ? `${item.name || 'Login'} (${username})` : item.name || 'Login';
}

function buildLoginPrompt({ tabId, url, captured, decision, items, locked }) {
  const page = parseUrl(url);
  const prompt = {
    id: globalThis.crypto.randomUUID(),
    kind: 'login',
    mode: decision.action === 'update' ? 'update' : 'save',
    at: Date.now(),
    tabId,
    host: page.host,
    origin: new URL(url).origin,
    pageUrl: url,
    locked: Boolean(locked),
    login: { username: captured.username, password: captured.password },
    choices: [],
  };
  if (decision.action === 'update') {
    const byId = new Map(items.map((item) => [item.id, item]));
    prompt.choices = decision.targetIds
      .filter((id) => byId.has(id))
      .map((id) => ({ id, label: loginChoiceLabel(byId.get(id)) }));
    if (decision.allowNew) prompt.choices.push({ id: NEW_ITEM, label: 'Save as a new login' });
  }
  return prompt;
}

/**
 * A login was submitted in a frame.
 * @param {{ username: string, password: string, kind: string }} payload
 * @param {browser.Runtime.MessageSender} sender
 */
export async function onCaptureLogin(payload, sender) {
  const url = frameUrl(sender);
  const page = parseUrl(url);
  if (!url || !page) return { success: false, error: 'Not allowed' };

  const username = typeof payload?.username === 'string' ? payload.username.trim() : '';
  const password = typeof payload?.password === 'string' ? payload.password : '';
  const kind = LOGIN_KINDS.has(payload?.kind) ? payload.kind : 'login';
  if (username.length > MAX_USERNAME_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    return { success: true, prompted: false };
  }
  if (!username && !password) return { success: true, prompted: false };

  const prefs = await getAutofillPrefs();
  if (!prefs.askToSave) return { success: true, prompted: false };
  if (await isNever('logins', page.host)) return { success: true, prompted: false };

  const tabId = sender.tab.id;
  const site = registrableDomain(page.host);

  const prompted = await exclusive(async () => {
    const all = await readAll();
    const state = all[tabId] || {};

    if (!password) {
      // The username step of a two-step sign-in. Kept so the password step,
      // which usually has no username field, can be saved with one.
      state.user = { site, username, at: Date.now() };
      all[tabId] = state;
      await writeAll(all);
      return false;
    }

    const remembered =
      state.user && state.user.site === site && Date.now() - state.user.at <= USERNAME_TTL_MS
        ? state.user.username
        : '';
    const captured = { username: username || remembered, password, kind };

    const vault = await getUnlockedItems();
    let prompt = null;
    if (vault.success) {
      const decision = evaluateLogin(vault.items, url, captured);
      if (decision.action !== 'none') {
        prompt = buildLoginPrompt({ tabId, url, captured, decision, items: vault.items });
      }
    } else if (vault.locked && (await vaultExists())) {
      // Locked, so there is no telling new from changed from already saved.
      // Ask, and work that out when the answer comes and the vault is open.
      prompt = buildLoginPrompt({
        tabId,
        url,
        captured,
        decision: { action: 'save' },
        items: [],
        locked: true,
      });
    }

    const earlier = state.prompt;
    if (prompt) state.prompt = prompt;
    else if (earlier?.kind === 'login' && earlier.origin === new URL(url).origin) {
      // The same form was submitted again with what the vault already has:
      // the earlier question was about a mistyped password.
      delete state.prompt;
    }
    delete state.user;
    all[tabId] = state;
    await writeAll(all);
    return Boolean(prompt);
  });

  if (prompted) schedulePush(tabId);
  return { success: true, prompted };
}

/* -------------------------------------------------------------------- cards */

function buildCardPrompt({ tabId, host, card, mode, targetId, locked }) {
  return {
    id: globalThis.crypto.randomUUID(),
    kind: 'card',
    mode,
    at: Date.now(),
    tabId,
    host,
    locked: Boolean(locked),
    card,
    targetId: targetId || null,
    choices: [],
  };
}

/**
 * What to do about a card that was just used.
 * @returns {{ action: 'none' } | { action: 'save' } | { action: 'update', targetId: string }}
 */
export function evaluateCard(items, card) {
  const same = items.filter((item) => item.type === 'card' && sameCardNumber(item.card, card));
  if (same.length === 0) return { action: 'save' };
  const unchanged = same.some(
    (item) => sameExpiry(item.card, card) && (!card.code || item.card?.code === card.code)
  );
  return unchanged ? { action: 'none' } : { action: 'update', targetId: same[0].id };
}

/**
 * Turn a tab's finished card draft into a prompt. Called with the pending
 * state already held; mutates `state` and returns whether a prompt was made.
 */
async function promptForCard(tabId, state) {
  const draft = state.card;
  const card = assembleCard(draft?.parts);
  if (!isCompleteCard(card)) return false;
  const host = parseUrl(draft.topUrl)?.host || '';

  const vault = await getUnlockedItems();
  let prompt = null;
  if (vault.success) {
    const decision = evaluateCard(vault.items, card);
    if (decision.action === 'save') prompt = buildCardPrompt({ tabId, host, card, mode: 'save' });
    if (decision.action === 'update') {
      prompt = buildCardPrompt({ tabId, host, card, mode: 'update', targetId: decision.targetId });
    }
  } else if (vault.locked && (await vaultExists())) {
    prompt = buildCardPrompt({ tabId, host, card, mode: 'save', locked: true });
  }

  // The draft is spent either way: asked about, or already in the vault.
  delete state.card;
  if (prompt) state.prompt = prompt;
  return Boolean(prompt);
}

/** Tell the top frame a card is ready, so it reports the next submit there. */
function watchForSubmit(tabId) {
  Promise.resolve(
    browser.tabs.sendMessage(tabId, { type: 'AUTOFILL_WATCH_SUBMIT' }, { frameId: 0 })
  ).catch(() => {});
}

/**
 * Card details were typed in a frame. A split checkout sends several of
 * these, one per frame, each holding a part.
 * @param {{ parts: Object<string, string>, submitted?: boolean }} payload
 * @param {browser.Runtime.MessageSender} sender
 */
export async function onCaptureCard(payload, sender) {
  const url = frameUrl(sender);
  if (!url) return { success: false, error: 'Not allowed' };
  // The same rules as filling: a secure page, and a frame a card could go to.
  if (!isSecurePage(url) || !(await cardFrameAllowed(sender, {}))) {
    return { success: true, prompted: false };
  }
  const tabId = sender.tab.id;
  const topUrl = sender.frameId ? await topFrameUrl(tabId) : url;
  const top = parseUrl(topUrl);
  if (!top || !isSecurePage(topUrl)) return { success: true, prompted: false };

  const prefs = await getAutofillPrefs();
  if (!prefs.askToSaveCards) return { success: true, prompted: false };
  if (await isNever('cards', top.host)) return { success: true, prompted: false };

  const parts = {};
  for (const kind of CARD_PART_KINDS) {
    const value = payload?.parts?.[kind];
    if (typeof value === 'string' && value.trim() && value.length <= 64) parts[kind] = value.trim();
  }
  if (Object.keys(parts).length === 0) return { success: true, prompted: false };

  let watch = false;
  let settle = false;
  await exclusive(async () => {
    const all = await readAll();
    const state = all[tabId] || {};
    const fresh = state.card && Date.now() - state.card.at <= CARD_DRAFT_TTL_MS;
    const draft = fresh ? state.card : { parts: {}, submitted: false, watching: false };
    draft.parts = { ...draft.parts, ...parts };
    draft.at = Date.now();
    draft.topUrl = topUrl.split('#')[0];
    if (payload?.submitted === true) draft.submitted = true;
    state.card = draft;

    if (isCompleteCard(assembleCard(draft.parts))) {
      if (draft.submitted) settle = true;
      else if (!draft.watching) {
        draft.watching = true;
        watch = true;
      }
    }
    all[tabId] = state;
    await writeAll(all);
  });

  if (watch) watchForSubmit(tabId);
  if (settle) scheduleCardPrompt(tabId);
  return { success: true, prompted: settle };
}

/**
 * Put a tab's submitted card together and ask about it. Run a moment after
 * the submit (see `timing.cardSettleMs`), so every frame has reported.
 */
export async function finishCard(tabId) {
  const prompted = await exclusive(async () => {
    const all = await readAll();
    const state = all[tabId];
    if (!state?.card?.submitted) return false;
    const made = await promptForCard(tabId, state);
    await writeAll(all);
    return made;
  });
  if (prompted) schedulePush(tabId);
  return prompted;
}

function scheduleCardPrompt(tabId) {
  setTimeout(() => {
    finishCard(tabId).catch(() => {});
  }, timing.cardSettleMs);
}

/**
 * Something was submitted in the tab (a form, a Pay button, Enter). If a
 * complete card is waiting, this is the moment to ask about it.
 */
export async function onSubmitted(sender) {
  if (!frameUrl(sender)) return { success: false, error: 'Not allowed' };
  const tabId = sender.tab.id;
  const waiting = await exclusive(async () => {
    const all = await readAll();
    const state = all[tabId];
    if (!state?.card || Date.now() - state.card.at > CARD_DRAFT_TTL_MS) return false;
    state.card.submitted = true;
    await writeAll(all);
    return true;
  });
  if (waiting) scheduleCardPrompt(tabId);
  return { success: true, prompted: waiting };
}

/* --------------------------------------------------------- asking the page */

/** What the page side is told about a prompt. Never a password or card number. */
export function describePrompt(prompt) {
  const base = {
    id: prompt.id,
    kind: prompt.kind,
    mode: prompt.mode,
    host: prompt.host,
    locked: Boolean(prompt.locked),
    choices: prompt.choices || [],
  };
  if (prompt.kind === 'card') {
    const expiry = expiryLabel(prompt.card);
    return {
      ...base,
      title:
        prompt.mode === 'update'
          ? 'Update this saved card in MarkSyncr?'
          : 'Save this card to MarkSyncr?',
      detail: [cardLabel(prompt.card), expiry && `expires ${expiry}`].filter(Boolean).join(' · '),
      primary: prompt.mode === 'update' ? 'Update' : 'Save',
      neverLabel: 'Never on this site',
    };
  }
  return {
    ...base,
    title:
      prompt.mode === 'update'
        ? 'Update this saved login in MarkSyncr?'
        : 'Save this login to MarkSyncr?',
    detail: [prompt.login.username || 'No username', prompt.host].join(' · '),
    primary: prompt.mode === 'update' ? 'Update' : 'Save',
    neverLabel: 'Never for this site',
  };
}

/** Show a tab's pending prompt on the page currently in it. */
export async function pushPrompt(tabId) {
  const all = await readAll();
  const prompt = livePrompt(all[tabId]);
  if (!prompt) return false;
  try {
    await browser.tabs.sendMessage(
      tabId,
      { type: 'AUTOFILL_PROMPT', prompt: describePrompt(prompt) },
      { frameId: 0 }
    );
    return true;
  } catch {
    // No content script there (yet). The page asks for itself once it loads.
    return false;
  }
}

function schedulePush(tabId) {
  setTimeout(() => {
    pushPrompt(tabId).catch(() => {});
  }, timing.pushDelayMs);
}

/**
 * A top-level page finished loading: hand it whatever is pending for its tab.
 * This is how a question asked on the sign-in page is still on screen after
 * the sign-in navigates away.
 */
export async function onPageReady(sender) {
  const url = frameUrl(sender);
  if (!url || sender.frameId !== 0) return { success: false, error: 'Not allowed' };
  const tabId = sender.tab.id;

  return exclusive(async () => {
    const all = await readAll();
    const state = all[tabId];
    if (!state) return { success: true, prompt: null, watchSubmit: false };

    // A complete card, then the page changed: the checkout was submitted in a
    // way no submit event showed (a script-driven redirect, say). A draft that
    // was seen being submitted is left to its own timer.
    const draft = state.card;
    const navigated =
      draft &&
      !draft.submitted &&
      draft.topUrl !== url.split('#')[0] &&
      Date.now() - draft.at <= CARD_NAVIGATION_MS &&
      isCompleteCard(assembleCard(draft.parts));
    // Submitted, but its timer never ran: the worker was stopped in between.
    const orphaned = draft?.submitted && Date.now() - draft.at > timing.cardSettleMs + 2000;
    if (navigated || orphaned) {
      draft.submitted = true;
      await promptForCard(tabId, state);
      await writeAll(all);
    }

    const prompt = livePrompt(state);
    return {
      success: true,
      prompt: prompt ? describePrompt(prompt) : null,
      watchSubmit: Boolean(state.card && !state.card.submitted && state.card.watching),
    };
  });
}

/* ---------------------------------------------------------------- answering */

async function vaultItemsOrWhy() {
  const vault = await getUnlockedItems();
  if (vault.success) return { items: vault.items };
  if (vault.locked) {
    // Best effort: bring up the popup, where the vault is unlocked.
    Promise.resolve()
      .then(() => browser.action?.openPopup?.())
      .catch(() => {});
    return {
      failure: {
        success: false,
        locked: true,
        error: 'Your vault is locked. Unlock MarkSyncr from the toolbar, then press Save again.',
      },
    };
  }
  return { failure: { success: false, error: vault.error || 'Could not open the vault' } };
}

/** Save, retrying once if another device changed the item in the meantime. */
async function saveWithRetry(build) {
  let { items, failure } = await vaultItemsOrWhy();
  if (failure) return failure;
  let result = await build(items);
  if (result?.conflict) {
    invalidateItemCache();
    ({ items, failure } = await vaultItemsOrWhy());
    if (failure) return failure;
    result = await build(items);
  }
  return result;
}

function saveLoginPrompt(prompt, targetId) {
  return saveWithRetry(async (items) => {
    // Decided again now: the vault may have been locked when the question was
    // asked, or changed since.
    const decision = evaluateLogin(items, prompt.pageUrl, prompt.login);
    if (decision.action === 'none') return { success: true, message: 'Already in your vault' };

    let existing = null;
    if (decision.action === 'update') {
      const picked = decision.targetIds.includes(targetId) ? targetId : null;
      // With a username to go by there is one login this can be. Without one
      // it could be any login here or a new account, so a saved password is
      // only replaced when the person named which: a question asked while the
      // vault was locked offered no such choice, and gets a new login.
      const wanted = decision.allowNew ? picked : picked || decision.targetIds[0];
      existing = (wanted && items.find((item) => item.id === wanted)) || null;
    }

    if (existing) {
      const login = { password: prompt.login.password };
      if (!existing.login?.username && prompt.login.username)
        login.username = prompt.login.username;
      const res = await saveItem(buildItem('login', { login }, existing));
      return res.success ? { success: true, message: 'Login updated in MarkSyncr' } : res;
    }

    const res = await saveItem(
      buildItem('login', {
        name: prompt.host,
        login: {
          username: prompt.login.username,
          password: prompt.login.password,
          uris: [{ uri: prompt.origin, match: 'domain' }],
        },
      })
    );
    return res.success ? { success: true, message: 'Login saved to MarkSyncr' } : res;
  });
}

function saveCardPrompt(prompt) {
  return saveWithRetry(async (items) => {
    const card = prompt.card;
    const decision = evaluateCard(items, card);
    if (decision.action === 'none') return { success: true, message: 'Already in your vault' };

    if (decision.action === 'update') {
      const existing = items.find((item) => item.id === decision.targetId);
      const changes = { expMonth: card.expMonth, expYear: card.expYear };
      if (card.code) changes.code = card.code;
      if (card.cardholderName && !existing.card?.cardholderName) {
        changes.cardholderName = card.cardholderName;
      }
      if (card.brand && !existing.card?.brand) changes.brand = card.brand;
      const res = await saveItem(buildItem('card', { card: changes }, existing));
      return res.success ? { success: true, message: 'Card updated in MarkSyncr' } : res;
    }

    const tail = cardDigits(card.number).slice(-4);
    const res = await saveItem(
      buildItem('card', {
        name: `${card.brand || 'Card'} ending in ${tail}`,
        card: {
          cardholderName: card.cardholderName,
          brand: card.brand,
          number: card.number,
          expMonth: card.expMonth,
          expYear: card.expYear,
          code: card.code,
        },
      })
    );
    return res.success ? { success: true, message: 'Card saved to MarkSyncr' } : res;
  });
}

/**
 * The person answered a prompt.
 *
 * Only the top frame of the tab the prompt belongs to may answer it, and the
 * answer names the prompt by its id, so a stale bar cannot act on a newer one.
 *
 * @param {{ id: string, action: 'save'|'never'|'dismiss', targetId?: string }} payload
 * @param {browser.Runtime.MessageSender} sender
 */
export async function onPromptAction(payload, sender) {
  if (!frameUrl(sender) || sender.frameId !== 0) return { success: false, error: 'Not allowed' };
  const tabId = sender.tab.id;
  const action = payload?.action;

  return exclusive(async () => {
    const all = await readAll();
    const state = all[tabId];
    const prompt = livePrompt(state);
    if (!prompt || prompt.id !== payload?.id) return { success: false, gone: true };

    let result;
    if (action === 'dismiss') {
      result = { success: true };
    } else if (action === 'never') {
      await addNever(prompt.kind, prompt.host);
      result = { success: true };
    } else if (action === 'save') {
      result =
        prompt.kind === 'card'
          ? await saveCardPrompt(prompt)
          : await saveLoginPrompt(prompt, payload?.targetId);
    } else {
      return { success: false, error: 'Unknown action' };
    }

    // An answer that did not go through (locked, offline) leaves the prompt
    // in place to be answered again.
    if (result?.success) {
      delete state.prompt;
      await writeAll(all);
    }
    return result || { success: false, error: 'Could not save' };
  });
}

/* ------------------------------------------------------------------ routing */

/**
 * Route a save-prompt message, or return undefined when it is not one.
 * @returns {Promise<Object>|undefined}
 */
export function handleAutofillSaveMessage(message, sender) {
  switch (message?.type) {
    case 'AUTOFILL_CAPTURE_LOGIN':
      return onCaptureLogin(message.payload, sender);
    case 'AUTOFILL_CAPTURE_CARD':
      return onCaptureCard(message.payload, sender);
    case 'AUTOFILL_SUBMITTED':
      return onSubmitted(sender);
    case 'AUTOFILL_PAGE_READY':
      return onPageReady(sender);
    case 'AUTOFILL_PROMPT_ACTION':
      return onPromptAction(message.payload, sender);
    case 'AUTOFILL_GET_NEVER':
      if (!isExtensionPage(sender))
        return Promise.resolve({ success: false, error: 'Not allowed' });
      return getNeverList().then((list) => ({ success: true, ...list }));
    case 'AUTOFILL_ADD_NEVER':
      if (!isExtensionPage(sender))
        return Promise.resolve({ success: false, error: 'Not allowed' });
      return addNever(message.payload?.kind, message.payload?.site);
    case 'AUTOFILL_REMOVE_NEVER':
      if (!isExtensionPage(sender))
        return Promise.resolve({ success: false, error: 'Not allowed' });
      return removeNever(message.payload?.kind, message.payload?.host);
    default:
      return undefined;
  }
}

/** Register listeners. Called synchronously at top level. */
export function initAutofillSave() {
  browser.tabs?.onRemoved?.addListener((tabId) => {
    forgetTab(tabId).catch(() => {});
  });
}
