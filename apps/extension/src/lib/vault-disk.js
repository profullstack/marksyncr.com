/**
 * The vault's copy on this device.
 *
 * One record, in IndexedDB: the whole vault as a single ciphertext, sealed
 * under the vault's own key, plus the key material the server hands out
 * (itself only openable with the vault password). Nothing readable is stored,
 * which is the same deal as the server's copy. The key is never here; it is in
 * session storage while the vault is unlocked and nowhere once it is not.
 *
 * It exists for speed and for being offline. A vault of nine thousand logins
 * is nine requests and nine thousand decryptions from the server, and one read
 * and one decryption from here.
 *
 * Every function degrades to "nothing stored": a browser without IndexedDB, or
 * one whose disk is full, has a slower vault and not a broken one.
 */

const DB = 'marksyncr-vault';
const STORE = 'copy';

function run(mode, work) {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      resolve(undefined);
      return;
    }
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(STORE, mode);
      const request = work(tx.objectStore(STORE));
      const finish = (settle, value) => {
        db.close();
        settle(value);
      };
      tx.oncomplete = () => finish(resolve, request?.result);
      tx.onerror = () => finish(reject, tx.error);
      tx.onabort = () => finish(reject, tx.error);
    };
  });
}

async function quietly(mode, work) {
  try {
    return await run(mode, work);
  } catch (err) {
    console.warn('[MarkSyncr] Local vault copy unavailable:', err?.message);
    return undefined;
  }
}

/** @returns {Promise<{ iv: Uint8Array, ciphertext: Uint8Array }|undefined>} */
export const readVaultCopy = () => quietly('readonly', (store) => store.get('vault'));

/** @param {{ iv: Uint8Array, ciphertext: Uint8Array }} sealed */
export const writeVaultCopy = (sealed) => quietly('readwrite', (store) => store.put(sealed, 'vault'));

/** The key material last fetched, for unlocking while the server is away. */
export const readVaultMeta = () => quietly('readonly', (store) => store.get('meta'));
export const writeVaultMeta = (meta) => quietly('readwrite', (store) => store.put(meta, 'meta'));

/** Signing out leaves nothing of the vault on the device. */
export const clearVaultDisk = () => quietly('readwrite', (store) => store.clear());
