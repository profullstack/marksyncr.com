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
 * when the browser closes. A prompt nobody answers expires after a few minutes,
 * and an alarm removes it then even if nothing else happens.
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
import {
  loginMatchScore,
  loginSiteScore,
  parseUrl,
  isSecurePage,
  registrableDomain,
} from '../autofill/match.js';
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
const PURGE_ALARM_NAME = 'marksyncr-autofill-purge';

/** A prompt nobody answered is dropped after this long. */
const PROMPT_TTL_MS = 5 * 60 * 1000;
/** Card parts typed into a checkout that was never submitted. */
const CARD_DRAFT_TTL_MS = 10 * 60 * 1000;
/** A username from the first step of a two-step sign-in. */
const USERNAME_TTL_MS = 10 * 60 * 1000;
/** A page that changes this soon after a complete card was typed was a checkout. */
const CARD_NAVIGATION_MS = 2 * 60 * 1000;
/** A part that arrives this soon after a submit was typed before it. */
const LATE_PART_MS = 1500;
/** How long a vault read or write may take before the question gives up on it. */
const VAULT_TIMEOUT_MS = 60_000;

/**
 * Delays, exported so the tests do not have to wait.
 */
export const timing = {
  /**
   * How long to wait before showing the question on the page it was asked on.
   * A sign-in usually navigates within this, and the next page shows it
   * instead; waiting avoids a bar that flashes up and is torn down with the
   * page.
   */
  pushDelayMs: 1200,
  /**
   * How long after a submit a card is put together. The field typed last,
   * usually the CVC, is only reported when it loses focus, and it loses focus
   * to the very click that submits. In a split checkout that report comes from
   * another frame and can arrive just after the submit does.
   */
  cardSettleMs: 400,
  /**
   * How long a save question waits for the vault before it is asked anyway.
   * A large vault or a slow connection takes longer than anyone stays on the
   * page they signed in from.
   */
  askWithoutVaultMs: 3000,
};

/** The choice that means "do not update any of these, save a new login". */
export const NEW_ITEM = '__new__';

const MAX_USERNAME_LENGTH = 256;
const MAX_PASSWORD_LENGTH = 1024;
const LOGIN_KINDS = new Set(['login', 'signup', 'change', 'identifier']);
const CARD_PART_KINDS = ['ccNumber', 'ccExp', 'ccExpMonth', 'ccExpYear', 'ccCsc', 'ccName'];

/* ------------------------------------------------------------ pending state
   One record per tab: { prompts: [], card?, user? }. Every read-modify-write
   goes through `exclusive`, because a split checkout reports its card from
   several frames at the same instant and two interleaved writes would lose a
   part. */

const memory = new Map();
let chain = Promise.resolve();

function exclusive(task) {
  const run = chain.then(task, task);
  chain = run.catch(() => {});
  return run;
}

/**
 * Give up on a vault call that never answers. The pending state is locked
 * while one is in flight, so a request that hangs would otherwise hold up
 * every tab's question, not just its own.
 */
function withTimeout(promise, fallback, ms = VAULT_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const unlockedItems = () =>
  withTimeout(getUnlockedItems(), { success: false, error: 'The vault did not answer in time' });
/** The items if they come quickly, for deciding whether to ask at all. */
const itemsToAsk = () =>
  withTimeout(
    getUnlockedItems().catch((err) => ({ success: false, error: err?.message })),
    { success: false, error: 'The vault is still loading' },
    timing.askWithoutVaultMs
  );
const hasVault = () => withTimeout(vaultExists(), false);
const save = (item) =>
  withTimeout(saveItem(item), {
    success: false,
    error: 'Saving took too long. Check your connection and press Save again.',
  });

async function readAll() {
  if (!browser.storage.session) return Object.fromEntries(memory);
  try {
    const stored = await browser.storage.session.get(PENDING_KEY);
    return stored?.[PENDING_KEY] || {};
  } catch {
    return {};
  }
}

/** Drop whatever has expired. Returns whether anything is left. */
function prune(all) {
  const now = Date.now();
  for (const [tabId, state] of Object.entries(all)) {
    const prompts = (state.prompts || []).filter((prompt) => now - prompt.at <= PROMPT_TTL_MS);
    if (prompts.length) state.prompts = prompts;
    else delete state.prompts;
    if (state.card && now - state.card.at > CARD_DRAFT_TTL_MS) delete state.card;
    if (state.user && now - state.user.at > USERNAME_TTL_MS) delete state.user;
    if (!state.prompts && !state.card && !state.user) delete all[tabId];
  }
  return Object.keys(all).length > 0;
}

async function writeAll(all) {
  const remaining = prune(all);
  if (!browser.storage.session) {
    memory.clear();
    for (const [tabId, state] of Object.entries(all)) memory.set(tabId, state);
  } else {
    try {
      if (!remaining) await browser.storage.session.remove(PENDING_KEY);
      else await browser.storage.session.set({ [PENDING_KEY]: all });
    } catch {
      /* nothing pending is better than throwing into a message handler */
    }
  }
  // Expiry is otherwise only noticed by the next write. An alarm makes sure a
  // captured secret does not sit in memory past its time because nothing else
  // happened; alarms, unlike timers, outlive the service worker.
  try {
    if (remaining) await browser.alarms?.create(PURGE_ALARM_NAME, { delayInMinutes: 6 });
    else await browser.alarms?.clear(PURGE_ALARM_NAME);
  } catch {
    /* the next write prunes instead */
  }
}

/** True when the alarm belongs to this module. */
export function isAutofillPurgeAlarm(alarmName) {
  return alarmName === PURGE_ALARM_NAME;
}

/** Remove everything that has expired. Run by the alarm. */
export function purgeExpired() {
  return exclusive(async () => writeAll(await readAll()));
}

/** A tab's prompts that are still current, oldest first. */
function livePrompts(state) {
  const now = Date.now();
  return (state?.prompts || [])
    .filter((prompt) => now - prompt.at <= PROMPT_TTL_MS)
    .sort((a, b) => a.at - b.at);
}

/**
 * Keep a prompt for a tab. One question per kind: a newer login question
 * replaces an older one, but a checkout that makes an account and takes a card
 * in one go has both asked about, one after the other.
 */
function putPrompt(state, prompt) {
  state.prompts = [...(state.prompts || []).filter((p) => p.kind !== prompt.kind), prompt];
}

function dropPrompt(state, id) {
  state.prompts = (state.prompts || []).filter((prompt) => prompt.id !== id);
  if (!state.prompts.length) delete state.prompts;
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

/** Forget everything pending, everywhere. Called when the vault is locked by hand. */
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
 *   the logins it could be, likeliest first; `allowNew` says it might equally
 *   be a new one.
 * - `save`: nothing saved for this site matches.
 *
 * "For this site" is wider than "would be filled on this page". A login whose
 * rule keeps it off this exact page (pinned to another address, or set never
 * to fill) is still the same login; treating it as absent would ask to save
 * it again on every sign-in, and saving would make a second copy with the
 * default rule, which fills where the person said not to.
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
    .map((item) => ({
      item,
      fill: loginMatchScore(item, pageUrl),
      site: loginSiteScore(item, pageUrl),
    }))
    .filter(({ fill, site }) => fill > 0 || site > 0);
  const all = scored.map(({ item }) => item);
  const scoreOf = new Map(scored.map((entry) => [entry.item.id, entry]));

  // Likeliest first: a login that fills on this exact host, then any that
  // fills here, then the ones for this site whose rule keeps them off this
  // page. Only the best non-empty tier is offered.
  const likeliest = (list) => {
    const tiers = [
      (entry) => entry.fill === 2,
      (entry) => entry.fill > 0,
      (entry) => entry.site === 2,
      () => true,
    ];
    for (const inTier of tiers) {
      const tier = list.filter((item) => inTier(scoreOf.get(item.id)));
      if (tier.length) return tier.map((item) => item.id);
    }
    return [];
  };

  const username = normalizeUsername(captured.username);
  if (username) {
    const same = all.filter((item) => normalizeUsername(item.login?.username) === username);
    if (same.some((item) => item.login?.password === captured.password)) return { action: 'none' };
    if (same.length) return { action: 'update', targetIds: likeliest(same), allowNew: false };

    // Saved without a username (an import often does that) but with this very
    // password: it is the same login, and what it lacks is the username.
    const blank = all.filter(
      (item) =>
        !normalizeUsername(item.login?.username) && item.login?.password === captured.password
    );
    if (blank.length) return { action: 'update', targetIds: likeliest(blank), allowNew: false };
    return { action: 'save' };
  }

  if (all.some((item) => item.login?.password === captured.password)) return { action: 'none' };
  if (all.length === 0) return { action: 'save' };
  // No username to go by, and a password nothing here has: it could be a
  // changed password for any of them, or another account altogether.
  return { action: 'update', targetIds: likeliest(all), allowNew: true };
}

function loginChoiceLabel(item) {
  const username = item.login?.username;
  return username ? `${item.name || 'Login'} (${username})` : item.name || 'Login';
}

/** The logins an update could apply to, as the bar lists them. */
function loginChoices(decision, items) {
  if (decision.action !== 'update') return [];
  const byId = new Map(items.map((item) => [item.id, item]));
  const choices = decision.targetIds
    .filter((id) => byId.has(id))
    .map((id) => ({ id, label: loginChoiceLabel(byId.get(id)) }));
  if (decision.allowNew) choices.push({ id: NEW_ITEM, label: 'Save as a new login' });
  return choices;
}

function buildLoginPrompt({ tabId, url, captured, decision, items, locked }) {
  const page = parseUrl(url);
  return {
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
    choices: loginChoices(decision, items),
  };
}

/** Take a question down from the page it is showing on. */
function clearOnPage(tabId, id) {
  Promise.resolve(
    browser.tabs.sendMessage(tabId, { type: 'AUTOFILL_PROMPT_CLEAR', id }, { frameId: 0 })
  ).catch(() => {});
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
  const origin = new URL(url).origin;
  let withdrawn = null;
  let unchecked = null;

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

    // Only a plain sign-in takes the remembered username. A change-password or
    // sign-up form that shows none is not the second step of anything, and the
    // last address typed into some one-field form on this site is not its user.
    const remembered =
      kind === 'login' &&
      state.user &&
      state.user.site === site &&
      Date.now() - state.user.at <= USERNAME_TTL_MS
        ? state.user.username
        : '';
    const captured = { username: username || remembered, password, kind };

    const vault = await itemsToAsk();
    let prompt = null;
    if (vault.success) {
      const decision = evaluateLogin(vault.items, url, captured);
      if (decision.action !== 'none') {
        prompt = buildLoginPrompt({ tabId, url, captured, decision, items: vault.items });
      }
    } else if (vault.locked && (await hasVault())) {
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
    } else if (!vault.locked) {
      // Open, but its items are not here: still loading, or they could not be
      // fetched. Saying nothing loses the password, so ask, and correct the
      // question once the items arrive.
      prompt = buildLoginPrompt({
        tabId,
        url,
        captured,
        decision: { action: 'save' },
        items: [],
      });
      unchecked = prompt.id;
    }

    if (prompt) {
      putPrompt(state, prompt);
    } else if (vault.success) {
      // The vault already has this. If the same form, for the same account,
      // was asked about a moment ago, that was a mistyped password: take the
      // question back. A question about another account stays.
      const earlier = livePrompts(state).find(
        (p) =>
          p.kind === 'login' &&
          p.origin === origin &&
          (!p.login.username ||
            !captured.username ||
            normalizeUsername(p.login.username) === normalizeUsername(captured.username))
      );
      if (earlier) {
        dropPrompt(state, earlier.id);
        withdrawn = earlier.id;
      }
    }
    delete state.user;
    all[tabId] = state;
    await writeAll(all);
    return Boolean(prompt);
  });

  if (withdrawn) clearOnPage(tabId, withdrawn);
  if (prompted) schedulePush(tabId);
  if (unchecked) recheckLoginPrompt(tabId, unchecked).catch(() => {});
  return { success: true, prompted };
}

/**
 * Correct a login question that was asked before the vault had loaded: take it
 * back when the login is already saved, or turn it into an update.
 */
async function recheckLoginPrompt(tabId, id) {
  const vault = await unlockedItems();
  if (!vault.success) return;
  const outcome = await exclusive(async () => {
    const all = await readAll();
    const prompt = livePrompts(all[tabId]).find((p) => p.id === id);
    if (!prompt) return null;
    const decision = evaluateLogin(vault.items, prompt.pageUrl, prompt.login);
    if (decision.action === 'save') return null;
    if (decision.action === 'none') {
      dropPrompt(all[tabId], id);
    } else {
      prompt.mode = 'update';
      prompt.choices = loginChoices(decision, vault.items);
    }
    await writeAll(all);
    return decision.action;
  });
  if (outcome === 'none') clearOnPage(tabId, id);
  if (outcome === 'update') await pushPrompt(tabId);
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

/** The page a card is being typed on: its address without query or fragment. */
function pageKey(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '';
  }
}

/**
 * Where a card report came from, if it is somewhere a card may be read.
 *
 * The same rules as filling: a secure page, and the top frame, a same-site
 * frame or a payment processor's frame under a secure page.
 * @returns {Promise<{ refused: true } | null | { tabId: number, topUrl: string, page: string, host: string }>}
 *   `refused` for a sender that is not our content script, null for a frame a
 *   card is not read from.
 */
async function cardContext(sender) {
  const url = frameUrl(sender);
  if (!url) return { refused: true };
  if (!isSecurePage(url) || !(await cardFrameAllowed(sender, {}))) return null;
  const tabId = sender.tab.id;
  const topUrl = sender.frameId ? await topFrameUrl(tabId) : url;
  const top = parseUrl(topUrl);
  if (!top || !isSecurePage(topUrl)) return null;
  return { tabId, topUrl, page: pageKey(topUrl), host: top.host };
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

  const vault = await itemsToAsk();
  let prompt = null;
  if (vault.success) {
    const decision = evaluateCard(vault.items, card);
    if (decision.action === 'save') prompt = buildCardPrompt({ tabId, host, card, mode: 'save' });
    if (decision.action === 'update') {
      prompt = buildCardPrompt({ tabId, host, card, mode: 'update', targetId: decision.targetId });
    }
  } else if (vault.locked && (await hasVault())) {
    prompt = buildCardPrompt({ tabId, host, card, mode: 'save', locked: true });
  } else if (!vault.locked) {
    // Not loaded: ask. Whether it is already saved is worked out on Save.
    prompt = buildCardPrompt({ tabId, host, card, mode: 'save' });
  }

  // The draft is spent either way: asked about, or already in the vault.
  delete state.card;
  if (prompt) putPrompt(state, prompt);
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
  const context = await cardContext(sender);
  if (context?.refused) return { success: false, error: 'Not allowed' };
  if (!context) return { success: true, prompted: false };
  const { tabId } = context;

  const prefs = await getAutofillPrefs();
  if (!prefs.askToSaveCards) return { success: true, prompted: false };
  if (await isNever('cards', context.host)) return { success: true, prompted: false };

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
    const now = Date.now();
    // A draft belongs to the page it was typed on. Parts from another page,
    // or another site altogether, start a new one rather than being mixed
    // into a card somebody began typing somewhere else in this tab.
    const current =
      state.card && now - state.card.at <= CARD_DRAFT_TTL_MS && state.card.page === context.page;
    const draft = current ? state.card : { parts: {}, submitted: false, watching: false };
    draft.parts = { ...draft.parts, ...parts };
    draft.at = now;
    draft.topUrl = context.topUrl.split('#')[0];
    draft.page = context.page;
    state.card = draft;

    if (isCompleteCard(assembleCard(draft.parts))) {
      // Submitted with this report, or a moment before it: the part that
      // completes the card was typed before the button was pressed and only
      // reported as it lost focus.
      const justSubmitted = draft.submitAt && now - draft.submitAt <= LATE_PART_MS;
      if (payload?.submitted === true || draft.submitted || justSubmitted) {
        draft.submitted = true;
        settle = true;
      } else if (!draft.watching) {
        draft.watching = true;
        watch = true;
      }
    } else if (payload?.submitted === true) {
      // Something was submitted, but there is no whole card yet (a "Continue"
      // between steps, say). Remembered briefly, never as "this card was paid
      // with": the rest may be typed minutes later, before any payment.
      draft.submitAt = now;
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
 * complete card is waiting on this page, this is the moment to ask about it.
 */
export async function onSubmitted(sender) {
  const context = await cardContext(sender);
  if (context?.refused) return { success: false, error: 'Not allowed' };
  if (!context) return { success: true, prompted: false };
  const { tabId } = context;

  const waiting = await exclusive(async () => {
    const all = await readAll();
    const draft = all[tabId]?.card;
    const now = Date.now();
    if (!draft || now - draft.at > CARD_DRAFT_TTL_MS || draft.page !== context.page) return false;
    const complete = isCompleteCard(assembleCard(draft.parts));
    if (complete) draft.submitted = true;
    else draft.submitAt = now;
    await writeAll(all);
    return complete;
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
  // When there is one login this would update, name it: "ann" on a parent
  // domain and "ann" here can be two different saved items.
  const only = base.choices.length === 1 ? base.choices[0].label : '';
  return {
    ...base,
    title:
      prompt.mode === 'update'
        ? 'Update this saved login in MarkSyncr?'
        : 'Save this login to MarkSyncr?',
    detail: [only || prompt.login.username || 'No username', prompt.host].join(' · '),
    primary: prompt.mode === 'update' ? 'Update' : 'Save',
    neverLabel: 'Never for this site',
  };
}

/** Show a tab's oldest pending prompt on the page currently in it. */
export async function pushPrompt(tabId) {
  const all = await readAll();
  const prompt = livePrompts(all[tabId])[0];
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
  const page = pageKey(url);

  return exclusive(async () => {
    const all = await readAll();
    const state = all[tabId];
    if (!state) return { success: true, prompt: null, watchSubmit: false };

    const draft = state.card;
    if (draft) {
      const now = Date.now();
      const elsewhere = draft.page !== page;
      // A complete card, then the page changed: the checkout was submitted in
      // a way no submit event showed (a script-driven redirect, say).
      const navigated =
        elsewhere &&
        !draft.submitted &&
        now - draft.at <= CARD_NAVIGATION_MS &&
        isCompleteCard(assembleCard(draft.parts));
      // Submitted, but its timer never ran: the worker was stopped in between.
      const orphaned = draft.submitted && now - draft.at > timing.cardSettleMs + 2000;
      if (navigated || orphaned) {
        draft.submitted = true;
        await promptForCard(tabId, state);
        await writeAll(all);
      } else if (elsewhere && !draft.submitted) {
        // Typed on a page that is gone, and never paid with. It must not wait
        // here to be mixed into, or asked about on, whatever comes next.
        delete state.card;
        await writeAll(all);
      }
    }

    const prompt = livePrompts(state)[0];
    return {
      success: true,
      prompt: prompt ? describePrompt(prompt) : null,
      watchSubmit: Boolean(state.card && !state.card.submitted && state.card.watching),
    };
  });
}

/* ---------------------------------------------------------------- answering */

async function vaultItemsOrWhy() {
  const vault = await unlockedItems();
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
      const asNew = decision.allowNew && targetId === NEW_ITEM;
      const picked = decision.targetIds.includes(targetId) ? targetId : null;
      const onlyOne = !decision.allowNew && decision.targetIds.length === 1;
      if (!asNew && !picked && !onlyOne) {
        // More than one login this could be, and the person has not said
        // which. A question asked while the vault was locked showed no list at
        // all. A saved password is never replaced on a guess: ask.
        return { choose: true, choices: loginChoices(decision, items) };
      }
      if (!asNew) {
        const wanted = picked || decision.targetIds[0];
        existing = items.find((item) => item.id === wanted) || null;
      }
    }

    if (existing) {
      const login = { password: prompt.login.password };
      if (!existing.login?.username && prompt.login.username) {
        login.username = prompt.login.username;
      }
      const res = await save(buildItem('login', { login }, existing));
      return res.success ? { success: true, message: 'Login updated in MarkSyncr' } : res;
    }

    const res = await save(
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
      const res = await save(buildItem('card', { card: changes }, existing));
      return res.success ? { success: true, message: 'Card updated in MarkSyncr' } : res;
    }

    const tail = cardDigits(card.number).slice(-4);
    const res = await save(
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
    const prompt = livePrompts(state).find((p) => p.id === payload?.id);
    if (!prompt) return { success: false, gone: true };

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

    if (result?.choose) {
      // Turn the question into the one that should have been asked, and hand
      // it back for the bar to show its list.
      prompt.mode = 'update';
      prompt.locked = false;
      prompt.choices = result.choices;
      await writeAll(all);
      return { success: false, choose: true, prompt: describePrompt(prompt) };
    }

    // An answer that did not go through (locked, offline) leaves the prompt
    // in place to be answered again.
    if (result?.success) {
      dropPrompt(state, prompt.id);
      const next = livePrompts(state)[0];
      await writeAll(all);
      // Another question was waiting behind this one.
      if (next) result = { ...result, next: describePrompt(next) };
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
  const notAllowed = () => Promise.resolve({ success: false, error: 'Not allowed' });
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
      if (!isExtensionPage(sender)) return notAllowed();
      return getNeverList().then((list) => ({ success: true, ...list }));
    case 'AUTOFILL_ADD_NEVER':
      if (!isExtensionPage(sender)) return notAllowed();
      return addNever(message.payload?.kind, message.payload?.site);
    case 'AUTOFILL_REMOVE_NEVER':
      if (!isExtensionPage(sender)) return notAllowed();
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
