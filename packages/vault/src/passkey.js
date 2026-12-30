/**
 * Passkeys: making them, and signing in with them.
 *
 * A passkey is a private key bound to one site (the "relying party", named by
 * its rpId). This module is the authenticator half of WebAuthn: given what a
 * site asked for, it makes a key pair or a signature and builds the exact bytes
 * the site will check. It does not decide *whether* to answer; the caller has
 * already matched the site and asked the person.
 *
 * Stored in the shape Bitwarden uses for `login.fido2Credentials`, field for
 * field, because that is what its export holds: a passkey moved from there
 * works here without the site noticing, and one made here can move back.
 *
 * Only ES256 (ECDSA P-256 with SHA-256) is made or used. Every site has to
 * accept it, and it is the only algorithm Bitwarden writes.
 */

import { randomBytes, sha256, toBase64, fromBase64, utf8Encode } from './primitives.js';

/** COSE identifier for ES256. */
export const COSE_ES256 = -7;

/**
 * The authenticator model id. All zeros, which is what an authenticator that
 * does not identify its make sends along with "none" attestation.
 */
const AAGUID = new Uint8Array(16);

/** Authenticator data flags (WebAuthn section 6.1). */
const FLAG = Object.freeze({
  userPresent: 0x01,
  userVerified: 0x04,
  backupEligible: 0x08,
  backedUp: 0x10,
  attestedData: 0x40,
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EC = Object.freeze({ name: 'ECDSA', namedCurve: 'P-256' });

/** @param {Uint8Array} bytes */
export function toBase64Url(bytes) {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** @param {string} text base64url or base64, padded or not */
export function fromBase64Url(text) {
  const plain = String(text || '')
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .replace(/=+$/, '');
  return fromBase64(plain + '='.repeat((4 - (plain.length % 4)) % 4));
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * A stored credential id as the bytes a site knows it by.
 *
 * Bitwarden stores its own ids as a UUID (whose 16 bytes are the id) and ids
 * that came from elsewhere as "b64." followed by base64url.
 * @param {string} id
 * @returns {Uint8Array}
 */
export function credentialIdBytes(id) {
  const text = String(id || '');
  if (text.startsWith('b64.')) return fromBase64Url(text.slice(4));
  if (UUID_RE.test(text)) {
    const hex = text.replace(/-/g, '');
    return Uint8Array.from({ length: 16 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
  }
  return fromBase64Url(text);
}

/** The id a site uses for a stored passkey, as base64url. */
export function passkeyId(passkey) {
  return toBase64Url(credentialIdBytes(passkey?.credentialId));
}

/**
 * Tidy one `fido2Credentials` entry from an export, or null when it is not a
 * passkey this can use: no private key, no site, or a key type it cannot sign
 * with. Storing one of those would show a passkey that fails on every use.
 * @param {unknown} raw
 */
export function normalizePasskey(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const text = (value) => (value === null || value === undefined ? '' : String(value));
  const passkey = {
    credentialId: text(raw.credentialId),
    keyType: text(raw.keyType) || 'public-key',
    keyAlgorithm: text(raw.keyAlgorithm) || 'ECDSA',
    keyCurve: text(raw.keyCurve) || 'P-256',
    keyValue: text(raw.keyValue),
    rpId: text(raw.rpId).toLowerCase(),
    userHandle: text(raw.userHandle),
    userName: text(raw.userName),
    counter: text(raw.counter) || '0',
    rpName: text(raw.rpName),
    userDisplayName: text(raw.userDisplayName),
    discoverable: String(raw.discoverable) === 'false' ? 'false' : 'true',
    creationDate: text(raw.creationDate),
  };
  if (!passkey.credentialId || !passkey.keyValue || !passkey.rpId) return null;
  if (passkey.keyAlgorithm !== 'ECDSA' || passkey.keyCurve !== 'P-256') return null;
  try {
    if (credentialIdBytes(passkey.credentialId).length === 0) return null;
    if (fromBase64Url(passkey.keyValue).length === 0) return null;
  } catch {
    return null;
  }
  return passkey;
}

/** The usable passkeys of a login item. */
export function passkeysOf(item) {
  const list = item?.type === 'login' ? item.login?.fido2Credentials : null;
  return Array.isArray(list) ? list.filter((p) => p?.credentialId && p?.keyValue && p?.rpId) : [];
}

/* ---------- the few CBOR shapes WebAuthn needs ---------- */

function cborHead(major, n) {
  if (n < 24) return Uint8Array.of((major << 5) | n);
  if (n < 256) return Uint8Array.of((major << 5) | 24, n);
  return Uint8Array.of((major << 5) | 25, n >> 8, n & 0xff);
}
const cborInt = (n) => (n >= 0 ? cborHead(0, n) : cborHead(1, -1 - n));
const cborBytes = (bytes) => concat(cborHead(2, bytes.length), bytes);
const cborText = (text) => {
  const bytes = utf8Encode(text);
  return concat(cborHead(3, bytes.length), bytes);
};
const cborMap = (pairs) => concat(cborHead(5, pairs.length), ...pairs.flat());

/** The public key as a COSE_Key. */
function coseKey(x, y) {
  return cborMap([
    [cborInt(1), cborInt(2)], // kty: EC2
    [cborInt(3), cborInt(COSE_ES256)], // alg
    [cborInt(-1), cborInt(1)], // crv: P-256
    [cborInt(-2), cborBytes(x)],
    [cborInt(-3), cborBytes(y)],
  ]);
}

/** WebCrypto signs as r||s; WebAuthn wants the DER sequence. */
export function rawSignatureToDer(raw) {
  const int = (bytes) => {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
    const trimmed = bytes.subarray(start);
    const body = trimmed[0] & 0x80 ? concat(Uint8Array.of(0), trimmed) : trimmed;
    return concat(Uint8Array.of(0x02, body.length), body);
  };
  const half = raw.length / 2;
  const body = concat(int(raw.subarray(0, half)), int(raw.subarray(half)));
  return concat(Uint8Array.of(0x30, body.length), body);
}

async function authenticatorData({ rpId, userVerified, counter, attested }) {
  // Synced, so both eligible for backup and backed up.
  let flags = FLAG.userPresent | FLAG.backupEligible | FLAG.backedUp;
  if (userVerified) flags |= FLAG.userVerified;
  if (attested) flags |= FLAG.attestedData;
  const head = new Uint8Array(37);
  head.set(await sha256(utf8Encode(rpId)), 0);
  head[32] = flags;
  new DataView(head.buffer).setUint32(33, counter);
  return attested ? concat(head, attested) : head;
}

/**
 * The client data the site checks: what was asked, and by which origin. The
 * origin has to come from the browser, never from the page.
 */
function clientData(type, challenge, origin) {
  return utf8Encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
}

/**
 * Make a passkey for a site and the registration it expects back.
 *
 * @param {{ rpId: string, rpName?: string, userHandle: string, userName?: string,
 *   userDisplayName?: string, challenge: string, origin: string, userVerified?: boolean }} request
 *   `userHandle` and `challenge` are base64url.
 * @returns {Promise<{ passkey: Object, response: Object }>} what to store, and
 *   what to give the site. Only `passkey` holds the private key.
 */
export async function createPasskey(request) {
  const { subtle } = globalThis.crypto;
  const pair = await subtle.generateKey(EC, true, ['sign', 'verify']);
  const [pkcs8, spki, jwk] = await Promise.all([
    subtle.exportKey('pkcs8', pair.privateKey),
    subtle.exportKey('spki', pair.publicKey),
    subtle.exportKey('jwk', pair.publicKey),
  ]);

  const credentialId = globalThis.crypto.randomUUID();
  const id = credentialIdBytes(credentialId);
  const attested = concat(
    AAGUID,
    Uint8Array.of(id.length >> 8, id.length & 0xff),
    id,
    coseKey(fromBase64Url(jwk.x), fromBase64Url(jwk.y))
  );
  const authData = await authenticatorData({
    rpId: request.rpId,
    userVerified: request.userVerified !== false,
    counter: 0,
    attested,
  });
  const attestationObject = cborMap([
    [cborText('fmt'), cborText('none')],
    [cborText('attStmt'), cborMap([])],
    [cborText('authData'), cborBytes(authData)],
  ]);

  return {
    passkey: {
      credentialId,
      keyType: 'public-key',
      keyAlgorithm: 'ECDSA',
      keyCurve: 'P-256',
      keyValue: toBase64Url(new Uint8Array(pkcs8)),
      rpId: request.rpId,
      userHandle: request.userHandle,
      userName: request.userName || '',
      counter: '0',
      rpName: request.rpName || '',
      userDisplayName: request.userDisplayName || '',
      discoverable: 'true',
      creationDate: new Date().toISOString(),
    },
    response: {
      credentialId: toBase64Url(id),
      clientDataJSON: toBase64Url(clientData('webauthn.create', request.challenge, request.origin)),
      attestationObject: toBase64Url(attestationObject),
      authenticatorData: toBase64Url(authData),
      publicKey: toBase64Url(new Uint8Array(spki)),
      publicKeyAlgorithm: COSE_ES256,
      transports: ['internal', 'hybrid'],
    },
  };
}

/**
 * Sign in with a stored passkey.
 *
 * A counter of zero stays zero, which tells the site not to rely on it: a
 * passkey used from two devices would otherwise look cloned. One that arrived
 * with a running counter keeps counting, and `counter` is the value to store.
 *
 * @param {Object} passkey
 * @param {{ challenge: string, origin: string, userVerified?: boolean }} request
 * @returns {Promise<{ response: Object, counter: string }>}
 */
export async function signWithPasskey(passkey, request) {
  const { subtle } = globalThis.crypto;
  const key = await subtle.importKey('pkcs8', fromBase64Url(passkey.keyValue), EC, false, ['sign']);
  const before = Number.parseInt(passkey.counter, 10) || 0;
  const counter = before > 0 ? before + 1 : 0;
  const authData = await authenticatorData({
    rpId: passkey.rpId,
    userVerified: request.userVerified !== false,
    counter,
  });
  const client = clientData('webauthn.get', request.challenge, request.origin);
  const raw = new Uint8Array(
    await subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      concat(authData, await sha256(client))
    )
  );
  return {
    counter: String(counter),
    response: {
      credentialId: passkeyId(passkey),
      clientDataJSON: toBase64Url(client),
      authenticatorData: toBase64Url(authData),
      signature: toBase64Url(rawSignatureToDer(raw)),
      userHandle: passkey.userHandle || null,
    },
  };
}

/** Random bytes as base64url, for tests and callers that need a handle. */
export function randomBase64Url(length = 16) {
  return toBase64Url(randomBytes(length));
}
