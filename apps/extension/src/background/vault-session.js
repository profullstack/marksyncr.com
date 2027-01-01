/**
 * MarkSyncr Vault — unlock session and item operations.
 *
 * All vault crypto happens here, in the background, and the popup never holds a
 * key: it sends a message and gets back either plaintext items or an error.
 *
 * The unlocked user key lives in `chrome.storage.session`, which matters under
 * MV3 for a specific reason. The service worker is killed after ~30 seconds
 * idle, so a module-level variable holding the key would be lost between one
 * popup opening and the next — the vault would appear to lock itself at random.
 * Session storage is memory-only, never written to disk, cleared when the
 * browser closes, and survives service-worker restarts within a session, which
 * is exactly the lifetime a vault unlock should have.
 *
 * Auto-lock runs off `chrome.alarms` rather than setTimeout for the same
 * reason: a timer dies with the worker, an alarm does not.
 */

import browser from 'webextension-polyfill';
import {
  createVault,
  unlockVault,
  unlockWithRecoveryKey,
  rewrapUserKey,
  createSyncKey,
  openSyncPrivateKey,
  openSealedToken,
  isSealedToken,
  createItem,
  recordPasswordChange,
  encryptItem,
  decryptItems,
  toBase64,
  fromBase64,
  utf8Encode,
  utf8Decode,
  aesGcmEncrypt,
  aesGcmDecrypt,
  ITEM_TYPE,
  ITEM_TYPE_NAME,
} from '@marksyncr/vault';
import { apiRequest } from '../lib/api.js';
import {
  fetchVaultMeta,
  saveVaultMeta,
  fetchVaultItems,
  createVaultItem,
  createVaultItems,
  updateVaultItem,
  patchVaultItem,
  deleteVaultItem,
} from '../lib/vault-api.js';
import {
  readVaultCopy,
  writeVaultCopy,
  readVaultMeta,
  writeVaultMeta,
} from '../lib/vault-disk.js';
import { foldersIn, needsReprompt, pageOf, rowOf } from '../lib/vault-list.js';

/** Where the unlocked key lives. Session storage only — never storage.local. */
const SESSION_KEY = 'vault-user-key';
/** Local, non-secret preferences. */
const PREFS_KEY = 'vault-prefs';
const LOCK_ALARM_NAME = 'marksyncr-vault-autolock';

/** Auto-lock choices, in minutes. 0 means "not until the browser closes". */
export const LOCK_TIMEOUT_OPTIONS = [1, 5, 15, 30, 60, 0];
/**
 * Stay unlocked until the browser closes. The key is in session storage, which
 * the browser empties on exit, so closing it is what locks the vault. The Lock
 * button and signing out still lock it straight away.
 */
const DEFAULT_LOCK_MINUTES = 0;

/**
 * Session storage is memory-only but still shared across extension contexts, so
 * restrict it to trusted ones. Content scripts must never be able to read the
 * vault key — this is the setting that guarantees it, and Phase 3's autofill
 * will add content scripts.
 */
async function hardenSessionStorage() {
  try {
    await browser.storage.session?.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });
  } catch {
    /* not supported everywhere; TRUSTED_CONTEXTS is already the default */
  }
}

/** @returns {Promise<{lockMinutes: number}>} */
export async function getVaultPrefs() {
  const stored = await browser.storage.local.get(PREFS_KEY);
  const prefs = stored?.[PREFS_KEY] || {};
  return {
    lockMinutes: Number.isFinite(prefs.lockMinutes) ? prefs.lockMinutes : DEFAULT_LOCK_MINUTES,
  };
}

/** @param {{lockMinutes: number}} prefs */
export async function setVaultPrefs(prefs) {
  await browser.storage.local.set({ [PREFS_KEY]: prefs });
  await scheduleAutoLock();
  return prefs;
}

/** The unlocked user key, or null when locked. */
async function getSessionKey() {
  if (!browser.storage.session) return null;
  const stored = await browser.storage.session.get(SESSION_KEY);
  const b64 = stored?.[SESSION_KEY];
  return b64 ? fromBase64(b64) : null;
}

/** @param {Uint8Array} userKey */
async function setSessionKey(userKey) {
  await hardenSessionStorage();
  await browser.storage.session.set({ [SESSION_KEY]: toBase64(userKey) });
  await scheduleAutoLock();
}

/** Re-arm the auto-lock alarm from now. */
async function scheduleAutoLock() {
  const { lockMinutes } = await getVaultPrefs();
  try {
    await browser.alarms.clear(LOCK_ALARM_NAME);
    if (lockMinutes > 0) {
      await browser.alarms.create(LOCK_ALARM_NAME, { delayInMinutes: lockMinutes });
    }
  } catch (err) {
    console.warn('[MarkSyncr] Could not schedule vault auto-lock:', err?.message);
  }
}

/** True when the alarm belongs to this module. */
export function isVaultLockAlarm(alarmName) {
  return alarmName === LOCK_ALARM_NAME;
}

/**
 * The auto-lock alarm fired. An alarm set by an older version, which locked
 * after 15 minutes, outlives the update; it must not lock a vault that is now
 * meant to stay open.
 */
export async function onVaultLockAlarm() {
  const { lockMinutes } = await getVaultPrefs();
  if (lockMinutes > 0) await lockVault();
}

/** Forget the key. Called by the alarm, by sign-out, and by the Lock button. */
export async function lockVault() {
  // Something saved a moment ago is still on its way to this device's copy.
  if (copyTimer) await keepCopyNow().catch(() => {});
  forgetItems();
  verified.clear();
  try {
    await browser.storage.session?.remove(SESSION_KEY);
  } catch {
    /* already gone */
  }
  try {
    await browser.alarms.clear(LOCK_ALARM_NAME);
  } catch {
    /* ignore */
  }
  return { success: true, unlocked: false };
}

/**
 * Whether a vault exists for this account and whether it is currently open.
 * @returns {Promise<Object>}
 */
export async function getVaultStatus() {
  const [key, prefs] = await Promise.all([getSessionKey(), getVaultPrefs()]);

  // A locked vault still needs to know whether one exists, to choose between
  // "unlock" and "set up" — but that is the only reason to call the API here.
  let exists = null;
  if (!key) {
    const meta = await vaultMeta();
    exists = meta ? Boolean(meta.exists) : null;
  } else {
    exists = true;
  }

  // Could not ask, and nothing remembered. Not the same as "no vault": saying
  // so would offer to create one over the vault that is there.
  if (exists === null) {
    return { success: false, error: 'Could not reach MarkSyncr. Check your connection.' };
  }

  return {
    success: true,
    exists,
    unlocked: Boolean(key),
    lockMinutes: prefs.lockMinutes,
    sessionSupported: Boolean(browser.storage.session),
  };
}

/**
 * The key material: from the server, or the copy on this device when the
 * server cannot be reached. The server is asked first because a password
 * changed on another device has to take effect here.
 */
async function vaultMeta() {
  const res = await fetchVaultMeta().catch(() => null);
  if (res) {
    if (res.exists && res.meta) await writeVaultMeta(res.meta);
    return res;
  }
  const meta = await readVaultMeta();
  return meta ? { exists: true, meta } : null;
}

/** How long one answer to "vault password again" opens that one item for. */
const VERIFIED_MS = 60 * 1000;
/** Item id to the time its confirmation runs out. Worker memory only. */
const verified = new Map();

/** Whether this item may be opened or filled without asking again. */
export function isVerified(item) {
  return !needsReprompt(item) || (verified.get(item.id) || 0) > Date.now();
}

/**
 * Check the vault password again, for an item set to ask, or before an export.
 * @param {string} password
 * @param {string} [itemId] the item it opens
 */
export async function verifyPassword(password, itemId) {
  const meta = (await readVaultMeta()) || (await vaultMeta())?.meta;
  if (!meta) return { success: false, error: 'Could not reach MarkSyncr. Check your connection.' };
  try {
    await unlockVault(password, meta);
  } catch {
    return { success: false, error: 'Incorrect password' };
  }
  if (itemId) verified.set(itemId, Date.now() + VERIFIED_MS);
  return { success: true };
}

/**
 * Create a vault and unlock it.
 * @param {string} password
 * @returns {Promise<Object>} includes the recovery key, shown once
 */
export async function setupVault(password) {
  const existing = await fetchVaultMeta();
  if (existing?.exists) {
    return { success: false, error: 'A vault already exists for this account' };
  }

  const { meta, userKey, recoveryKey } = await createVault(password);
  const saved = await saveVaultMeta(meta);
  if (!saved) {
    return { success: false, error: 'Could not save the vault. Check your connection.' };
  }
  await writeVaultMeta(meta);

  await setSessionKey(userKey);
  // Any "no vault" remembered from before this moment is now wrong.
  await rememberVaultExists(true);
  await ensureSyncKey().catch(() => {});
  return { success: true, unlocked: true, recoveryKey };
}

/**
 * Unlock with the master password.
 * @param {string} password
 */
export async function unlock(password) {
  const res = await vaultMeta();
  if (!res) return { success: false, error: 'Could not reach MarkSyncr. Check your connection.' };
  if (!res.exists) {
    return { success: false, error: 'No vault has been set up yet' };
  }

  try {
    const { userKey } = await unlockVault(password, res.meta);
    await setSessionKey(userKey);
    // Neither is worth making the person wait for.
    ensureSyncKey().catch(() => {});
    getUnlockedItems().catch(() => {});
    return { success: true, unlocked: true };
  } catch (err) {
    // unlockVault throws a deliberately uninformative "Incorrect password" for
    // both a wrong password and a tampered blob.
    return { success: false, error: err.message || 'Incorrect password' };
  }
}

/**
 * Unlock with the recovery key, then set a new master password.
 * @param {string} recoveryKey
 * @param {string} newPassword
 */
export async function recoverVault(recoveryKey, newPassword) {
  const res = await fetchVaultMeta();
  if (!res?.exists) {
    return { success: false, error: 'No vault has been set up yet' };
  }

  try {
    const { userKey } = await unlockWithRecoveryKey(recoveryKey, res.meta);
    const { meta } = await rewrapUserKey(userKey, newPassword, res.meta);
    const saved = await saveVaultMeta(meta);
    if (!saved) return { success: false, error: 'Could not save the new password' };
    await writeVaultMeta(meta);

    await setSessionKey(userKey);
    return { success: true, unlocked: true };
  } catch (err) {
    return { success: false, error: err.message || 'Incorrect recovery key' };
  }
}

/**
 * Change the master password. Requires the vault to be unlocked, so the user
 * key is already available and no item has to be re-encrypted.
 * @param {string} currentPassword
 * @param {string} newPassword
 */
export async function changeMasterPassword(currentPassword, newPassword) {
  const res = await fetchVaultMeta();
  if (!res?.exists) return { success: false, error: 'No vault has been set up yet' };

  try {
    // Verify the current password by unlocking with it, rather than trusting
    // the session — otherwise anyone at an unlocked browser could change it.
    const { userKey } = await unlockVault(currentPassword, res.meta);
    const { meta } = await rewrapUserKey(userKey, newPassword, res.meta);
    const saved = await saveVaultMeta(meta);
    if (!saved) return { success: false, error: 'Could not save the new password' };
    await writeVaultMeta(meta);

    await setSessionKey(userKey);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message || 'Incorrect password' };
  }
}

/** How long an answer to "does this account have a vault" is trusted. */
const EXISTS_CACHE_MS = 5 * 60 * 1000;
/** How long before asking again after the question could not be answered. */
const EXISTS_RETRY_MS = 60 * 1000;
const EXISTS_KEY = 'vault-exists';

async function rememberVaultExists(exists, ttl = EXISTS_CACHE_MS) {
  try {
    await browser.storage.session?.set({ [EXISTS_KEY]: { at: Date.now(), exists, ttl } });
  } catch {
    /* not cached; asked again next time */
  }
}

/**
 * Whether this account has a vault, without requiring it to be unlocked.
 *
 * Asked when the vault is locked and something would otherwise be offered: a
 * login to save, or "unlock to fill". A browser that only syncs bookmarks has
 * no vault and is "locked" forever, and must not be shown either. The answer
 * is kept in session storage for a few minutes so this is not one request per
 * sign-in page. A signed-out or offline browser gets `false`, remembered for a
 * minute: there is nowhere to save to, and no reason to ask on every field.
 * @returns {Promise<boolean>}
 */
export async function vaultExists() {
  if (await getSessionKey()) return true;
  try {
    const stored = await browser.storage.session?.get(EXISTS_KEY);
    const cached = stored?.[EXISTS_KEY];
    if (cached && Date.now() - cached.at < (cached.ttl || EXISTS_CACHE_MS)) {
      return Boolean(cached.exists);
    }
  } catch {
    /* fall through to asking */
  }
  const meta = await fetchVaultMeta().catch(() => null);
  const exists = Boolean(meta?.exists);
  await rememberVaultExists(exists, meta ? EXISTS_CACHE_MS : EXISTS_RETRY_MS);
  return exists;
}

/** Require an unlocked vault, or explain why the caller cannot proceed. */
async function requireKey() {
  const key = await getSessionKey();
  if (!key) throw new Error('LOCKED');
  return key;
}

/* ---------- the decrypted items ----------
   Held in worker memory while the vault is unlocked: the same trust boundary
   as the key itself, gone when the worker is stopped and dropped on lock. A
   worker is stopped after half a minute idle, so behind it is the sealed copy
   on this device (../lib/vault-disk.js), and behind that the server.

   Whoever asks gets what is at hand straight away. Anything older than a
   minute is brought up to date in the background, by asking only for what
   changed since last time. */

const SYNC_EVERY_MS = 60 * 1000;
/** Deletions leave no trace to ask about, so the whole list is compared daily. */
const FULL_EVERY_MS = 24 * 60 * 60 * 1000;
/** Asked for again on every sync, for a write that was still in flight. */
const OVERLAP_MS = 60 * 1000;
const COPY_AAD = 'marksyncr:vault:copy:1';

/**
 * @type {{ items: Object[], failed: Object[], since: string|null,
 *   syncedAt: number, fullAt: number }|null}
 */
let held = null;
/** Someone knows the held items are out of date: do not answer from them. */
let mustSync = false;
/**
 * The load or sync in progress, shared by everyone who asks meanwhile.
 * @type {Promise<Object>|null}
 */
let itemLoad = null;
/** Moves on when the vault locks, so a load overtaken by that is thrown away. */
let generation = 0;
/** Moves on with every write here, so a sync that started before one is redone. */
let writes = 0;

const collator = new Intl.Collator();
const byName = (a, b) => collator.compare(a.name || '', b.name || '');

/** Drop everything held in memory. */
function forgetItems() {
  held = null;
  itemLoad = null;
  mustSync = false;
  generation += 1;
}

/** What is held may be stale: the next one to ask waits for a sync. */
export function invalidateItemCache() {
  mustSync = true;
  writes += 1;
}

/** Rows to items, carrying the revision and trash state the ciphertext lacks. */
async function openRows(userKey, rows) {
  const { items, failed } = await decryptItems(userKey, rows);
  const byId = new Map(rows.map((row) => [row.id, row]));
  return {
    failed,
    items: items.map((item) => ({
      ...item,
      revision: byId.get(item.id)?.revision ?? 1,
      deletedAt: byId.get(item.id)?.deleted_at ?? null,
    })),
  };
}

let copyTimer = null;
/** Seal what is held onto this device. */
async function keepCopyNow() {
  clearTimeout(copyTimer);
  copyTimer = null;
  const key = await getSessionKey();
  if (!key || !held) return;
  const sealed = await aesGcmEncrypt(key, utf8Encode(JSON.stringify(held)), utf8Encode(COPY_AAD));
  // Signed out while sealing: leave nothing new behind.
  if (await getSessionKey()) await writeVaultCopy(sealed);
}

/** The same, once things settle: an import is hundreds of changes in a row. */
function keepCopy() {
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => {
    keepCopyNow().catch((err) => {
      console.warn('[MarkSyncr] Could not keep a local vault copy:', err?.message);
    });
  }, 300);
}

/** The copy on this device, or null: none yet, another account's, or damaged. */
async function openCopy(userKey) {
  const sealed = await readVaultCopy();
  if (!sealed) return null;
  try {
    const plain = await aesGcmDecrypt(
      userKey,
      sealed.iv,
      sealed.ciphertext,
      utf8Encode(COPY_AAD)
    );
    const copy = JSON.parse(utf8Decode(plain));
    return Array.isArray(copy.items) ? copy : null;
  } catch {
    return null;
  }
}

function tellPages() {
  try {
    browser.runtime?.sendMessage?.({ type: 'VAULT_CHANGED' })?.catch?.(() => {});
  } catch {
    /* no page is open to hear it */
  }
}

async function fetchEverything(userKey) {
  let since = null;
  const rows = await fetchVaultItems({ trash: false, onServerTime: (at) => (since = at) });
  const { items, failed } = await openRows(userKey, rows);
  items.sort(byName);
  const now = Date.now();
  return { items, failed, since, syncedAt: now, fullAt: now };
}

/** What changed since `base` was brought up to date. */
async function fetchChanges(userKey, base) {
  const since = new Date(Date.parse(base.since) - OVERLAP_MS).toISOString();
  let next = null;
  const [active, trashed] = await Promise.all([
    fetchVaultItems({ trash: false, since, onServerTime: (at) => (next = at) }),
    fetchVaultItems({ trash: true, since }),
  ]);
  // The overlap brings back rows already held; only new revisions are opened.
  const had = new Map(base.items.map((item) => [item.id, item.revision]));
  const fresh = active.filter((row) => had.get(row.id) !== row.revision);
  return { ...(await openRows(userKey, fresh)), trashed, since: next || base.since };
}

/**
 * Apply changes to whatever is held now, which may have moved on while they
 * were being fetched: the higher revision of an item wins.
 * @returns {boolean} whether anything is different
 */
function applyChanges({ items, failed, trashed, since }) {
  const byId = new Map(held.items.map((item) => [item.id, item]));
  let changed = false;
  for (const item of items) {
    if ((byId.get(item.id)?.revision ?? 0) >= item.revision) continue;
    byId.set(item.id, item);
    changed = true;
  }
  for (const row of trashed) {
    if (!byId.has(row.id) || byId.get(row.id).revision > row.revision) continue;
    byId.delete(row.id);
    changed = true;
  }
  const known = new Set([...failed.map((entry) => entry.id), ...trashed.map((row) => row.id)]);
  held = {
    items: changed ? [...byId.values()].sort(byName) : held.items,
    failed: held.failed.filter((entry) => !known.has(entry.id) && !byId.has(entry.id)).concat(failed),
    since,
    syncedAt: Date.now(),
    fullAt: held.fullAt,
  };
  return changed;
}

/** Fetch what is new, or everything, and hold it. Shared while it runs. */
function syncItems(userKey) {
  if (itemLoad) return itemLoad;
  const startedIn = generation;
  const overtaken = { success: false, locked: true, error: 'Vault is locked' };
  const load = (async () => {
    try {
      if (held?.since && Date.now() - held.fullAt < FULL_EVERY_MS) {
        const before = writes;
        const changes = await fetchChanges(userKey, held);
        if (generation !== startedIn) return overtaken;
        const changed = applyChanges(changes);
        // Declared stale again meanwhile: the next one to ask syncs once more.
        if (writes === before) mustSync = false;
        keepCopy();
        if (changed) tellPages();
        return answer();
      }
      for (;;) {
        const before = writes;
        const all = await fetchEverything(userKey);
        if (generation !== startedIn) return overtaken;
        // Something was written here meanwhile, and this may predate it.
        if (writes !== before) continue;
        const refreshed = Boolean(held);
        held = all;
        mustSync = false;
        keepCopy();
        if (refreshed) tellPages();
        return answer();
      }
    } catch (err) {
      return { success: false, error: err.message || 'Could not load the vault' };
    } finally {
      if (itemLoad === load) itemLoad = null;
    }
  })();
  itemLoad = load;
  return load;
}

const answer = () => ({ success: true, items: held.items, failed: held.failed, unlocked: true });

/** Reading the copy on this device, shared by everyone who asks meanwhile. */
let copyLoad = null;

/**
 * The decrypted, non-trashed items: from memory, this device or the server,
 * whichever is first to have them.
 * @returns {Promise<{ success: boolean, items?: Object[], failed?: Object[], unlocked?: boolean, locked?: boolean, error?: string }>}
 */
export async function getUnlockedItems() {
  const key = await getSessionKey();
  if (!key) {
    forgetItems();
    return { success: false, locked: true, error: 'Vault is locked' };
  }
  if (!held) {
    const startedIn = generation;
    copyLoad ||= openCopy(key).finally(() => {
      copyLoad = null;
    });
    const copy = await copyLoad;
    // However recent it says it is, it was written by a worker that has since
    // stopped, so what changed after it is asked for right away.
    if (copy && !held && generation === startedIn) held = { ...copy, syncedAt: 0 };
  }
  if (!held || mustSync) {
    const res = await syncItems(key);
    // That may have been a sync begun before the change it was wanted for.
    return res.success && mustSync ? syncItems(key) : res;
  }
  if (Date.now() - held.syncedAt > SYNC_EVERY_MS) syncItems(key).catch(() => {});
  return answer();
}

/** Recent enough to say that something is *not* in the vault. */
const FRESH_MS = 5 * 1000;
/** How long that is waited for, when the server is slow or out of reach. */
const FRESH_WAIT_MS = 4 * 1000;

/** {@link getUnlockedItems}, brought up to date first unless that takes too long. */
export async function getFreshItems() {
  const res = await getUnlockedItems();
  if (!res.success || !held || Date.now() - held.syncedAt < FRESH_MS) return res;
  const key = await getSessionKey();
  if (!key) return { success: false, locked: true, error: 'Vault is locked' };
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(res), FRESH_WAIT_MS);
  });
  const synced = await Promise.race([syncItems(key), late]);
  clearTimeout(timer);
  return synced.success || synced.locked ? synced : res;
}

/** Put an item this browser just wrote into what is held. */
function holdItem(item) {
  writes += 1;
  if (!held) return;
  held = {
    ...held,
    items: held.items
      .filter((it) => it.id !== item.id)
      .concat(item)
      .sort(byName),
  };
  keepCopy();
}

function dropItem(id) {
  writes += 1;
  if (!held) return;
  held = { ...held, items: held.items.filter((it) => it.id !== id) };
  keepCopy();
}

/**
 * List decrypted items, straight from the server.
 * @param {{ trash?: boolean }} [options]
 */
export async function listItems({ trash = false } = {}) {
  try {
    const userKey = await requireKey();
    const { items, failed } = await openRows(userKey, await fetchVaultItems({ trash }));
    items.sort(byName);
    return { success: true, items, failed, unlocked: true };
  } catch (err) {
    if (err.message === 'LOCKED') return { success: false, locked: true, error: 'Vault is locked' };
    return { success: false, error: err.message || 'Could not load the vault' };
  }
}

/**
 * One page of rows for the popup, without secrets.
 * @param {Object} ask see {@link pageOf}; `trash` lists the trash, `ids` puts
 *   exactly those items in that order.
 */
export async function queryItems(ask = {}) {
  const res = ask.trash ? await listItems({ trash: true }) : await getUnlockedItems();
  if (!res.success) return res;
  const base = {
    success: true,
    all: res.items.length,
    failed: res.failed.length,
    folders: foldersIn(res.items),
  };
  if (Array.isArray(ask.ids)) {
    const byId = new Map(res.items.map((item) => [item.id, item]));
    const rows = ask.ids.map((id) => byId.get(id)).filter(Boolean);
    return { ...base, rows: rows.map(rowOf), total: rows.length };
  }
  return { ...base, ...pageOf(res.items, ask) };
}

/** One whole item, to show, edit or copy from. */
export async function getItem(id) {
  const res = await getUnlockedItems();
  if (!res.success) return res;
  const item = res.items.find((it) => it.id === id);
  if (!item) return { success: false, error: 'That item is no longer in the vault' };
  if (!isVerified(item)) return { success: false, reprompt: true, error: 'Enter your vault password' };
  return { success: true, item };
}

/**
 * Create or update an item.
 *
 * `item.revision` decides which: absent means create. A stale revision comes
 * back from the API as a conflict rather than overwriting another device.
 * @param {Object} item a plaintext item
 */
export async function saveItem(item) {
  try {
    const userKey = await requireKey();
    const row = await encryptItem(userKey, item);

    if (item.revision) {
      const result = await updateVaultItem(item.id, { ...row, revision: item.revision });
      if (result?.conflict) {
        invalidateItemCache();
        return {
          success: false,
          conflict: true,
          error: 'This item was changed on another device. Reload to see the current version.',
        };
      }
      if (!result) return { success: false, error: 'Could not save the item' };
      const saved = { ...item, revision: result.revision };
      holdItem(saved);
      return { success: true, item: saved };
    }

    const created = await createVaultItem(row);
    if (!created) return { success: false, error: 'Could not save the item' };
    const saved = { ...item, revision: created.revision ?? 1 };
    holdItem(saved);
    return { success: true, item: saved };
  } catch (err) {
    if (err.message === 'LOCKED') return { success: false, locked: true, error: 'Vault is locked' };
    return { success: false, error: err.message || 'Could not save the item' };
  }
}

/**
 * Build a new item, applying password history when one is being replaced.
 * @param {string} type
 * @param {Object} fields
 * @param {Object} [existing] the item being edited, if any
 */
export function buildItem(type, fields, existing) {
  if (!existing) return createItem(type, fields);

  const merged = {
    ...existing,
    ...fields,
    [type]: { ...existing[type], ...(fields[type] || {}) },
    updatedAt: new Date().toISOString(),
  };

  // A changed login password goes through recordPasswordChange so the old one
  // is kept in history rather than lost. It is handed the stored login so it
  // can see the password being replaced, but only its history is taken from
  // the result: the rest of the login group is the merged one. Taking the
  // group from the result as well threw away every other edit made in the same
  // save (username, website, authenticator key), because the editor always
  // sends the password along.
  const nextPassword = fields[type]?.password;
  if (type === 'login' && typeof nextPassword === 'string') {
    const recorded = recordPasswordChange(
      { ...merged, login: { ...existing.login } },
      nextPassword
    );
    return { ...recorded, login: { ...merged.login, password: nextPassword } };
  }
  return merged;
}

/** Move an item to the trash. */
export async function trashItem(id) {
  try {
    await requireKey();
    const ok = await patchVaultItem(id, 'trash');
    if (ok) dropItem(id);
    return ok ? { success: true } : { success: false, error: 'Could not move the item to trash' };
  } catch (err) {
    if (err.message === 'LOCKED') return { success: false, locked: true, error: 'Vault is locked' };
    return { success: false, error: err.message };
  }
}

/** Restore an item from the trash. */
export async function restoreItem(id) {
  invalidateItemCache();
  try {
    await requireKey();
    const ok = await patchVaultItem(id, 'restore');
    return ok ? { success: true } : { success: false, error: 'Could not restore the item' };
  } catch (err) {
    if (err.message === 'LOCKED') return { success: false, locked: true, error: 'Vault is locked' };
    return { success: false, error: err.message };
  }
}

/** Delete an item permanently. */
export async function destroyItem(id) {
  try {
    await requireKey();
    const ok = await deleteVaultItem(id);
    if (ok) dropItem(id);
    return ok ? { success: true } : { success: false, error: 'Could not delete the item' };
  } catch (err) {
    if (err.message === 'LOCKED') return { success: false, locked: true, error: 'Vault is locked' };
    return { success: false, error: err.message };
  }
}

/**
 * How many item writes are in flight at once.
 *
 * Every item is a separate POST -- the API creates one item per request -- so a
 * database of a few thousand keys is a few thousand round trips. Sequentially
 * that is minutes of wall clock; the popup that started it is long gone and the
 * user is looking at an empty vault. Eight is enough to make the trip
 * network-bound rather than latency-bound without looking like a flood.
 */
const IMPORT_CONCURRENCY = 8;

/**
 * Items per create request.
 *
 * Kept at the server's MAX_BULK_ITEMS so a full batch is never rejected for
 * being one item too large. Four thousand items becomes about twenty requests
 * instead of four thousand, which is the difference between seconds and minutes.
 */
const IMPORT_BATCH_SIZE = 200;

/**
 * Progress for the running (or last) import.
 *
 * Deliberately module-level and deliberately free of item data. The service
 * worker can be killed mid-import, and the one thing that must never happen is
 * plaintext items being written somewhere to survive that. Losing the job on a
 * worker restart is fine because re-running the same file resumes: every item
 * carries its own id, so an item already stored comes back 409 and is counted
 * as done rather than as an error.
 *
 * @type {{total: number, done: number, imported: number, already: number,
 *   updated: number, failed: number, running: boolean, failures: Array, error: string|null}|null}
 */
let importJob = null;

/** Progress for the popup/options page to poll. */
export function getImportProgress() {
  if (!importJob) return { success: true, job: null };
  return { success: true, job: { ...importJob, failures: importJob.failures.slice(0, 20) } };
}

/** What makes two items the same one, whatever ids they arrived under. */
function sameness(item) {
  if (item.type === 'card') {
    const { number, expMonth, expYear } = item.card || {};
    const digits = String(number || '').replace(/\D/g, '');
    if (!digits) return null;
    return JSON.stringify(['card', digits, Number(expMonth) || 0, Number(expYear) % 100 || 0]);
  }
  if (item.type === 'identity') {
    const filled = Object.entries(item.identity || {})
      .filter(([, value]) => value)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return filled.length ? JSON.stringify(['identity', item.name, filled]) : null;
  }
  if (item.type !== 'login') return null;
  const { username = '', password = '', uris = [] } = item.login || {};
  if (!username && !password) return null;
  const sites = uris.map((entry) => entry?.uri ?? entry).sort();
  return JSON.stringify([item.name, username, password, sites]);
}

/**
 * What an imported item has that the stored copy of it lacks, added to the
 * stored one; or null when there is nothing to add.
 *
 * Only what is empty here is filled in: notes, custom fields, an authenticator
 * key, password history, passkeys, a folder, "ask again". An earlier import, or
 * a CSV, may have left any of them behind, and adding them loses nothing. What
 * has a value here keeps it, because it may have been changed since.
 */
export function mergeImported(stored, incoming) {
  const merged = { ...stored };
  let changed = false;
  if (incoming.folder && !stored.folder) {
    merged.folder = incoming.folder;
    changed = true;
  }
  if (incoming.notes?.trim() && !stored.notes?.trim()) {
    merged.notes = incoming.notes;
    changed = true;
  }
  const fields = stored.fields || [];
  const named = new Set(fields.map((field) => field.name));
  // By name, so a field whose value was changed here does not come back twice.
  const extraFields = (incoming.fields || []).filter((field) => !named.has(field.name));
  if (extraFields.length > 0) {
    merged.fields = [...fields, ...extraFields];
    changed = true;
  }
  if (incoming.history?.length && !stored.history?.length) {
    merged.history = incoming.history;
    changed = true;
  }
  if (incoming.reprompt === 1 && stored.reprompt !== 1) {
    merged.reprompt = 1;
    changed = true;
  }
  if (stored.type === 'login' && incoming.type === 'login') {
    if (incoming.login?.totp && !stored.login?.totp) {
      merged.login = { ...merged.login, totp: incoming.login.totp };
      changed = true;
    }
    const have = stored.login?.fido2Credentials || [];
    const ids = new Set(have.map((passkey) => passkey.credentialId));
    const extra = (incoming.login?.fido2Credentials || []).filter(
      (passkey) => !ids.has(passkey.credentialId)
    );
    if (extra.length > 0) {
      merged.login = { ...merged.login, fido2Credentials: [...have, ...extra] };
      changed = true;
    }
  }
  return changed ? merged : null;
}

/**
 * Import parsed items, encrypting each one.
 *
 * An item the vault already has, by id or by being the same login, is not
 * stored twice. If the file knows something about it that the vault does not
 * (its notes, its passkey), that is added; see {@link mergeImported}.
 *
 * Returns as soon as the work is scheduled rather than when it finishes: the
 * caller is a popup or an options tab, and neither is guaranteed to still be
 * open in three minutes. Progress is polled through {@link getImportProgress},
 * and closing the page no longer abandons the import.
 *
 * Reports per-item failures instead of stopping, so one bad row out of five
 * hundred does not abandon the other four hundred and ninety-nine.
 *
 * @param {Object[]} items plaintext items from parseImport
 */
export async function importItems(items) {
  if (importJob?.running) {
    return { success: false, error: 'An import is already running' };
  }

  let userKey;
  try {
    userKey = await requireKey();
  } catch (err) {
    if (err.message === 'LOCKED') return { success: false, locked: true, error: 'Vault is locked' };
    return { success: false, error: err.message };
  }

  // Asked again after the wait above, and claimed before the next one, so two
  // imports started together cannot both get past here.
  if (importJob?.running) {
    return { success: false, error: 'An import is already running' };
  }
  const incoming = Array.isArray(items) ? items : [];
  importJob = {
    total: incoming.length,
    done: 0,
    imported: 0,
    already: 0,
    updated: 0,
    failed: 0,
    running: true,
    failures: [],
    error: null,
  };
  const job = importJob;

  // Whatever goes wrong here has to end the job. One left "running" refuses
  // every later import until the extension is reloaded.
  const vault = await getUnlockedItems().catch((err) => ({ success: false, error: err?.message }));
  if (!vault.success) {
    job.running = false;
    job.error = vault.error;
    return { success: false, locked: vault.locked, error: vault.error };
  }
  const storedById = new Map(vault.items.map((item) => [item.id, item]));
  const storedAlike = new Map();
  for (const item of vault.items) {
    const key = sameness(item);
    if (key) storedAlike.set(key, item);
  }
  const queue = [];
  /** By id, so two rows of the file about one stored item make one write. */
  const merging = new Map();
  for (const item of incoming) {
    const stored = storedById.get(item.id) || storedAlike.get(sameness(item));
    if (!stored) {
      queue.push(item);
      continue;
    }
    const merged = mergeImported(merging.get(stored.id) || stored, item);
    if (merged && !merging.has(stored.id)) merging.set(stored.id, merged);
    else {
      if (merged) merging.set(stored.id, merged);
      job.already += 1;
      job.done += 1;
    }
  }
  const merges = [...merging.values()];

  // Items are sent in batches rather than one request each. A few thousand
  // passwords was a few thousand round trips, which is minutes of waiting that
  // looks exactly like a hang from the options page. Encryption still happens
  // per item — each row carries its own IV — but the network no longer does.
  let next = 0;

  /** Send one batch, or its items one by one when the server refuses it whole. */
  const sendBatch = async (batch) => {
    const rows = [];
    for (const item of batch) {
      try {
        rows.push({ item, row: await encryptItem(userKey, item) });
      } catch (err) {
        job.failed += 1;
        job.failures.push({ name: item.name, reason: err.message });
        job.done += 1;
      }
    }
    if (rows.length === 0) return;

    const result = await createVaultItems(rows.map((r) => r.row));
    if (!result.refused) {
      if (result.failed) {
        job.failed += rows.length;
        job.failures.push(...rows.map(({ item }) => ({ name: item.name, reason: result.failed })));
      } else {
        job.imported += result.created;
        job.already += result.already;
      }
      job.done += rows.length;
      return;
    }

    for (const { item, row } of rows) {
      try {
        const created = await createVaultItem(row);
        if (created?.conflict) job.already += 1;
        else if (created) job.imported += 1;
        else {
          job.failed += 1;
          job.failures.push({ name: item.name, reason: 'Server rejected the item' });
        }
      } catch (err) {
        job.failed += 1;
        job.failures.push({ name: item.name, reason: err.message });
      }
      job.done += 1;
    }
  };

  const worker = async () => {
    for (;;) {
      const start = next;
      if (start >= queue.length) return;
      next = start + IMPORT_BATCH_SIZE;
      await sendBatch(queue.slice(start, start + IMPORT_BATCH_SIZE));
    }
  };

  const mergeWorker = async () => {
    for (let item = merges.shift(); item; item = merges.shift()) {
      const res = await saveItem(item);
      if (res.success) job.updated += 1;
      else {
        job.failed += 1;
        job.failures.push({ name: item.name, reason: res.error });
      }
      job.done += 1;
    }
  };

  const work = queue.length + merges.length;
  const run = Promise.all([
    ...Array.from({ length: Math.min(IMPORT_CONCURRENCY, queue.length) }, worker),
    ...Array.from({ length: Math.min(IMPORT_CONCURRENCY, merges.length) }, mergeWorker),
  ])
    .catch((err) => {
      job.error = err.message;
    })
    .finally(() => {
      job.running = false;
      invalidateItemCache();
    });

  // Awaited only so a caller that wants the old blocking behaviour -- the tests,
  // and a small CSV where waiting is nicer than polling -- still gets a result.
  if (work <= IMPORT_CONCURRENCY * 4) {
    await run;
    return {
      success: true,
      imported: job.imported,
      already: job.already,
      updated: job.updated,
      failures: job.failures,
      finished: true,
    };
  }

  return { success: true, started: true, total: job.total };
}

/**
 * Register the listeners the vault needs. Called synchronously at top level, so
 * the alarm handler exists before any alarm can fire.
 */
export function initVaultSession() {
  hardenSessionStorage().catch(() => {});
}

export { ITEM_TYPE, ITEM_TYPE_NAME };

/* ---------- sync-source tokens (seal v2) ----------
   GitHub / Dropbox / Google Drive tokens are sealed on the server to a "sync
   key" whose private half is encrypted under this vault's user key, so only
   this unlocked extension can open them. Registering the key also seals any
   token the server still held in plaintext. */

async function fetchSyncKey() {
  const res = await apiRequest('/api/sync-key', { method: 'GET' });
  if (!res.ok) return null;
  return res.json();
}

/** Vault unlocked: make sure the account has a sync key (creates one once). */
export async function ensureSyncKey() {
  const userKey = await getSessionKey();
  if (!userKey) return { registered: false, reason: 'locked' };
  const state = await fetchSyncKey();
  if (!state) return { registered: false, reason: 'offline' };
  if (state.key) return { registered: true };
  const record = await createSyncKey(userKey, state.userId);
  const res = await apiRequest('/api/sync-key', { method: 'POST', body: JSON.stringify(record) });
  return { registered: res.ok };
}

/**
 * The provider tokens for one bookmark sync, opened locally, or null when the
 * vault is locked (the server then skips the external providers and says so).
 * Sent only in the sync request body; never stored.
 */
export async function sourceTokensForSync() {
  const userKey = await getSessionKey();
  if (!userKey) return null;
  const state = await fetchSyncKey();
  if (!state?.key) return null;
  const priv = await openSyncPrivateKey(userKey, state.key, state.userId);
  const out = {};
  for (const src of state.sources ?? []) {
    const entry = {};
    for (const field of ['access_token', 'refresh_token']) {
      if (isSealedToken(src[field])) {
        try {
          entry[field] = await openSealedToken(priv, src[field], state.userId, field);
        } catch {
          // A token sealed to an older key: the provider needs reconnecting.
        }
      }
    }
    if (entry.access_token) out[src.provider] = entry;
  }
  return out;
}
