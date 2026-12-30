/**
 * Passkeys, checked the way a site checks them: with node:crypto and a CBOR
 * reader of the test's own, not with the code that made them.
 */
import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import {
  createPasskey,
  signWithPasskey,
  credentialIdBytes,
  passkeyId,
  normalizePasskey,
  parseBitwardenJson,
  exportBitwardenJson,
  exportCsv,
  parseImport,
  createItem,
} from '../src/index.js';
import { rawSignatureToDer } from '../src/passkey.js';

const b64u = (text) => Buffer.from(text, 'base64url');
const sha = (data) => createHash('sha256').update(data).digest();

/** Just enough CBOR to read an attestation object. */
function cbor(buf) {
  let at = 0;
  const read = () => {
    const head = buf[at++];
    const major = head >> 5;
    let n = head & 31;
    if (n === 24) n = buf[at++];
    else if (n === 25) {
      n = buf.readUInt16BE(at);
      at += 2;
    }
    if (major === 0) return n;
    if (major === 1) return -1 - n;
    if (major === 2) return buf.subarray(at, (at += n));
    if (major === 3) return buf.subarray(at, (at += n)).toString();
    if (major === 5) {
      const map = new Map();
      for (let i = 0; i < n; i += 1) {
        const key = read();
        map.set(key, read());
      }
      return map;
    }
    throw new Error(`cbor major ${major}`);
  };
  const value = read();
  if (at !== buf.length) throw new Error('trailing bytes');
  return value;
}

const REQUEST = {
  rpId: 'example.com',
  rpName: 'Example',
  userHandle: 'dXNlci0x',
  userName: 'ann',
  userDisplayName: 'Ann',
  challenge: 'Y2hhbGxlbmdl',
  origin: 'https://login.example.com',
};

function assertSignature(passkeyPublicKey, response) {
  const signed = Buffer.concat([
    b64u(response.authenticatorData),
    sha(b64u(response.clientDataJSON)),
  ]);
  return verify('sha256', signed, passkeyPublicKey, b64u(response.signature));
}

describe('a new passkey', () => {
  it('registers with bytes a site can read, and then signs in', async () => {
    const { passkey, response } = await createPasskey(REQUEST);
    const client = JSON.parse(b64u(response.clientDataJSON));
    expect(client).toEqual({
      type: 'webauthn.create',
      challenge: REQUEST.challenge,
      origin: REQUEST.origin,
      crossOrigin: false,
    });

    const attestation = cbor(b64u(response.attestationObject));
    expect(attestation.get('fmt')).toBe('none');
    expect(attestation.get('attStmt').size).toBe(0);
    const auth = attestation.get('authData');
    expect(auth.subarray(0, 32).equals(sha('example.com'))).toBe(true);
    expect(auth[32]).toBe(0x01 | 0x04 | 0x08 | 0x10 | 0x40);
    expect(auth.readUInt32BE(33)).toBe(0);
    const idLength = auth.readUInt16BE(53);
    expect(idLength).toBe(16);
    expect(auth.subarray(55, 71).toString('base64url')).toBe(response.credentialId);
    const cose = cbor(auth.subarray(71));
    expect([cose.get(1), cose.get(3), cose.get(-1)]).toEqual([2, -7, 1]);

    const key = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: cose.get(-2).toString('base64url'),
        y: cose.get(-3).toString('base64url'),
      },
      format: 'jwk',
    });
    expect(key.export({ type: 'spki', format: 'der' }).equals(b64u(response.publicKey))).toBe(true);

    // The registration given to the site must not hold the private key.
    expect(JSON.stringify(response)).not.toContain(passkey.keyValue);

    for (let i = 0; i < 20; i += 1) {
      const signed = await signWithPasskey(passkey, { challenge: 'bmV4dA', origin: REQUEST.origin });
      expect(assertSignature(key, signed.response)).toBe(true);
      expect(signed.counter).toBe('0');
      expect(signed.response.userHandle).toBe(REQUEST.userHandle);
      expect(signed.response.credentialId).toBe(response.credentialId);
    }
  });

  it('says so when the person was not verified', async () => {
    const { passkey } = await createPasskey(REQUEST);
    const { response } = await signWithPasskey(passkey, {
      challenge: 'YQ',
      origin: REQUEST.origin,
      userVerified: false,
    });
    expect(b64u(response.authenticatorData)[32] & 0x04).toBe(0);
  });
});

describe('a passkey from Bitwarden', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const stored = {
    credentialId: '6d5ad0bd-0d6f-4b2c-9f5e-0a1b2c3d4e5f',
    keyType: 'public-key',
    keyAlgorithm: 'ECDSA',
    keyCurve: 'P-256',
    keyValue: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
    rpId: 'example.com',
    userHandle: 'dXNlci0x',
    userName: 'ann',
    counter: '0',
    rpName: 'Example',
    userDisplayName: 'Ann',
    discoverable: 'true',
    creationDate: '2026-01-01T00:00:00.000Z',
  };
  const file = (login) =>
    JSON.stringify({
      encrypted: false,
      folders: [{ id: 'f1', name: 'Work' }],
      items: [
        {
          id: '0b9f2c1e-5a4d-4e8b-9c3a-1f2e3d4c5b6a',
          type: 1,
          name: 'Example',
          folderId: 'f1',
          login: { username: 'ann', password: 'pw', ...login },
        },
      ],
    });

  it('is imported whole and signs with the same key', async () => {
    const { items, summary } = parseBitwardenJson(file({ fido2Credentials: [stored] }));
    expect(items[0].login.fido2Credentials).toEqual([stored]);
    expect(items[0].folder).toBe('Work');
    expect(summary.passkeys).toBe(1);

    const { response } = await signWithPasskey(items[0].login.fido2Credentials[0], {
      challenge: 'YQ',
      origin: 'https://example.com',
    });
    expect(assertSignature(publicKey, response)).toBe(true);
    expect(b64u(response.credentialId).toString('hex')).toBe(stored.credentialId.replace(/-/g, ''));
  });

  it('keeps counting when it arrived with a running counter', async () => {
    const signed = await signWithPasskey(
      { ...stored, counter: '41' },
      { challenge: 'YQ', origin: 'https://example.com' }
    );
    expect(signed.counter).toBe('42');
    expect(b64u(signed.response.authenticatorData).readUInt32BE(33)).toBe(42);
  });

  it('reads both of the ways a credential id is written', () => {
    expect(passkeyId({ credentialId: 'b64.AQIDBA' })).toBe('AQIDBA');
    expect(credentialIdBytes(stored.credentialId)).toHaveLength(16);
  });

  it('counts one it cannot use instead of storing it', () => {
    const { items, summary } = parseBitwardenJson(
      file({ fido2Credentials: [{ credentialId: 'abc' }] })
    );
    expect(items[0].login.fido2Credentials).toBeUndefined();
    expect(summary).toMatchObject({ passkeys: 0, passkeysSkipped: 1 });
    expect(normalizePasskey({ ...stored, keyCurve: 'P-384' })).toBeNull();
  });

  it('goes back out in a Bitwarden export and comes in again unchanged', () => {
    const { items } = parseBitwardenJson(file({ fido2Credentials: [stored] }));
    const again = parseBitwardenJson(JSON.stringify(exportBitwardenJson(items)));
    expect(again.items).toEqual(items);
  });
});

describe('exports', () => {
  it('writes a CSV the importer reads back, awkward characters included', () => {
    const login = createItem('login', {
      name: 'Quote "this", please',
      notes: 'two\nlines',
      login: { username: 'a,b', password: '"p,w"', uris: [{ uri: 'https://a.test', match: 'domain' }] },
    });
    const { csv, written, left } = exportCsv([login, createItem('card', { name: 'Visa' })]);
    expect([written, left]).toEqual([1, 1]);
    const back = parseImport(csv).items[0];
    expect(back.name).toBe(login.name);
    expect(back.notes).toBe(login.notes);
    expect(back.login.password).toBe('"p,w"');
  });

  it('keeps an account item as fields on a note, which Bitwarden can hold', () => {
    const out = exportBitwardenJson([
      createItem('account', { name: 'API', account: { provider: 'x', accessToken: 'tok' } }),
    ]).items[0];
    expect(out.type).toBe(2);
    expect(out.fields).toContainEqual({ name: 'accessToken', value: 'tok', type: 1, linkedId: null });
  });
});

describe('DER signatures', () => {
  it('pads a high bit and trims leading zeros', () => {
    const raw = new Uint8Array(64);
    raw[0] = 0x80;
    raw[63] = 1;
    const der = rawSignatureToDer(raw);
    expect([...der.slice(0, 5)]).toEqual([0x30, 38, 0x02, 33, 0]);
    expect([...der.slice(-3)]).toEqual([0x02, 1, 1]);
  });
});
