/**
 * Importing straight from a Bitwarden account, with no export file.
 *
 * One browser extension cannot read another's storage, so "take it from the
 * Bitwarden extension" means signing in to the account behind it, the way any
 * Bitwarden client does, and reading the vault from there: prelogin for the key
 * derivation settings, a token, one sync, and everything is decrypted here.
 * Unlike a file, nothing is ever written to disk in the clear.
 *
 * The master password does not leave this module. Bitwarden is sent what its
 * own clients send, a hash made from it; MarkSyncr is sent nothing at all.
 * Tokens and keys live in the closure {@link openBitwardenAccount} returns and
 * go when it does.
 *
 * Shapes were taken from Bitwarden's published CLI (2026.11). Accounts that
 * have no master password (SSO, trusted devices), or whose keys use Bitwarden's
 * newer encryption, are told to use an export file instead.
 */

import {
  pbkdf2,
  toBase64,
  fromBase64,
  utf8Encode,
  utf8Decode,
  timingSafeEqual,
  KEY_BYTES,
} from './primitives.js';
import {
  bitwardenKdfConfig,
  deriveBitwardenKeyMaterial,
  parseBitwardenEncString,
  stretchBitwardenKey,
  BitwardenMacError,
} from './bitwarden-crypto.js';
import { parseBitwardenObject } from './bitwarden.js';

/** Bitwarden's two clouds. An account lives in exactly one of them. */
export const BITWARDEN_SERVERS = Object.freeze({
  us: Object.freeze({
    label: 'bitwarden.com',
    identity: 'https://identity.bitwarden.com',
    api: 'https://api.bitwarden.com',
  }),
  eu: Object.freeze({
    label: 'bitwarden.eu',
    identity: 'https://identity.bitwarden.eu',
    api: 'https://api.bitwarden.eu',
  }),
});

/** Two-step methods whose answer is a code a person can type here. */
const CODE_PROVIDERS = Object.freeze({ 0: 'authenticator', 3: 'yubikey', 1: 'email' });

const CLIENT = Object.freeze({
  // The API accepts only its own client ids; the device name says who this is.
  id: 'cli',
  deviceType: '25',
  deviceName: 'MarkSyncr import',
  // The server leaves out item types a client this old would not know.
  version: '2026.11.0',
});

const REQUEST_TIMEOUT_MS = 60_000;
const USE_A_FILE = 'Use an export file instead (below).';
const NEW_DEVICE = 'new device verification required';

/** An error whose message is meant for the person importing. */
export class BitwardenAccountError extends Error {
  constructor(message, code = 'failed') {
    super(message);
    this.name = 'BitwardenAccountError';
    this.code = code;
  }
}

/** Response keys arrive as `Key`, `key` or `access_token` depending on the server. */
function normalizeKeys(value) {
  if (Array.isArray(value)) return value.map(normalizeKeys);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key.charAt(0).toLowerCase() + key.slice(1),
      normalizeKeys(inner),
    ])
  );
}

/* ------------------------------------------------------------------- keys */

/**
 * A Bitwarden key pair ready for use. Imported once: a vault of thousands of
 * items is tens of thousands of fields under the same key.
 */
async function importKeys(encKey, macKey) {
  const { subtle } = globalThis.crypto;
  const [aes, mac] = await Promise.all([
    subtle.importKey('raw', encKey, { name: 'AES-CBC' }, false, ['decrypt']),
    subtle.importKey('raw', macKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
  ]);
  return { aes, mac };
}

/** Split 64 bytes into an encryption and a MAC key. */
function keysFrom(bytes) {
  if (bytes.length !== 64) {
    throw new BitwardenAccountError(
      `This account uses a kind of encryption MarkSyncr cannot open yet. ${USE_A_FILE}`,
      'unsupported'
    );
  }
  return importKeys(bytes.slice(0, 32), bytes.slice(32));
}

/** Open one EncString to bytes. The MAC is checked before anything is decrypted. */
async function openBytes(value, keys) {
  const { iv, ciphertext, mac } = parseBitwardenEncString(value);
  const signed = new Uint8Array(iv.length + ciphertext.length);
  signed.set(iv, 0);
  signed.set(ciphertext, iv.length);
  const { subtle } = globalThis.crypto;
  const expected = new Uint8Array(await subtle.sign('HMAC', keys.mac, signed));
  if (!timingSafeEqual(expected, mac)) throw new BitwardenMacError();
  return new Uint8Array(await subtle.decrypt({ name: 'AES-CBC', iv }, keys.aes, ciphertext));
}

const ENC_STRING = /^\d+\.[A-Za-z0-9+/=_-]+(\|[A-Za-z0-9+/=_-]+)*$/;

/** A copy of `value` with every encrypted string in it opened. */
async function openDeep(value, keys) {
  if (typeof value === 'string') {
    return ENC_STRING.test(value) ? utf8Decode(await openBytes(value, keys)) : value;
  }
  if (Array.isArray(value)) return Promise.all(value.map((inner) => openDeep(inner, keys)));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    await Promise.all(
      Object.entries(value)
        // Bitwarden's own check on the address, of no use here.
        .filter(([key]) => key !== 'uriChecksum')
        .map(async ([key, inner]) => [key, await openDeep(inner, keys)])
    )
  );
}

/** An organisation's key, wrapped to the account's RSA key. */
async function openOrgKey(wrapped, rsaKeys) {
  const [type, body] = String(wrapped).split('.');
  // 3 and 5 are OAEP with SHA-256, 4 and 6 with SHA-1; 5 and 6 append a MAC.
  const rsa = type === '3' || type === '5' ? rsaKeys.sha256 : rsaKeys.sha1;
  if (!['3', '4', '5', '6'].includes(type)) throw new Error('Unknown key type');
  const sealed = fromBase64(body.split('|')[0]);
  const bytes = await globalThis.crypto.subtle.decrypt({ name: 'RSA-OAEP' }, rsa, sealed);
  return keysFrom(new Uint8Array(bytes));
}

async function importRsa(pkcs8) {
  const load = (hash) =>
    globalThis.crypto.subtle.importKey('pkcs8', pkcs8, { name: 'RSA-OAEP', hash }, false, [
      'decrypt',
    ]);
  const [sha1, sha256] = await Promise.all([load('SHA-1'), load('SHA-256')]);
  return { sha1, sha256 };
}

/* -------------------------------------------------------------- the vault */

/**
 * Turn a sync response into what an unencrypted export holds, then into items.
 *
 * One item that will not open is left out and reported; it does not take the
 * rest with it.
 *
 * @param {Object} sync
 * @param {{ aes: CryptoKey, mac: CryptoKey }} userKeys
 * @param {(fraction: number) => void} [onProgress]
 */
async function openSync(sync, userKeys, onProgress) {
  const { profile = {}, folders = [], collections = [], ciphers = [] } = sync;

  const orgKeys = new Map();
  const wrappedPrivateKey =
    profile.privateKey || profile.accountKeys?.publicKeyEncryptionKeyPair?.wrappedPrivateKey;
  const organizations = (profile.organizations || []).filter((org) => org.key);
  if (organizations.length && wrappedPrivateKey) {
    const rsa = await openBytes(wrappedPrivateKey, userKeys).then(importRsa).catch(() => null);
    for (const org of rsa ? organizations : []) {
      const keys = await openOrgKey(org.key, rsa).catch(() => null);
      if (keys) orgKeys.set(org.id, keys);
    }
  }

  const named = async (groups, keysFor) => {
    const out = [];
    for (const group of groups) {
      const keys = keysFor(group);
      const name = keys && (await openDeep(group.name, keys).catch(() => null));
      if (name) out.push({ id: group.id, name });
    }
    return out;
  };
  const groups = [
    ...(await named(folders, () => userKeys)),
    ...(await named(collections, (group) => orgKeys.get(group.organizationId))),
  ];

  // What is in Bitwarden's trash stays there.
  const wanted = ciphers.filter((cipher) => !cipher.deletedDate);
  const opened = [];
  const unreadable = [];
  let withheld = 0;
  const GROUP = 100;
  for (let start = 0; start < wanted.length; start += GROUP) {
    await Promise.all(
      wanted.slice(start, start + GROUP).map(async (cipher, offset) => {
        // `data` repeats the item in an older shape.
        const { data: _data, key, attachments, ...rest } = cipher;
        // An organisation can share a login without letting its password be seen.
        if (rest.viewPassword === false) {
          withheld += 1;
          return;
        }
        try {
          const outer = rest.organizationId ? orgKeys.get(rest.organizationId) : userKeys;
          if (!outer) throw new Error('No key for its organisation');
          const keys = key ? await keysFrom(await openBytes(key, outer)) : outer;
          const item = await openDeep(rest, keys);
          opened[start + offset] = { ...item, attachments };
        } catch {
          unreadable.push({ row: start + offset + 1, reason: 'Could not be decrypted' });
        }
      })
    );
    onProgress?.(Math.min(1, (start + GROUP) / wanted.length));
  }

  const result = parseBitwardenObject({
    encrypted: false,
    folders: groups,
    items: opened.filter(Boolean),
  });
  result.skipped.push(...unreadable);
  if (withheld) {
    result.skipped.push({
      row: 0,
      reason: `${withheld} shared by an organisation that hides the password`,
    });
  }
  return result;
}

/* ------------------------------------------------------------- the account */

/**
 * @typedef {{ status: 'ok' }
 *   | { status: 'two-factor', methods: string[] }
 *   | { status: 'device-code' }} SignInResult
 *   `two-factor` and `device-code` mean: ask for a code and call again with it.
 */

/**
 * Prepare to sign in to a Bitwarden account.
 *
 * @param {{ email: string, password: string, deviceId: string,
 *   server?: { identity: string, api: string }, fetch?: typeof fetch,
 *   onProgress?: (fraction: number) => void }} options
 *   `deviceId` is a UUID kept between imports, so Bitwarden emails its "new
 *   device" code once rather than every time.
 */
export function openBitwardenAccount(options) {
  const { password, deviceId, server = BITWARDEN_SERVERS.us, onProgress } = options;
  const request = options.fetch || globalThis.fetch.bind(globalThis);
  const email = String(options.email || '').trim().toLowerCase();
  if (!email || !password) {
    throw new BitwardenAccountError('Enter your Bitwarden email and master password.');
  }

  /** Derived once: it takes a second or more, and a code is asked for after it. */
  let derived = null;
  let token = null;

  async function call(url, init = {}) {
    let response;
    try {
      response = await request(url, {
        cache: 'no-store',
        credentials: 'omit',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ...init,
        headers: {
          Accept: 'application/json',
          'Device-Type': CLIENT.deviceType,
          'Bitwarden-Client-Name': CLIENT.id,
          'Bitwarden-Client-Version': CLIENT.version,
          ...init.headers,
        },
      });
    } catch {
      throw new BitwardenAccountError(
        'Could not reach Bitwarden. Check your connection and try again.',
        'offline'
      );
    }
    const text = await response.text();
    let body = null;
    try {
      body = text ? normalizeKeys(JSON.parse(text)) : null;
    } catch {
      /* an error page */
    }
    return { ok: response.ok, status: response.status, body };
  }

  const postJson = (url, body) =>
    call(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  async function derive() {
    if (derived) return derived;
    const { ok, body } = await postJson(`${server.identity}/accounts/prelogin`, { email });
    if (!ok || !body) {
      throw new BitwardenAccountError('Bitwarden did not answer. Try again in a minute.');
    }
    const config = bitwardenKdfConfig({
      kdfType: body.kdf,
      kdfIterations: body.kdfIterations,
      kdfMemory: body.kdfMemory,
      kdfParallelism: body.kdfParallelism,
    });
    if (!config) {
      throw new BitwardenAccountError(
        `This account uses key settings MarkSyncr cannot read. ${USE_A_FILE}`,
        'unsupported'
      );
    }
    const masterKey = await deriveBitwardenKeyMaterial(password, body.salt || email, config, {
      onProgress,
    });
    const hash = toBase64(await pbkdf2(masterKey, utf8Encode(password), 1, KEY_BYTES));
    derived = { masterKey, hash };
    return derived;
  }

  /**
   * Sign in, or find out which code is needed first.
   * @param {{ method?: string, code?: string, deviceCode?: string }} [answer]
   * @returns {Promise<SignInResult>}
   */
  async function signIn({ method, code, deviceCode } = {}) {
    const { hash } = await derive();
    const form = new URLSearchParams({
      grant_type: 'password',
      scope: 'api offline_access',
      client_id: CLIENT.id,
      username: email,
      password: hash,
      deviceType: CLIENT.deviceType,
      deviceIdentifier: deviceId,
      deviceName: CLIENT.deviceName,
    });
    if (code) {
      const provider = Object.keys(CODE_PROVIDERS).find((id) => CODE_PROVIDERS[id] === method);
      form.set('twoFactorToken', String(code).replace(/\s/g, ''));
      form.set('twoFactorProvider', provider ?? '0');
      form.set('twoFactorRemember', '0');
    }
    if (deviceCode) form.set('newDeviceOtp', String(deviceCode).trim());

    const { ok, status, body } = await call(`${server.identity}/connect/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
      body: form.toString(),
    });
    if (ok && body?.access_token) {
      token = body;
      return { status: 'ok' };
    }

    const message = body?.errorModel?.message || '';
    const providers = Object.keys(body?.twoFactorProviders2 || {});
    if (providers.length && !code) {
      const methods = ['0', '3', '1']
        .filter((id) => providers.includes(id))
        .map((id) => CODE_PROVIDERS[id]);
      if (!methods.length) {
        throw new BitwardenAccountError(
          `Your Bitwarden two-step login uses a security key or Duo, which only works in Bitwarden itself. ${USE_A_FILE}`,
          'unsupported'
        );
      }
      return { status: 'two-factor', methods };
    }
    if (message.toLowerCase() === NEW_DEVICE) return { status: 'device-code' };
    if (body?.ssoOrganizationIdentifier) {
      throw new BitwardenAccountError(
        `Your organisation signs in to Bitwarden with SSO. ${USE_A_FILE}`,
        'unsupported'
      );
    }
    if (status === 429) {
      throw new BitwardenAccountError('Bitwarden is asking to slow down. Try again in a minute.');
    }
    if (code || deviceCode) {
      throw new BitwardenAccountError(message || 'That code was not accepted.', 'bad-code');
    }
    throw new BitwardenAccountError(
      /username or password/i.test(message)
        ? 'Bitwarden did not accept that email and master password. If they are right, check whether your account is on bitwarden.com or bitwarden.eu.'
        : message || `Bitwarden refused the sign-in (${status}).`,
      'bad-password'
    );
  }

  /** Have Bitwarden email the two-step code. */
  async function sendEmailCode() {
    const { hash } = await derive();
    const { ok } = await postJson(`${server.api}/two-factor/send-email-login`, {
      email,
      masterPasswordHash: hash,
      deviceIdentifier: deviceId,
    });
    if (!ok) throw new BitwardenAccountError('Bitwarden could not send the email. Try again.');
  }

  /**
   * Fetch and decrypt the whole vault. Resolves with what
   * `parseBitwardenExport` does for a file.
   */
  async function download() {
    if (!token) throw new BitwardenAccountError('Sign in to Bitwarden first.');
    const { ok, status, body } = await call(`${server.api}/sync?excludeDomains=true`, {
      headers: { Authorization: `Bearer ${token.access_token}` },
    });
    if (!ok || !body?.profile) {
      throw new BitwardenAccountError(`Bitwarden did not send the vault (${status}). Try again.`);
    }
    const wrapped =
      body.userDecryption?.masterPasswordUnlock?.masterKeyEncryptedUserKey ||
      token.userDecryptionOptions?.masterPasswordUnlock?.masterKeyEncryptedUserKey ||
      token.key ||
      body.profile.key;
    if (!wrapped) {
      throw new BitwardenAccountError(
        `This account is not unlocked by a master password. ${USE_A_FILE}`,
        'unsupported'
      );
    }
    const { masterKey } = await derive();
    const { encKey, macKey } = await stretchBitwardenKey(masterKey);
    let userKeyBytes;
    try {
      userKeyBytes = await openBytes(wrapped, await importKeys(encKey, macKey));
    } catch {
      throw new BitwardenAccountError(
        `The Bitwarden vault key could not be opened. ${USE_A_FILE}`,
        'unsupported'
      );
    }
    return openSync(body, await keysFrom(userKeyBytes), onProgress);
  }

  return { signIn, sendEmailCode, download };
}
