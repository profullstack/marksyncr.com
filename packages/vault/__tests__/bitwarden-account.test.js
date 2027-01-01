import { describe, expect, it } from 'vitest';
import { openBitwardenAccount } from '../src/index.js';
import { bitwardenAccount } from './bitwarden-account-fixture.mjs';

const EMAIL = 'ann@example.com';
const PASSWORD = 'correct horse';
const DEVICE = '5f0e6d3c-1111-4222-8333-444455556666';
const open = (server, password = PASSWORD) =>
  openBitwardenAccount({ email: ` ${EMAIL.toUpperCase()} `, password, deviceId: DEVICE, fetch: server.fetch });
const account = (extra) => bitwardenAccount({ email: EMAIL, password: PASSWORD, items: [], ...extra });

describe('a Bitwarden account', () => {
  it('comes across whole, passkey included, leaving the trash behind', async () => {
    const passkey = {
      credentialId: '7d6c5b4a-3f2e-4d1c-8b9a-0f1e2d3c4b5a', keyType: 'public-key', keyAlgorithm: 'ECDSA',
      keyCurve: 'P-256', keyValue: 'a2V5', rpId: 'shop.test', userHandle: 'dTE', userName: 'ann', counter: '0',
      rpName: 'Shop', userDisplayName: 'Ann', discoverable: 'true', creationDate: '2026-01-02T03:04:05.000Z',
    };
    const server = account({
      folders: ['Work'],
      items: [
        {
          type: 1, name: 'Shop', folder: 'Work', notes: '2.50 each',
          login: { username: 'ann', password: 'pw', totp: 'JBSWY3DP', uris: [{ uri: 'https://shop.test', match: 3 }], fido2Credentials: [passkey] },
          fields: [{ type: 1, name: 'PIN', value: '0042' }],
          passwordHistory: [{ password: 'older', lastUsedDate: '2025-01-01T00:00:00.000Z' }],
        },
        { type: 3, name: 'Visa', ownKey: false, card: { number: '4111111111111111', expMonth: '9', expYear: '2031', code: '123' } },
        { type: 4, name: 'Me', identity: { firstName: 'Ann', state: 'CA' } },
        { type: 1, name: 'Gone', deletedDate: '2026-03-01T00:00:00.000Z', login: { username: 'x', password: 'x' } },
      ],
    });
    const session = open(server);
    expect(await session.signIn()).toEqual({ status: 'ok' });
    const { items, skipped, summary } = await session.download();

    expect(skipped).toEqual([]);
    expect(items.map((item) => item.name)).toEqual(['Shop', 'Visa', 'Me']);
    const [login, card, identity] = items;
    expect(login).toMatchObject({
      id: server.sync.ciphers[0].id, folder: 'Work', notes: '2.50 each',
      login: { username: 'ann', password: 'pw', totp: 'JBSWY3DP', uris: [{ uri: 'https://shop.test', match: 'exact' }] },
      history: [{ password: 'older' }],
    });
    expect(login.login.fido2Credentials[0]).toMatchObject({ rpId: 'shop.test', keyValue: 'a2V5' });
    expect(login.fields[0]).toMatchObject({ name: 'PIN', value: '0042' });
    expect(card.card).toMatchObject({ number: '4111111111111111', code: '123' });
    expect(identity.identity).toMatchObject({ firstName: 'Ann', state: 'CA' });
    expect(summary.passkeys).toBe(1);
    expect(server.seen.join('\n')).not.toContain(PASSWORD);
  });

  it('includes what an organisation shares, but not a password it hides', async () => {
    const server = account({
      orgItems: [
        { type: 1, name: 'Team', login: { username: 't', password: 'team-pw' } },
        { type: 1, name: 'Hidden', viewPassword: false, login: { username: 'h', password: 'hidden-pw' } },
      ],
    });
    const session = open(server);
    await session.signIn();
    const { items, skipped } = await session.download();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ name: 'Team', folder: 'Team', login: { password: 'team-pw' } });
    expect(skipped[0].reason).toMatch(/hides the password/);
  });

  it('leaves out one altered item and keeps the rest', async () => {
    const server = account({
      items: ['A', 'B'].map((name) => ({ type: 2, name, notes: 'n' })),
    });
    server.sync.ciphers[0].name = server.sync.ciphers[1].name;
    const session = open(server);
    await session.signIn();
    const { items, skipped } = await session.download();
    expect(items.map((item) => item.name)).toEqual(['B']);
    expect(skipped).toEqual([{ row: 1, reason: 'Could not be decrypted' }]);
  });

  it('asks for a two-step code, by the methods that can be typed', async () => {
    const server = account({ twoFactorCode: '123456' });
    const session = open(server);
    expect(await session.signIn()).toEqual({ status: 'two-factor', methods: ['authenticator', 'email'] });
    await expect(session.signIn({ method: 'authenticator', code: '000000' })).rejects.toThrow(/invalid/);
    await session.sendEmailCode();
    expect(await session.signIn({ method: 'email', code: '123 456' })).toEqual({ status: 'ok' });
    expect(new URLSearchParams(server.seen.at(-1)).get('twoFactorProvider')).toBe('1');
  });

  it('asks for the emailed code when Bitwarden does not know the device', async () => {
    const session = open(account({ deviceCode: '998877' }));
    expect(await session.signIn()).toEqual({ status: 'device-code' });
    expect(await session.signIn({ deviceCode: ' 998877 ' })).toEqual({ status: 'ok' });
  });

  it('says what to check when the password is refused, or the network is down', async () => {
    await expect(open(account(), 'nope').signIn()).rejects.toMatchObject({ code: 'bad-password' });
    const offline = { fetch: async () => Promise.reject(new TypeError('Failed to fetch')) };
    await expect(open(offline).signIn()).rejects.toMatchObject({ code: 'offline' });
  });

  it('points to the export file for a key it cannot open', async () => {
    const server = account();
    server.sync.userDecryption = { masterPasswordUnlock: { masterKeyEncryptedUserKey: '7.AAAA' } };
    const session = open(server);
    await session.signIn();
    await expect(session.download()).rejects.toMatchObject({ code: 'unsupported' });
  });
});
