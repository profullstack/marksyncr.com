import { createCipheriv, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { detectImportKind, importFile } from '../src/import.js';
import {
  BITWARDEN_ACCOUNT_EXPORT_MESSAGE,
  bitwardenExportKind,
  parseBitwardenExport,
  parseBitwardenJson,
} from '../src/bitwarden.js';
import {
  bitwardenKdfConfig,
  decryptBitwardenEncString,
  deriveBitwardenKeyMaterial,
  isBitwardenAccountExport,
  isBitwardenProtectedExport,
  openBitwardenProtectedExport,
  parseBitwardenEncString,
  stretchBitwardenKey,
} from '../src/bitwarden-crypto.js';
import { fromHex, hkdfExpand, toHex } from '../src/primitives.js';

/* ------------------------------------------------------------------ vectors
   These numbers are the ones Bitwarden's own test suite asserts
   (sdk-internal, crates/bitwarden-crypto: test_master_key_derive_pbkdf2,
   test_master_key_derive_argon2 and test_stretch_kdf_key). Matching them is
   what says this reads real Bitwarden files and not merely its own output. */

const BW_PASSWORD = '67t9b5g67$%Dh89n';
const BW_SALT = 'test_key';
const BW_PBKDF2_KEY = [
  31, 79, 104, 226, 150, 71, 177, 90, 194, 80, 172, 209, 17, 129, 132, 81, 138, 167, 69, 167, 254,
  149, 2, 27, 39, 197, 64, 42, 22, 195, 86, 75,
];
const BW_ARGON2_KEY = [
  207, 240, 225, 177, 162, 19, 163, 76, 98, 106, 179, 175, 224, 9, 17, 240, 20, 147, 237, 47, 246,
  150, 141, 184, 62, 225, 131, 242, 51, 53, 225, 242,
];
const BW_STRETCHED_ENC = [
  111, 31, 178, 45, 238, 152, 37, 114, 143, 215, 124, 83, 135, 173, 195, 23, 142, 134, 120, 249, 61,
  132, 163, 182, 113, 197, 189, 204, 188, 21, 237, 96,
];
const BW_STRETCHED_MAC = [
  221, 127, 206, 234, 101, 27, 202, 38, 86, 52, 34, 28, 78, 28, 185, 16, 48, 61, 127, 166, 209, 247,
  194, 87, 232, 26, 48, 85, 193, 249, 179, 155,
];

describe("Bitwarden's key derivation, against Bitwarden's own vectors", () => {
  it('derives the PBKDF2 key material', async () => {
    const key = await deriveBitwardenKeyMaterial(BW_PASSWORD, BW_SALT, {
      kdf: 'pbkdf2',
      iterations: 10_000,
    });
    expect(Array.from(key)).toEqual(BW_PBKDF2_KEY);
  });

  it('derives the Argon2id key material (SHA-256 of the salt, memory in MiB)', async () => {
    const key = await deriveBitwardenKeyMaterial(BW_PASSWORD, BW_SALT, {
      kdf: 'argon2id',
      iterations: 4,
      memoryMiB: 32,
      parallelism: 2,
    });
    expect(Array.from(key)).toEqual(BW_ARGON2_KEY);
  });

  it('stretches key material into the enc and mac keys', async () => {
    const { encKey, macKey } = await stretchBitwardenKey(Uint8Array.from(BW_PBKDF2_KEY));
    expect(Array.from(encKey)).toEqual(BW_STRETCHED_ENC);
    expect(Array.from(macKey)).toEqual(BW_STRETCHED_MAC);
  });

  it('reports Argon2id progress', async () => {
    const seen = [];
    await deriveBitwardenKeyMaterial(
      'pw',
      'c2FsdA==',
      { kdf: 'argon2id', iterations: 2, memoryMiB: 16, parallelism: 1 },
      { onProgress: (fraction) => seen.push(fraction) }
    );
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.at(-1)).toBe(1);
  });
});

describe('HKDF-Expand', () => {
  it('matches RFC 5869 test case 1, across a block boundary', async () => {
    // The RFC gives the PRK, so the expand step can be checked on its own.
    const prk = fromHex('077709362c2e32df0ddc3f0dc47bba6390b6c73bb50f9c3122ec844ad7c2b3e5');
    const info = fromHex('f0f1f2f3f4f5f6f7f8f9');
    const okm = await hkdfExpand(prk, info, 42);
    expect(toHex(okm)).toBe(
      '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865'
    );
  });

  it('refuses a short key or an impossible length', async () => {
    await expect(hkdfExpand(new Uint8Array(16), 'enc', 32)).rejects.toThrow(/at least 32 bytes/);
    await expect(hkdfExpand(new Uint8Array(32), 'enc', 0)).rejects.toThrow(/out of range/);
    await expect(hkdfExpand(new Uint8Array(32), 'enc', 255 * 32 + 1)).rejects.toThrow(
      /out of range/
    );
  });
});

/* ------------------------------------------------------ an independent writer
   Builds a password-protected export the way Bitwarden's exporter does, using
   node:crypto rather than anything in this package, so the reader is checked
   against a second implementation and not against itself. */

function hkdfExpandNode(prk, info, length) {
  let previous = Buffer.alloc(0);
  const blocks = [];
  for (let counter = 1; Buffer.concat(blocks).length < length; counter++) {
    previous = createHmac('sha256', prk)
      .update(Buffer.concat([previous, Buffer.from(info, 'utf8'), Buffer.from([counter])]))
      .digest();
    blocks.push(previous);
  }
  return Buffer.concat(blocks).subarray(0, length);
}

function encStringNode(plaintext, encKey, macKey) {
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', encKey, iv);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
  const mac = createHmac('sha256', macKey)
    .update(Buffer.concat([iv, ciphertext]))
    .digest();
  return `2.${iv.toString('base64')}|${ciphertext.toString('base64')}|${mac.toString('base64')}`;
}

/** A PBKDF2 password-protected export, written with node:crypto. */
function protectedExportPbkdf2(inner, password, iterations = 5_000) {
  const salt = randomBytes(16).toString('base64');
  // The salt goes into the KDF as its base64 text, not as the decoded bytes.
  const material = pbkdf2Sync(
    Buffer.from(password, 'utf8'),
    Buffer.from(salt, 'utf8'),
    iterations,
    32,
    'sha256'
  );
  const encKey = hkdfExpandNode(material, 'enc', 32);
  const macKey = hkdfExpandNode(material, 'mac', 32);
  return {
    encrypted: true,
    passwordProtected: true,
    salt,
    kdfType: 0,
    kdfIterations: iterations,
    encKeyValidation_DO_NOT_EDIT: encStringNode(
      '8f6c4b6e-6f5d-4c0e-9d57-0e8f7f2b1a11',
      encKey,
      macKey
    ),
    data: encStringNode(JSON.stringify(inner, null, '  '), encKey, macKey),
  };
}

/** An Argon2id one. Its key comes from the derivation the vector test covers. */
async function protectedExportArgon2(inner, password) {
  const salt = randomBytes(16).toString('base64');
  const params = { kdfIterations: 2, kdfMemory: 16, kdfParallelism: 1 };
  const material = Buffer.from(
    await deriveBitwardenKeyMaterial(password, salt, {
      kdf: 'argon2id',
      iterations: params.kdfIterations,
      memoryMiB: params.kdfMemory,
      parallelism: params.kdfParallelism,
    })
  );
  const encKey = hkdfExpandNode(material, 'enc', 32);
  const macKey = hkdfExpandNode(material, 'mac', 32);
  return {
    encrypted: true,
    passwordProtected: true,
    salt,
    kdfType: 1,
    ...params,
    encKeyValidation_DO_NOT_EDIT: encStringNode(
      '8f6c4b6e-6f5d-4c0e-9d57-0e8f7f2b1a11',
      encKey,
      macKey
    ),
    data: encStringNode(JSON.stringify(inner), encKey, macKey),
  };
}

const INNER = {
  encrypted: false,
  folders: [{ id: 'f1', name: 'Work' }],
  items: [
    {
      id: '69b0dede-a7e2-48ed-be9b-ae28012eb9f0',
      folderId: 'f1',
      type: 1,
      name: 'Example',
      notes: 'ünïcödé notes survive',
      favorite: true,
      login: {
        username: 'ann',
        password: 'hunter2',
        totp: null,
        uris: [{ uri: 'https://example.com', match: null }],
      },
    },
    {
      type: 3,
      name: 'Visa',
      card: { number: '4242424242424242', expMonth: '4', expYear: '2030', code: '123' },
    },
  ],
};

describe('opening a password-protected Bitwarden export', () => {
  it('is recognised as its own kind, since it has no items to look at', () => {
    const file = protectedExportPbkdf2(INNER, 'file-password');
    const text = JSON.stringify(file);
    expect(isBitwardenProtectedExport(file)).toBe(true);
    expect(isBitwardenAccountExport(file)).toBe(false);
    expect(detectImportKind(text)).toBe('bitwarden-protected');
    expect(bitwardenExportKind(text)).toBe('protected');
  });

  it('reads a PBKDF2 export written by an independent implementation', async () => {
    const text = JSON.stringify(protectedExportPbkdf2(INNER, 'file-password'), null, '  ');
    const parsed = await parseBitwardenExport(text, { password: 'file-password' });
    expect(parsed.source).toBe('bitwarden');
    expect(parsed.protected).toBe(true);
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[0].login.password).toBe('hunter2');
    expect(parsed.items[0].notes).toBe('ünïcödé notes survive');
    expect(parsed.items[0].id).toBe('69b0dede-a7e2-48ed-be9b-ae28012eb9f0');
    expect(parsed.items[1].card.number).toBe('4242424242424242');
    expect(parsed.summary.byType).toMatchObject({ login: 1, card: 1 });
  });

  it('reads an Argon2id export', async () => {
    const text = JSON.stringify(await protectedExportArgon2(INNER, 'pässwörd ✓'));
    const parsed = await parseBitwardenExport(text, { password: 'pässwörd ✓' });
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[0].login.username).toBe('ann');
  });

  it('reads it through importFile, under either option name', async () => {
    const text = JSON.stringify(protectedExportPbkdf2(INNER, 'pw'));
    expect((await importFile(text, { password: 'pw' })).items).toHaveLength(2);
    expect((await importFile(text, { passphrase: 'pw' })).items).toHaveLength(2);
  });

  it('says so when the password is wrong, and reads nothing', async () => {
    const text = JSON.stringify(protectedExportPbkdf2(INNER, 'right'));
    await expect(parseBitwardenExport(text, { password: 'wrong' })).rejects.toThrow(
      /not the password this file was exported with/
    );
    await expect(parseBitwardenExport(text, {})).rejects.toThrow(/Enter the password/);
    await expect(parseBitwardenExport(text, { password: '' })).rejects.toThrow(
      /Enter the password/
    );
  });

  it('tells a damaged file from a wrong password', async () => {
    const file = protectedExportPbkdf2(INNER, 'pw');
    // Flip one ciphertext byte of the data, leaving the validation value alone.
    const [iv, ct, mac] = file.data.slice(2).split('|');
    const bytes = Buffer.from(ct, 'base64');
    bytes[5] ^= 0x01;
    const altered = { ...file, data: `2.${iv}|${bytes.toString('base64')}|${mac}` };
    await expect(openBitwardenProtectedExport(altered, 'pw')).rejects.toThrow(/altered or damaged/);
  });

  it('never decrypts a value whose MAC does not verify', async () => {
    const material = pbkdf2Sync('pw', 'salt', 5000, 32, 'sha256');
    const keys = {
      encKey: new Uint8Array(hkdfExpandNode(material, 'enc', 32)),
      macKey: new Uint8Array(hkdfExpandNode(material, 'mac', 32)),
    };
    const good = encStringNode('secret', keys.encKey, keys.macKey);
    expect(await decryptBitwardenEncString(good, keys)).toBe('secret');
    const wrongMac = { encKey: keys.encKey, macKey: new Uint8Array(32) };
    await expect(decryptBitwardenEncString(good, wrongMac)).rejects.toThrow(/authentication code/);
  });

  it('refuses key derivation settings outside what Bitwarden writes, before deriving', async () => {
    const base = protectedExportPbkdf2(INNER, 'pw');
    const cases = [
      { kdfIterations: 4_999 },
      { kdfIterations: 2_000_001 },
      { kdfIterations: 600_000.5 },
      { kdfIterations: '600000' },
      { kdfIterations: null },
      { kdfType: 2 },
      { kdfType: 'PBKDF2' },
      { kdfType: 1, kdfIterations: 3, kdfMemory: 999_999, kdfParallelism: 4 },
      { kdfType: 1, kdfIterations: 3, kdfMemory: 15, kdfParallelism: 4 },
      { kdfType: 1, kdfIterations: 1, kdfMemory: 64, kdfParallelism: 4 },
      { kdfType: 1, kdfIterations: 11, kdfMemory: 64, kdfParallelism: 4 },
      { kdfType: 1, kdfIterations: 3, kdfMemory: 64, kdfParallelism: 17 },
      { kdfType: 1, kdfIterations: 3, kdfMemory: 64, kdfParallelism: 0 },
      { kdfType: 1, kdfIterations: 3, kdfMemory: 64 },
    ];
    for (const change of cases) {
      const file = { ...base, ...change };
      expect(bitwardenKdfConfig(file), JSON.stringify(change)).toBeNull();
      await expect(openBitwardenProtectedExport(file, 'pw')).rejects.toThrow(
        /key derivation settings/
      );
    }
    expect(bitwardenKdfConfig({ kdfType: 0, kdfIterations: 600_000 })).toEqual({
      kdf: 'pbkdf2',
      iterations: 600_000,
    });
    expect(
      bitwardenKdfConfig({ kdfType: 1, kdfIterations: 10, kdfMemory: 1024, kdfParallelism: 16 })
    ).toEqual({
      kdf: 'argon2id',
      iterations: 10,
      memoryMiB: 1024,
      parallelism: 16,
    });
  });

  it('refuses a protected export nested inside another', async () => {
    const inner = protectedExportPbkdf2(INNER, 'pw');
    const outer = protectedExportPbkdf2(inner, 'pw');
    await expect(parseBitwardenExport(JSON.stringify(outer), { password: 'pw' })).rejects.toThrow(
      /not a Bitwarden export/
    );
  });

  it('rejects malformed encrypted strings', () => {
    const iv = Buffer.alloc(16).toString('base64');
    const mac = Buffer.alloc(32).toString('base64');
    const ct = Buffer.alloc(16).toString('base64');
    expect(() => parseBitwardenEncString(`2.${iv}|${ct}|${mac}`)).not.toThrow();
    expect(() => parseBitwardenEncString(`0.${iv}|${ct}`)).toThrow(/encryption type/);
    expect(() => parseBitwardenEncString(`2.${iv}|${ct}`)).toThrow(/damaged/);
    expect(() => parseBitwardenEncString(`2.${iv}||${mac}`)).toThrow(/damaged/);
    expect(() =>
      parseBitwardenEncString(`2.${iv}|${Buffer.alloc(15).toString('base64')}|${mac}`)
    ).toThrow(/damaged/);
    expect(() => parseBitwardenEncString(`2.!!!|${ct}|${mac}`)).toThrow(/damaged/);
    expect(() => parseBitwardenEncString('')).toThrow(/encryption type/);
  });

  it('asks for the file password when read as a plain export', () => {
    const text = JSON.stringify(protectedExportPbkdf2(INNER, 'pw'));
    const parsed = parseBitwardenJson(text);
    expect(parsed.items).toEqual([]);
    expect(parsed.skipped[0].reason).toMatch(/password protected/);
  });
});

describe('an account-restricted Bitwarden export', () => {
  const account = {
    encrypted: true,
    encKeyValidation_DO_NOT_EDIT: '2.aaaa|bbbb|cccc',
    folders: [],
    items: [{ type: 1, name: '2.xxxx|yyyy|zzzz' }],
  };

  it('is explained rather than half-read or called unknown', async () => {
    const text = JSON.stringify(account);
    expect(isBitwardenAccountExport(account)).toBe(true);
    expect(detectImportKind(text)).toBe('bitwarden-json');
    expect(bitwardenExportKind(text)).toBe('account');
    const parsed = await parseBitwardenExport(text, { password: 'anything' });
    expect(parsed.items).toEqual([]);
    expect(parsed.skipped[0].reason).toBe(BITWARDEN_ACCOUNT_EXPORT_MESSAGE);
  });

  it('is recognised even without a top-level items array', () => {
    const blob = { encrypted: true, encKeyValidation_DO_NOT_EDIT: '2.a|b|c', data: 123 };
    expect(detectImportKind(JSON.stringify(blob))).toBe('bitwarden-json');
    expect(parseBitwardenJson(JSON.stringify(blob)).skipped[0].reason).toBe(
      BITWARDEN_ACCOUNT_EXPORT_MESSAGE
    );
  });
});
