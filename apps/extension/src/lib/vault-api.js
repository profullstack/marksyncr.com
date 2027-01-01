/**
 * Vault API client.
 *
 * Every payload crossing this boundary is already ciphertext — this module
 * never sees a plaintext item, a password, or a key. It reuses `apiRequest`
 * from api.js so vault calls get the same Bearer token and the same automatic
 * refresh as the rest of the extension.
 */

import { apiRequest } from './api.js';

/**
 * Fetch the caller's vault key material.
 * @returns {Promise<{exists: boolean, meta: Object|null}|null>} null on failure
 */
export async function fetchVaultMeta() {
  try {
    const response = await apiRequest('/api/vault/meta', { method: 'GET' });
    if (!response.ok) return null;
    return await response.json();
  } catch (err) {
    console.error('[MarkSyncr] Vault meta fetch failed:', err?.message);
    return null;
  }
}

/**
 * Create a vault, or re-wrap it after a password change.
 * @param {Object} meta
 * @returns {Promise<boolean>}
 */
export async function saveVaultMeta(meta) {
  try {
    const response = await apiRequest('/api/vault/meta', {
      method: 'POST',
      body: JSON.stringify(meta),
    });
    return response.ok;
  } catch (err) {
    console.error('[MarkSyncr] Vault meta save failed:', err?.message);
    return false;
  }
}

/**
 * List encrypted item rows.
 * @param {{ trash?: boolean, since?: string, onServerTime?: (iso: string) => void }} [options]
 *   `onServerTime` is told the server's own clock as the listing started, which
 *   is the only clock `since` can safely be measured against next time.
 * @returns {Promise<Object[]>} every row
 * @throws when any page could not be loaded
 */
export async function fetchVaultItems({ trash = false, since, onServerTime } = {}) {
  // The server caps one response at MAX_PAGE_SIZE (1000) and always has, so a
  // single request silently truncated any vault larger than that -- the items
  // were stored and simply never listed. Page until a short response says the
  // end has been reached.
  const PAGE = 1000;
  // Pages asked for at once after the first. One at a time, a vault of nine
  // thousand items was nine round trips end to end.
  const AT_ONCE = 3;

  const fetchPage = async (offset) => {
    const params = new URLSearchParams();
    if (trash) params.set('trash', '1');
    if (since) params.set('since', since);
    params.set('limit', String(PAGE));
    if (offset) params.set('offset', String(offset));

    // A page that did not arrive throws. It used to end the list there, so an
    // expired session or a server restarting looked like an empty vault.
    let response;
    try {
      response = await apiRequest(`/api/vault/items?${params.toString()}`, { method: 'GET' });
    } catch (err) {
      console.error('[MarkSyncr] Vault items fetch failed:', err?.message);
      throw new Error('Could not reach MarkSyncr. Check your connection.');
    }
    if (response.status === 401) throw new Error('You are signed out. Sign in to MarkSyncr again.');
    if (!response.ok) throw new Error(`MarkSyncr could not load your vault (${response.status}).`);
    if (!offset && onServerTime) {
      const at = Date.parse(response.headers?.get?.('date') || '');
      if (Number.isFinite(at)) onServerTime(new Date(at).toISOString());
    }
    return response.json();
  };

  const byId = new Map();
  const add = (page) => page.forEach((row) => byId.set(row.id, row));

  const first = await fetchPage(0);
  add(first.items || []);
  // Short page means the end. A full page from a server that does not yet
  // understand `offset` would repeat itself forever, so stop unless the
  // response says it pages.
  let more = (first.items || []).length >= PAGE && Boolean(first.paged);
  for (let offset = PAGE; more; offset += PAGE * AT_ONCE) {
    const pages = await Promise.all(
      Array.from({ length: AT_ONCE }, (_, i) => fetchPage(offset + i * PAGE))
    );
    pages.forEach((page) => add(page.items || []));
    more = pages.every((page) => (page.items || []).length >= PAGE);
  }
  return [...byId.values()];
}

/**
 * Create an item.
 *
 * A 409 means this id is already stored, which during an import is not a
 * failure: the item arrived on an earlier run. It is reported as
 * `{conflict: true}` so a re-run of an interrupted import can count it as
 * already-done rather than as an error — that is what makes re-running the
 * same file a safe way to resume.
 *
 * @param {{id: string, type: number, ciphertext: string, iv: string}} row
 * @returns {Promise<Object|{conflict: true}|null>} the created row, a conflict, or null
 */
/**
 * Create many items in one request.
 *
 * An import used to be one POST per item, so a few thousand passwords was a few
 * thousand round trips — minutes of waiting that looked indistinguishable from a
 * hang. The server takes a batch and reports how many were new.
 *
 * A batch the server will not take as a whole (one item in it is too large, or
 * the deployment predates batching) is `{ refused: true }`: send its items one
 * by one. Anything else that goes wrong is tried again before giving up, since
 * a busy server is no reason to send nine thousand items singly.
 *
 * @param {Array<Object>} rows
 * @returns {Promise<{created: number, already: number}|{refused: true}|{failed: string}>}
 */
export async function createVaultItems(rows) {
  let reason = 'Could not reach MarkSyncr';
  for (const pause of [0, 1000, 4000]) {
    if (pause) await new Promise((resolve) => setTimeout(resolve, pause));
    try {
      const response = await apiRequest('/api/vault/items', {
        method: 'POST',
        body: JSON.stringify({ items: rows }),
      });
      if ([400, 404, 405, 413].includes(response.status)) return { refused: true };
      if (response.status === 401) return { failed: 'You are signed out of MarkSyncr' };
      if (response.ok) {
        const data = await response.json();
        if (typeof data?.created !== 'number') return { refused: true };
        return { created: data.created, already: data.already ?? 0 };
      }
      reason = `MarkSyncr answered ${response.status}`;
    } catch (err) {
      console.error('[MarkSyncr] Vault bulk create failed:', err?.message);
    }
  }
  return { failed: reason };
}

export async function createVaultItem(row) {
  try {
    const response = await apiRequest('/api/vault/items', {
      method: 'POST',
      body: JSON.stringify(row),
    });
    if (response.status === 409) return { conflict: true };
    if (!response.ok) return null;
    const data = await response.json();
    return data.item || null;
  } catch (err) {
    console.error('[MarkSyncr] Vault item create failed:', err?.message);
    return null;
  }
}

/**
 * Replace an item's ciphertext.
 *
 * A 409 means another device wrote first. That is surfaced as `{conflict: true}`
 * rather than an error, because the caller has to do something different about
 * it — reload and merge, not retry.
 *
 * @param {string} id
 * @param {{type: number, ciphertext: string, iv: string, revision: number}} row
 * @returns {Promise<Object|{conflict: true}|null>}
 */
export async function updateVaultItem(id, row) {
  try {
    const response = await apiRequest(`/api/vault/items/${id}`, {
      method: 'PUT',
      body: JSON.stringify(row),
    });
    if (response.status === 409) return { conflict: true };
    if (!response.ok) return null;
    const data = await response.json();
    return data.item || null;
  } catch (err) {
    console.error('[MarkSyncr] Vault item update failed:', err?.message);
    return null;
  }
}

/**
 * Move an item to the trash, or restore it.
 * @param {string} id
 * @param {'trash'|'restore'} action
 * @returns {Promise<boolean>}
 */
export async function patchVaultItem(id, action) {
  try {
    const response = await apiRequest(`/api/vault/items/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ action }),
    });
    return response.ok;
  } catch (err) {
    console.error(`[MarkSyncr] Vault item ${action} failed:`, err?.message);
    return false;
  }
}

/**
 * Delete an item permanently.
 * @param {string} id
 * @returns {Promise<boolean>}
 */
export async function deleteVaultItem(id) {
  try {
    const response = await apiRequest(`/api/vault/items/${id}`, { method: 'DELETE' });
    return response.ok;
  } catch (err) {
    console.error('[MarkSyncr] Vault item delete failed:', err?.message);
    return false;
  }
}
