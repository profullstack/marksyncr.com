/**
 * Taking a vault somewhere else: Bitwarden's JSON, and a CSV of logins.
 *
 * Both are plain text with every secret readable, which is what other password
 * managers import. The encrypted way to keep a copy is an OpenCreds database
 * (./opencreds.js).
 */

const BW_TYPE = Object.freeze({ login: 1, note: 2, card: 3, identity: 4, key: 5 });
const BW_FIELD = Object.freeze({ text: 0, hidden: 1, boolean: 2, linked: 3 });
const BW_MATCH = Object.freeze({
  domain: null,
  host: 1,
  startsWith: 2,
  exact: 3,
  regex: 4,
  never: 5,
});

const orNull = (value) => (value === undefined || value === '' ? null : value);

/** Name every folder in use, giving each an id the items can point at. */
function foldersOf(items) {
  const ids = new Map();
  for (const item of items) {
    if (item.folder && !ids.has(item.folder)) ids.set(item.folder, globalThis.crypto.randomUUID());
  }
  return ids;
}

/** Items Bitwarden has no type for keep their values as custom fields on a note. */
function groupAsFields(group) {
  return Object.entries(group || {})
    .map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : value])
    .filter(([, value]) => value)
    .map(([name, value]) => ({
      name,
      value: String(value),
      type: /token|secret|value|private|passphrase/i.test(name) ? 1 : 0,
      linkedId: null,
    }));
}

/**
 * The vault as an unencrypted Bitwarden JSON export.
 * @param {Object[]} items
 * @returns {Object}
 */
export function exportBitwardenJson(items) {
  const folders = foldersOf(items);
  return {
    encrypted: false,
    folders: [...folders].map(([name, id]) => ({ id, name })),
    items: items.map((item) => {
      const sshKey = item.type === 'key' && item.key?.privateKey && item.key?.keyType === 'ssh';
      const type = sshKey ? BW_TYPE.key : BW_TYPE[item.type === 'key' ? 'note' : item.type];
      const fields = (item.fields || []).map((field) => ({
        name: field.name,
        value: field.value,
        type: BW_FIELD[field.type] ?? 0,
        linkedId: field.linkedId ?? null,
      }));
      const out = {
        id: item.id,
        organizationId: null,
        folderId: folders.get(item.folder) ?? null,
        type: type ?? BW_TYPE.note,
        reprompt: item.reprompt === 1 ? 1 : 0,
        name: item.name || '',
        notes: orNull(item.notes),
        favorite: Boolean(item.favorite),
        creationDate: item.createdAt,
        revisionDate: item.updatedAt,
        passwordHistory: (item.history || []).map((entry) => ({
          password: entry.password,
          lastUsedDate: entry.changedAt || item.updatedAt,
        })),
        collectionIds: null,
      };
      if (item.type === 'login') {
        out.login = {
          uris: (item.login?.uris || []).map((entry) => ({
            uri: entry.uri ?? entry,
            match: BW_MATCH[entry.match] ?? null,
          })),
          fido2Credentials: item.login?.fido2Credentials || [],
          username: orNull(item.login?.username),
          password: orNull(item.login?.password),
          totp: orNull(item.login?.totp),
        };
      } else if (item.type === 'card') out.card = { ...item.card };
      else if (item.type === 'identity') out.identity = { ...item.identity };
      else if (sshKey) {
        out.sshKey = {
          privateKey: item.key.privateKey,
          publicKey: item.key.publicKey || '',
          keyFingerprint: item.key.fingerprint || '',
        };
      } else {
        out.secureNote = { type: 0 };
        fields.push(...groupAsFields(item[item.type]));
      }
      if (fields.length > 0) out.fields = fields;
      return out;
    }),
  };
}

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * The logins and notes as Bitwarden's CSV. Cards, identities, keys and
 * passkeys have no place in that format; `left` says how many were not written.
 * @param {Object[]} items
 * @returns {{ csv: string, written: number, left: number }}
 */
export function exportCsv(items) {
  const header =
    'folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp';
  const rows = items
    .filter((item) => item.type === 'login' || item.type === 'note')
    .map((item) =>
      [
        item.folder,
        item.favorite ? 1 : '',
        item.type,
        item.name,
        item.notes,
        (item.fields || []).map((field) => `${field.name}: ${field.value}`).join('\n'),
        item.reprompt === 1 ? 1 : 0,
        (item.login?.uris || []).map((entry) => entry.uri ?? entry).join(','),
        item.login?.username,
        item.login?.password,
        item.login?.totp,
      ]
        .map(csvCell)
        .join(',')
    );
  return {
    csv: `${[header, ...rows].join('\r\n')}\r\n`,
    written: rows.length,
    left: items.length - rows.length,
  };
}
