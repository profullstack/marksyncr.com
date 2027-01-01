/**
 * What the popup shows of the vault: finding items, and the row for each.
 *
 * Runs in the background, next to the decrypted items. The popup used to be
 * handed the whole vault and search it there; with thousands of items that was
 * most of the wait. It now asks for a page of rows, and a row holds no secret:
 * the password, number or key is fetched for one item when it is asked for.
 */

/** Search across the fields a person would actually search by. */
export function filterItems(items, query) {
  const q = String(query || '')
    .trim()
    .toLowerCase();
  if (!q) return items;

  return items.filter((item) => {
    const haystack = [
      item.name,
      item.notes,
      item.folder,
      item.login?.username,
      ...(item.login?.uris || []).map((entry) => entry?.uri ?? entry),
      // A login that is only a passkey has its account name in there.
      ...(item.login?.fido2Credentials || []).flatMap((passkey) => [
        passkey.userName,
        passkey.userDisplayName,
        passkey.rpId,
      ]),
      item.identity?.email,
      item.identity?.firstName,
      item.identity?.lastName,
      item.card?.cardholderName,
      item.card?.brand,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

/** Whether the item asks for the vault password again before it is opened. */
export const needsReprompt = (item) => item?.reprompt === 1;

/** One line of the list. Everything here may be on screen; none of it is secret. */
export function rowOf(item) {
  const number = String(item.card?.number || '').replace(/\D/g, '');
  const name = [item.identity?.firstName, item.identity?.lastName].filter(Boolean).join(' ');
  return {
    id: item.id,
    type: item.type,
    name: item.name || '',
    subtitle:
      item.login?.username ||
      item.login?.fido2Credentials?.find((passkey) => passkey.userName)?.userName ||
      item.identity?.email ||
      name ||
      (number.length >= 4 ? `•••• ${number.slice(-4)}` : '') ||
      item.account?.handle ||
      '',
    favorite: Boolean(item.favorite),
    folder: item.folder || '',
    reprompt: needsReprompt(item),
    passkey: Boolean(item.login?.fido2Credentials?.length),
    canCopyPassword: Boolean(item.login?.password),
    canCopyUsername: Boolean(item.login?.username),
    fillable:
      item.type === 'login'
        ? Boolean(item.login?.password || item.login?.username)
        : item.type === 'card'
          ? Boolean(item.card?.number)
          : item.type === 'identity',
  };
}

/** Every folder in use, in alphabetical order, with how many items are in it. */
export function foldersIn(items) {
  const counts = new Map();
  for (const item of items) {
    if (item.folder) counts.set(item.folder, (counts.get(item.folder) || 0) + 1);
  }
  return [...counts]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * One page of the list.
 *
 * @param {Object[]} items already sorted by name
 * @param {{ query?: string, type?: string, folder?: string, favorites?: boolean,
 *   offset?: number, limit?: number }} [ask]
 * @returns {{ rows: Object[], total: number }}
 */
export function pageOf(items, ask = {}) {
  let found = items;
  if (ask.type) found = found.filter((item) => item.type === ask.type);
  if (ask.folder) found = found.filter((item) => item.folder === ask.folder);
  if (ask.favorites) found = found.filter((item) => item.favorite);
  found = filterItems(found, ask.query);
  const offset = Math.max(0, Number(ask.offset) || 0);
  const limit = Math.min(500, Math.max(1, Number(ask.limit) || 100));
  return { rows: found.slice(offset, offset + limit).map(rowOf), total: found.length };
}
