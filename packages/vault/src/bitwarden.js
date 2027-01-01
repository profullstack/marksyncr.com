/**
 * Bitwarden JSON import.
 *
 * Bitwarden's export button gives JSON by default, and JSON is the only one of
 * its formats that keeps TOTP seeds, password history, URI match rules and the
 * whole of a card or identity. Its CSV drops all of that, so "export as CSV
 * instead" is a lossy workaround rather than an answer.
 *
 * Until this existed, `detectImportKind` sent every JSON file to the OpenCreds
 * reader, so a Bitwarden export came back as "neither an OpenCreds database nor
 * a CSV export" and there was nothing a person could do about it in the UI.
 */
import { createItem, MAX_HISTORY_ENTRIES } from './items.js';
import { normalizePasskey } from './passkey.js';
import {
  isBitwardenProtectedExport,
  isBitwardenAccountExport,
  openBitwardenProtectedExport,
} from './bitwarden-crypto.js';

/** Bitwarden's numeric item types. */
const BW_TYPE = Object.freeze({ LOGIN: 1, NOTE: 2, CARD: 3, IDENTITY: 4, SSH_KEY: 5 });

/** Bitwarden's numeric custom-field types, in the OpenCreds vocabulary. */
const BW_FIELD_KIND = Object.freeze({ 0: 'text', 1: 'hidden', 2: 'boolean', 3: 'linked' });

/**
 * What an account-restricted export gets told. It is encrypted to a key that
 * never leaves Bitwarden, so there is no password that would open it here.
 */
export const BITWARDEN_ACCOUNT_EXPORT_MESSAGE =
  'This export is encrypted to your Bitwarden account, so only Bitwarden can open it. Export again and choose "Password protected" as the export type, or the plain .json format.';

/** Bitwarden's numeric URI match rules. null means domain, its own default. */
const BW_URI_MATCH = Object.freeze({
  0: 'domain',
  1: 'host',
  2: 'startsWith',
  3: 'exact',
  4: 'regex',
  5: 'never',
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Does this parsed JSON look like a Bitwarden export?
 *
 * Narrow on purpose: an `items` array plus a `folders` or `collections` array or
 * the `encrypted` flag. An OpenCreds database has none of those at its top
 * level, so the two can never be taken for one another. A password-protected
 * export has no `items` at all and is recognised separately
 * ({@link isBitwardenProtectedExport}).
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isBitwardenExport(value) {
  if (!value || typeof value !== 'object') return false;
  if (!Array.isArray(value.items)) return false;
  // An organisation export carries `collections` where a personal one has
  // `folders`.
  return (
    Array.isArray(value.folders) ||
    Array.isArray(value.collections) ||
    typeof value.encrypted === 'boolean'
  );
}

function str(value) {
  if (typeof value === 'string') return value;
  return value === null || value === undefined ? '' : String(value);
}

/** Best-effort hostname, to name a login whose export had no title. */
function hostOf(uri) {
  if (!uri) return '';
  try {
    return new URL(uri).hostname.replace(/^www\./, '');
  } catch {
    return uri;
  }
}

function bitwardenUris(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      if (entry) out.push({ uri: entry, match: 'domain' });
      continue;
    }
    const uri = str(entry?.uri);
    if (!uri) continue;
    // Flattening every rule to "domain" would quietly widen a login pinned to
    // an exact URL, which is a security change rather than a cosmetic one.
    const raw_match = entry?.match;
    const match =
      raw_match === null || raw_match === undefined
        ? 'domain'
        : BW_URI_MATCH[Number(raw_match)] || 'domain';
    out.push({ uri, match });
  }
  return out;
}

/** Bitwarden's password history, newest first, capped at the schema's limit. */
function bitwardenHistory(raw, fallbackDate = '') {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    const password = str(entry?.password);
    if (!password) continue;
    // An entry with no date of its own takes the item's: an empty string is
    // not a timestamp, and shows up as "Invalid Date" wherever it is printed.
    out.push({ password, changedAt: str(entry?.lastUsedDate) || fallbackDate });
  }
  out.sort((a, b) => (a.changedAt < b.changedAt ? 1 : a.changedAt > b.changedAt ? -1 : 0));
  return out.slice(0, MAX_HISTORY_ENTRIES);
}

/**
 * Custom fields, in the OpenCreds shape (section 3.3 of the specification).
 *
 * These are where people keep security answers, PINs and recovery codes, and
 * the importer used to drop them without a word: a field with no column in the
 * item editor was treated as a field that did not exist.
 */
function bitwardenFields(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const name = str(entry.name);
    const value = str(entry.value);
    if (!name && !value) continue;
    const type = BW_FIELD_KIND[Number(entry.type)] || 'text';
    out.push({
      name,
      value,
      type,
      ...(type === 'hidden' ? { hidden: true } : {}),
      // A linked field has no value of its own: what it points at is its id.
      ...(type === 'linked' && entry.linkedId != null ? { linkedId: entry.linkedId } : {}),
    });
  }
  return out;
}

/** An empty tally of what an export held. */
function emptySummary() {
  return {
    total: 0,
    byType: { login: 0, card: 0, identity: 0, note: 0, key: 0 },
    /** Items that sat in a Bitwarden folder or collection. Its name is kept. */
    inFolders: 0,
    folderCount: 0,
    /** Logins that came with a passkey this vault can use. */
    passkeys: 0,
    /** Logins whose passkey could not be read (damaged, or an unknown key type). */
    passkeysSkipped: 0,
    /** Items with file attachments, which a JSON export never contains. */
    attachments: 0,
    customFields: 0,
    totp: 0,
    /** Items that ask for the master password again before being shown or filled. */
    reprompt: 0,
  };
}

/**
 * Read a Bitwarden JSON export that is not encrypted.
 *
 * An encrypted export is refused rather than half-read: its items are opaque
 * strings, so a best-effort parse would store ciphertext as if it were a
 * password and leave a vault full of entries that never decrypt. Use
 * {@link parseBitwardenExport} to open a password-protected one.
 *
 * A folder is carried as its name, on the item. The vault stores items only,
 * so there is no folder row for an id to point at. An item in an organisation
 * can sit in several collections; it takes the first.
 *
 * @param {string} text
 * @returns {{ source: string|null, items: Array, folders: Array,
 *   skipped: Array<{row: number, reason: string}>, summary: Object }}
 */
export function parseBitwardenJson(text) {
  let parsed;
  try {
    // A BOM written as an escape, not as the character, to match the rest of
    // this package: a literal BOM is invisible in every editor and reads as a
    // corrupted file to the next person who opens it.
    parsed = JSON.parse(String(text || '').replace(/^\uFEFF/, ''));
  } catch {
    return {
      source: null,
      items: [],
      folders: [],
      skipped: [{ row: 0, reason: 'Not valid JSON' }],
      summary: emptySummary(),
    };
  }
  return parseBitwardenObject(parsed);
}

/** {@link parseBitwardenJson}, for a value that is already parsed. */
export function parseBitwardenObject(parsed) {
  const refuse = (source, reason) => ({
    source,
    items: [],
    folders: [],
    skipped: [{ row: 0, reason }],
    summary: emptySummary(),
  });

  if (isBitwardenProtectedExport(parsed)) {
    return refuse('bitwarden', 'This export is password protected. Enter its file password to open it.');
  }
  if (isBitwardenAccountExport(parsed)) return refuse('bitwarden', BITWARDEN_ACCOUNT_EXPORT_MESSAGE);
  if (!isBitwardenExport(parsed)) return refuse(null, 'Not a Bitwarden export');

  const items = [];
  const skipped = [];
  const summary = emptySummary();

  const groups = Array.isArray(parsed.folders)
    ? parsed.folders
    : Array.isArray(parsed.collections)
      ? parsed.collections
      : [];
  const usedGroups = new Set();
  const groupNames = new Map(groups.map((group) => [str(group?.id), str(group?.name).trim()]));

  parsed.items.forEach((raw, index) => {
    const row = index + 1;
    if (!raw || typeof raw !== 'object') {
      skipped.push({ row, reason: 'Not an object' });
      return;
    }

    // Bitwarden ids are already UUIDs, so keeping them makes a re-import
    // idempotent: the same file twice reports its items as already present
    // rather than duplicating the vault. createItem mints its own id and drops
    // any passed in, so it is applied after construction.
    const id = str(raw.id);
    // creationDate/revisionDate are the only record of when a password was
    // rotated. Restamping them to "now" on import destroys that permanently.
    const createdAt = str(raw.creationDate);
    const updatedAt = str(raw.revisionDate);
    const fields = bitwardenFields(raw.fields);

    const common = {
      name: str(raw.name),
      notes: str(raw.notes),
      favorite: raw.favorite === true,
      folderId: null,
    };
    if (createdAt) common.createdAt = createdAt;
    if (updatedAt) common.updatedAt = updatedAt;
    if (fields.length > 0) common.fields = fields;
    // Bitwarden's "ask for the master password again before showing this".
    if (Number(raw.reprompt) === 1) common.reprompt = 1;

    const groupIds = [
      str(raw.folderId),
      ...(Array.isArray(raw.collectionIds) ? raw.collectionIds.map(str) : []),
    ].filter(Boolean);
    const folder = groupIds.map((groupId) => groupNames.get(groupId)).find(Boolean);
    if (folder) common.folder = folder;

    const type = Number(raw.type);
    try {
      let item;

      if (type === BW_TYPE.CARD) {
        const card = raw.card || {};
        item = createItem('card', {
          ...common,
          card: {
            cardholderName: str(card.cardholderName),
            brand: str(card.brand),
            number: str(card.number),
            expMonth: str(card.expMonth),
            expYear: str(card.expYear),
            code: str(card.code),
          },
        });
      } else if (type === BW_TYPE.IDENTITY) {
        const identity = raw.identity || {};
        item = createItem('identity', {
          ...common,
          identity: {
            title: str(identity.title),
            firstName: str(identity.firstName),
            middleName: str(identity.middleName),
            lastName: str(identity.lastName),
            username: str(identity.username),
            company: str(identity.company),
            email: str(identity.email),
            phone: str(identity.phone),
            address1: str(identity.address1),
            address2: str(identity.address2),
            address3: str(identity.address3),
            city: str(identity.city),
            state: str(identity.state),
            postalCode: str(identity.postalCode),
            country: str(identity.country),
            ssn: str(identity.ssn),
            passportNumber: str(identity.passportNumber),
            licenseNumber: str(identity.licenseNumber),
          },
        });
      } else if (type === BW_TYPE.NOTE) {
        item = createItem('note', common);
      } else if (type === BW_TYPE.SSH_KEY) {
        const sshKey = raw.sshKey || {};
        const privateKey = str(sshKey.privateKey);
        if (!privateKey.trim()) {
          // Bitwarden itself refuses an SSH key item with no private key.
          skipped.push({ row, reason: 'SSH key item with no private key' });
          return;
        }
        item = createItem('key', {
          ...common,
          key: {
            keyType: 'ssh',
            privateKey,
            publicKey: str(sshKey.publicKey),
            fingerprint: str(sshKey.keyFingerprint),
          },
        });
      } else if (type === BW_TYPE.LOGIN) {
        const login = raw.login || {};
        const uris = bitwardenUris(login.uris);
        const history = bitwardenHistory(raw.passwordHistory, updatedAt || createdAt);
        const rawPasskeys = Array.isArray(login.fido2Credentials) ? login.fido2Credentials : [];
        const passkeys = rawPasskeys.map(normalizePasskey).filter(Boolean);
        item = createItem('login', {
          ...common,
          name: common.name || hostOf(uris[0]?.uri || ''),
          ...(history.length > 0 ? { history } : {}),
          login: {
            username: str(login.username),
            password: str(login.password),
            totp: str(login.totp),
            uris,
            ...(passkeys.length > 0 ? { fido2Credentials: passkeys } : {}),
          },
        });
        if (passkeys.length > 0) summary.passkeys += 1;
        if (passkeys.length < rawPasskeys.length) summary.passkeysSkipped += 1;
        if (item.login.totp) summary.totp += 1;
      } else {
        skipped.push({ row, reason: `Unknown Bitwarden item type ${str(raw.type)}` });
        return;
      }

      if (UUID_RE.test(id)) item.id = id;
      items.push(item);

      summary.total += 1;
      summary.byType[item.type] = (summary.byType[item.type] || 0) + 1;
      summary.customFields += fields.length;
      if (item.reprompt === 1) summary.reprompt += 1;
      if (Array.isArray(raw.attachments) && raw.attachments.length > 0) summary.attachments += 1;
      if (groupIds.length > 0) {
        summary.inFolders += 1;
        for (const groupId of groupIds) usedGroups.add(groupId);
      }
    } catch (err) {
      skipped.push({ row, reason: err.message });
    }
  });

  summary.folderCount = groups.filter((group) => usedGroups.has(str(group?.id))).length;
  return { source: 'bitwarden', items, folders: [], skipped, summary };
}

/**
 * Which of Bitwarden's three JSON exports this is.
 * @param {string} text
 * @returns {'plain'|'protected'|'account'|null} null when it is not a Bitwarden export
 */
export function bitwardenExportKind(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text || '').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  if (isBitwardenProtectedExport(parsed)) return 'protected';
  if (isBitwardenAccountExport(parsed)) return 'account';
  if (isBitwardenExport(parsed)) return 'plain';
  return null;
}

/**
 * Read any Bitwarden JSON export, opening a password-protected one first.
 *
 * Resolves with the same shape as {@link parseBitwardenJson}. Rejects when the
 * file password is wrong or missing, or the file was damaged; in each of those
 * cases nothing was read out of it. Nothing here touches the network.
 *
 * @param {string} text
 * @param {{ password?: string, onProgress?: (fraction: number) => void }} [options]
 */
export async function parseBitwardenExport(text, options = {}) {
  let parsed;
  try {
    parsed = JSON.parse(String(text || '').replace(/^\uFEFF/, ''));
  } catch {
    return parseBitwardenJson(text);
  }
  if (!isBitwardenProtectedExport(parsed)) return parseBitwardenObject(parsed);

  const clear = await openBitwardenProtectedExport(parsed, options.password, {
    onProgress: options.onProgress,
  });
  let inner;
  try {
    inner = JSON.parse(clear);
  } catch {
    throw new Error('The export opened, but what was inside is not a Bitwarden export');
  }
  // A protected export wrapping another encrypted export is not something
  // Bitwarden writes. Refuse it rather than recurse on attacker-shaped input.
  if (isBitwardenProtectedExport(inner)) {
    throw new Error('The export opened, but what was inside is not a Bitwarden export');
  }
  const result = parseBitwardenObject(inner);
  return { ...result, protected: true };
}
