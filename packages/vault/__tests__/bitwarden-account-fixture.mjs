/**
 * A Bitwarden account and the server behind it, for tests.
 *
 * Written with node:crypto rather than this package's own code, so what is
 * tested is agreement with Bitwarden's format and not with itself. The shapes
 * follow what a real server sent for an account filled by Bitwarden's CLI.
 */
import {
  constants,
  createCipheriv,
  createHmac,
  generateKeyPairSync,
  pbkdf2Sync,
  publicEncrypt,
  randomBytes,
  randomUUID,
} from 'node:crypto';

const expand = (key, info) =>
  createHmac('sha256', key)
    .update(Buffer.concat([Buffer.from(info), Buffer.from([1])]))
    .digest();

/** Encrypt under 64 bytes: 32 for AES, 32 for the MAC. */
export function seal(plaintext, key) {
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', key.subarray(0, 32), iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]);
  const mac = createHmac('sha256', key.subarray(32))
    .update(Buffer.concat([iv, ct]))
    .digest();
  return `2.${[iv, ct, mac].map((part) => part.toString('base64')).join('|')}`;
}

/** Encrypt the strings a server never sees in the clear. */
function sealDeep(value, key) {
  if (typeof value === 'string') return seal(value, key);
  if (Array.isArray(value)) return value.map((inner) => sealDeep(inner, key));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, inner]) => [
      name,
      /Date$/.test(name) ? inner : sealDeep(inner, key),
    ])
  );
}

/**
 * @param {{ email: string, password: string, items: Object[], folders?: string[],
 *   twoFactorCode?: string, deviceCode?: string, orgItems?: Object[] }} options
 */
export function bitwardenAccount(options) {
  const { email, password, items, folders = [], orgItems = [] } = options;
  const iterations = 600_000;
  const master = pbkdf2Sync(password, email, iterations, 32, 'sha256');
  const hash = pbkdf2Sync(master, password, 1, 32, 'sha256').toString('base64');
  const userKey = randomBytes(64);
  const wrappedKey = seal(userKey, Buffer.concat([expand(master, 'enc'), expand(master, 'mac')]));

  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const orgKey = randomBytes(64);
  const orgId = randomUUID();
  const wrappedOrgKey = publicEncrypt(
    { key: rsa.publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
    orgKey
  ).toString('base64');

  const folderRows = folders.map((name) => ({ id: randomUUID(), name: seal(name, userKey), plain: name }));
  const cipher = (item, outer, extra = {}) => {
    const { type, folder, deletedDate = null, viewPassword = true, ownKey = true, ...secret } = item;
    const key = ownKey ? randomBytes(64) : outer;
    return {
      id: randomUUID(),
      type,
      favorite: false,
      reprompt: 0,
      organizationId: null,
      folderId: folderRows.find((row) => row.plain === folder)?.id ?? null,
      collectionIds: [],
      creationDate: '2026-01-02T03:04:05.000Z',
      revisionDate: '2026-02-03T04:05:06.000Z',
      deletedDate,
      viewPassword,
      key: ownKey ? seal(key, outer) : null,
      ...sealDeep(secret, key),
      ...extra,
    };
  };
  const sync = {
    object: 'sync',
    profile: {
      email,
      key: wrappedKey,
      privateKey: seal(rsa.privateKey.export({ type: 'pkcs8', format: 'der' }), userKey),
      organizations: orgItems.length ? [{ id: orgId, name: 'Org', key: `4.${wrappedOrgKey}` }] : [],
    },
    folders: folderRows.map(({ id, name }) => ({ id, name })),
    collections: [{ id: 'c-1', organizationId: orgId, name: seal('Team', orgKey) }],
    ciphers: [
      ...items.map((item) => cipher(item, userKey)),
      ...orgItems.map((item) => cipher(item, orgKey, { organizationId: orgId, collectionIds: ['c-1'] })),
    ],
  };

  /** Every request body and path, to check what was and was not sent. */
  const seen = [];
  const paths = [];
  const refuse = (message, extra = {}) => ({
    status: 400,
    body: { error: 'invalid_grant', ErrorModel: { Message: message, Object: 'error' }, ...extra },
  });

  function answer(path, body, headers) {
    seen.push(body || '');
    paths.push(path);
    if (path.endsWith('/accounts/prelogin')) {
      return { status: 200, body: { kdf: 0, kdfIterations: iterations, kdfMemory: null, kdfParallelism: null } };
    }
    if (path.endsWith('/connect/token')) {
      const form = new URLSearchParams(body);
      if (!headers['bitwarden-client-version']) return refuse('No client version header found');
      if (form.get('username') !== email || form.get('password') !== hash) {
        return refuse('Username or password is incorrect. Try again.');
      }
      if (options.twoFactorCode) {
        if (!form.get('twoFactorToken')) {
          return refuse('Two factor required.', { TwoFactorProviders2: { 0: null, 1: { Email: 'm***@x' }, 7: {} } });
        }
        if (form.get('twoFactorToken') !== options.twoFactorCode) return refuse('Two-step token is invalid. Try again.');
      }
      if (options.deviceCode && form.get('newDeviceOtp') !== options.deviceCode) {
        return refuse(form.get('newDeviceOtp') ? 'invalid new device otp' : 'new device verification required');
      }
      return { status: 200, body: { access_token: 'token-1', token_type: 'Bearer', Key: wrappedKey, Kdf: 0 } };
    }
    if (path.endsWith('/two-factor/send-email-login')) return { status: 200, body: null };
    if (path.endsWith('/sync') && headers.authorization === 'Bearer token-1') return { status: 200, body: sync };
    return { status: 404, body: {} };
  }

  /** A `fetch` that reaches only this server. */
  const fetch = async (url, init = {}) => {
    const headers = Object.fromEntries(
      Object.entries(init.headers || {}).map(([name, value]) => [name.toLowerCase(), value])
    );
    const { status, body } = answer(new URL(url).pathname, init.body, headers);
    return { ok: status === 200, status, text: async () => JSON.stringify(body) };
  };

  return { answer, fetch, seen, paths, sync };
}
