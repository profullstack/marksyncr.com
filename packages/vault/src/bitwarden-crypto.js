/**
 * Reading a Bitwarden password-protected export.
 *
 * Bitwarden offers three JSON exports. Unencrypted is plain JSON. "Account
 * restricted" is encrypted to the account's own key, which never leaves
 * Bitwarden, so nothing else can read it. "Password protected" is encrypted to
 * a password chosen at export time, and that one is portable: it is the way to
 * move a vault without ever writing it to disk in the clear.
 *
 * The construction, taken from Bitwarden's own source rather than from memory
 * (clients `BaseVaultExportService.buildPasswordExport`, `deriveVaultExportKey`
 * and sdk-internal `derive_kdf_key` / `stretch_key`):
 *
 *   salt       16 random bytes, base64. The KDF is fed the base64 *text* as
 *              UTF-8, not the bytes it decodes to.
 *   key        PBKDF2-HMAC-SHA256(password, salt, iterations), 32 bytes; or
 *              Argon2id v1.3 over SHA-256(salt), memory in MiB, 32 bytes.
 *   stretch    encKey = HKDF-Expand(key, "enc", 32), macKey = HKDF-Expand(key, "mac", 32)
 *   payloads   "2.<iv>|<ciphertext>|<mac>", each part base64: AES-256-CBC with
 *              PKCS#7, and HMAC-SHA256(macKey, iv || ciphertext).
 *
 * `encKeyValidation_DO_NOT_EDIT` is a throwaway value encrypted under the same
 * key; it exists so a wrong password can be told from a damaged file. `data` is
 * the ordinary unencrypted export, as one string.
 *
 * The tests check the derivation and the stretch against the vectors in
 * Bitwarden's own test suite, so this is not merely self-consistent.
 */

import { argon2idAsync } from '@noble/hashes/argon2.js';
import {
  pbkdf2,
  sha256,
  hkdfExpand,
  hmacSha256Verify,
  aesCbcDecrypt,
  fromBase64,
  utf8Encode,
  utf8Decode,
  KEY_BYTES,
} from './primitives.js';

/** Bitwarden's numeric KDF types. */
export const BW_KDF = Object.freeze({ PBKDF2_SHA256: 0, ARGON2ID: 1 });

/**
 * The parameter ranges Bitwarden itself accepts on import
 * (`kdfConfigFromPasswordProtectedExport`).
 *
 * These come out of the file, so they are attacker-controlled: Argon2 allocates
 * `kdfMemory` MiB before it does anything else, and an unbounded PBKDF2 count is
 * a tab that never comes back. Anything outside what a real Bitwarden client
 * writes is refused before any key is derived.
 */
export const BW_KDF_BOUNDS = Object.freeze({
  pbkdf2Iterations: Object.freeze({ min: 5_000, max: 2_000_000 }),
  argon2Iterations: Object.freeze({ min: 2, max: 10 }),
  argon2MemoryMiB: Object.freeze({ min: 16, max: 1024 }),
  argon2Parallelism: Object.freeze({ min: 1, max: 16 }),
});

function inBounds(value, { min, max }) {
  return Number.isInteger(value) && value >= min && value <= max;
}

/**
 * Is this parsed JSON a Bitwarden password-protected export?
 * @param {unknown} value
 * @returns {boolean}
 */
export function isBitwardenProtectedExport(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    value.encrypted === true &&
    value.passwordProtected === true &&
    typeof value.data === 'string'
  );
}

/**
 * Is this parsed JSON a Bitwarden export only Bitwarden can open?
 *
 * The account-restricted form: encrypted, not password protected, and carrying
 * the key-validation value every encrypted export has.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isBitwardenAccountExport(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    value.encrypted === true &&
    value.passwordProtected !== true &&
    (Array.isArray(value.items) || typeof value.encKeyValidation_DO_NOT_EDIT === 'string')
  );
}

/**
 * The KDF settings of a password-protected export, or null when they are
 * missing, of an unknown kind, or outside the accepted ranges.
 * @param {Object} file the parsed export
 * @returns {{ kdf: 'pbkdf2', iterations: number }
 *   | { kdf: 'argon2id', iterations: number, memoryMiB: number, parallelism: number }
 *   | null}
 */
export function bitwardenKdfConfig(file) {
  if (file?.kdfType === BW_KDF.PBKDF2_SHA256) {
    if (!inBounds(file.kdfIterations, BW_KDF_BOUNDS.pbkdf2Iterations)) return null;
    return { kdf: 'pbkdf2', iterations: file.kdfIterations };
  }
  if (file?.kdfType === BW_KDF.ARGON2ID) {
    if (
      !inBounds(file.kdfIterations, BW_KDF_BOUNDS.argon2Iterations) ||
      !inBounds(file.kdfMemory, BW_KDF_BOUNDS.argon2MemoryMiB) ||
      !inBounds(file.kdfParallelism, BW_KDF_BOUNDS.argon2Parallelism)
    ) {
      return null;
    }
    return {
      kdf: 'argon2id',
      iterations: file.kdfIterations,
      memoryMiB: file.kdfMemory,
      parallelism: file.kdfParallelism,
    };
  }
  return null;
}

/**
 * Bitwarden's password KDF: 32 bytes of key material from a password and salt.
 *
 * Exported because the same derivation makes a Bitwarden master key, which is
 * what Bitwarden's published test vectors are written against.
 *
 * @param {string} password
 * @param {string} salt used as UTF-8 text, exactly as written in the file
 * @param {ReturnType<typeof bitwardenKdfConfig>} config
 * @param {{ onProgress?: (fraction: number) => void }} [options]
 * @returns {Promise<Uint8Array>} 32 bytes
 */
export async function deriveBitwardenKeyMaterial(password, salt, config, options = {}) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('A file password is required');
  }
  if (typeof salt !== 'string' || salt.length === 0) {
    throw new Error('The export has no salt');
  }
  if (!config) throw new Error('Unsupported key derivation settings');

  const saltBytes = utf8Encode(salt);
  if (config.kdf === 'pbkdf2') {
    return pbkdf2(password, saltBytes, config.iterations, KEY_BYTES);
  }
  if (config.kdf === 'argon2id') {
    const saltHash = await sha256(saltBytes);
    const memoryKiB = config.memoryMiB * 1024;
    try {
      return await argon2idAsync(utf8Encode(password), saltHash, {
        t: config.iterations,
        m: memoryKiB,
        p: config.parallelism,
        dkLen: KEY_BYTES,
        version: 0x13,
        // The library's own ceiling is 1 GiB, which is also Bitwarden's
        // maximum; state it so a change of default cannot quietly raise it.
        maxmem: BW_KDF_BOUNDS.argon2MemoryMiB.max * 1024 * 1024,
        asyncTick: 20,
        ...(options.onProgress ? { onProgress: options.onProgress } : {}),
      });
    } catch (err) {
      // A browser that will not hand over the memory throws a RangeError from
      // the typed-array constructor. Say what was asked for; the alternative is
      // "Invalid typed array length", which tells nobody anything.
      if (err instanceof RangeError) {
        throw new Error(
          `This export needs ${config.memoryMiB} MiB of memory to unlock, more than this browser allowed. Export from Bitwarden again without password protection, or lower the Argon2 memory in Bitwarden's security settings first.`
        );
      }
      throw err;
    }
  }
  throw new Error('Unsupported key derivation settings');
}

/**
 * Stretch 32 bytes of key material into Bitwarden's encryption and MAC keys.
 * @param {Uint8Array} keyMaterial 32 bytes
 * @returns {Promise<{ encKey: Uint8Array, macKey: Uint8Array }>}
 */
export async function stretchBitwardenKey(keyMaterial) {
  const [encKey, macKey] = await Promise.all([
    hkdfExpand(keyMaterial, 'enc', KEY_BYTES),
    hkdfExpand(keyMaterial, 'mac', KEY_BYTES),
  ]);
  return { encKey, macKey };
}

/** Bitwarden's encryption type for AES-256-CBC with HMAC-SHA256, base64 parts. */
const ENC_TYPE_AES_CBC256_HMAC_SHA256_B64 = '2';

/**
 * Split a Bitwarden "EncString" into its parts.
 * @param {string} value
 * @returns {{ iv: Uint8Array, ciphertext: Uint8Array, mac: Uint8Array }}
 */
export function parseBitwardenEncString(value) {
  const text = String(value || '');
  const dot = text.indexOf('.');
  const type = dot === -1 ? '' : text.slice(0, dot);
  if (type !== ENC_TYPE_AES_CBC256_HMAC_SHA256_B64) {
    throw new Error('The export uses an encryption type this cannot read');
  }
  const parts = text.slice(dot + 1).split('|');
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    throw new Error('The export is damaged');
  }
  let iv;
  let ciphertext;
  let mac;
  try {
    [iv, ciphertext, mac] = parts.map((part) => fromBase64(part));
  } catch {
    throw new Error('The export is damaged');
  }
  if (iv.length !== 16 || mac.length !== 32 || ciphertext.length === 0 || ciphertext.length % 16) {
    throw new Error('The export is damaged');
  }
  return { iv, ciphertext, mac };
}

/** Thrown when the MAC does not verify: a wrong key, or an altered value. */
export class BitwardenMacError extends Error {
  constructor() {
    super('The value does not match its authentication code');
    this.name = 'BitwardenMacError';
  }
}

/**
 * Decrypt one EncString. The MAC is checked first and the ciphertext is not
 * touched unless it verifies, so a tampered file never reaches the padding
 * check.
 * @param {string} value
 * @param {{ encKey: Uint8Array, macKey: Uint8Array }} keys
 * @returns {Promise<string>}
 */
export async function decryptBitwardenEncString(value, keys) {
  const { iv, ciphertext, mac } = parseBitwardenEncString(value);
  const macData = new Uint8Array(iv.length + ciphertext.length);
  macData.set(iv, 0);
  macData.set(ciphertext, iv.length);
  if (!(await hmacSha256Verify(keys.macKey, mac, macData))) throw new BitwardenMacError();
  return utf8Decode(await aesCbcDecrypt(keys.encKey, iv, ciphertext));
}

/**
 * Open a password-protected export and return the unencrypted export inside,
 * as text.
 *
 * Throws with a message a person can act on: a wrong password, settings this
 * cannot honour, or a file that was damaged. In every one of those cases
 * nothing has been read out of it.
 *
 * @param {Object} file the parsed export
 * @param {string} password the password chosen when the file was exported
 * @param {{ onProgress?: (fraction: number) => void }} [options]
 * @returns {Promise<string>}
 */
export async function openBitwardenProtectedExport(file, password, options = {}) {
  if (!isBitwardenProtectedExport(file)) {
    throw new Error('Not a Bitwarden password-protected export');
  }
  if (
    typeof file.salt !== 'string' ||
    !file.salt ||
    typeof file.encKeyValidation_DO_NOT_EDIT !== 'string'
  ) {
    throw new Error('The export is damaged');
  }
  const config = bitwardenKdfConfig(file);
  if (!config) {
    throw new Error(
      'This export uses key derivation settings outside what Bitwarden itself writes, so it was not opened.'
    );
  }
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Enter the password this file was exported with');
  }

  const keys = await stretchBitwardenKey(
    await deriveBitwardenKeyMaterial(password, file.salt, config, options)
  );

  try {
    await decryptBitwardenEncString(file.encKeyValidation_DO_NOT_EDIT, keys);
  } catch (err) {
    if (err instanceof BitwardenMacError) {
      throw new Error(
        'That is not the password this file was exported with. It is the file password chosen in Bitwarden at export time, not your Bitwarden master password.'
      );
    }
    throw err;
  }

  try {
    return await decryptBitwardenEncString(file.data, keys);
  } catch (err) {
    if (err instanceof BitwardenMacError) {
      // The password is right, since the validation value opened, so only the
      // data itself can be at fault.
      throw new Error('The export was altered or damaged after it was written');
    }
    throw err;
  }
}
