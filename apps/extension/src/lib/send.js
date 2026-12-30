/** Talk to the background from one of our own pages. */

export function getExtApi() {
  if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) return chrome;
  if (typeof browser !== 'undefined' && browser.runtime?.sendMessage) return browser;
  return null;
}

/**
 * Send a message and resolve with the answer, never rejecting: a background
 * that was asleep or restarting is an answer of `{ success: false }`.
 */
export async function sendMessage(message) {
  const api = getExtApi();
  if (!api) return { success: false, error: 'Extension API unavailable' };
  try {
    return (await api.runtime.sendMessage(message)) || { success: false, error: 'No answer' };
  } catch (err) {
    return { success: false, error: err?.message || 'No answer' };
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Whether the vault is open, asked again when the question itself fails.
 * "Could not ask" must never be taken for "locked": that puts a password form
 * in front of someone whose vault is open.
 */
export async function askVaultStatus() {
  let res;
  for (const pause of [0, 150, 500]) {
    if (pause) await wait(pause);
    res = await sendMessage({ type: 'VAULT_STATUS' });
    if (res.success) break;
  }
  return res;
}
