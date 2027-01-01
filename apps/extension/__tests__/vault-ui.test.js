/**
 * Tests for the vault UI's pure helpers — search and master-password strength.
 * @module __tests__/vault-ui.test
 */

import { describe, it, expect, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({ default: {} }));

import { filterItems, foldersIn, pageOf, rowOf } from '../src/lib/vault-list.js';
import { assessPassword } from '../src/popup/components/vault/VaultUnlock.jsx';

const items = [
  {
    id: '1',
    type: 'login',
    name: 'GitHub',
    notes: '',
    login: { username: 'anthony', uris: [{ uri: 'https://github.com' }] },
  },
  {
    id: '2',
    type: 'card',
    name: 'Travel Visa',
    notes: 'expires soon',
    card: { cardholderName: 'A Ettinger', brand: 'Visa' },
  },
  {
    id: '3',
    type: 'identity',
    name: 'Home',
    notes: '',
    identity: { email: 'me@example.com', firstName: 'Ada', lastName: 'Lovelace' },
  },
];

describe('filterItems', () => {
  it('returns everything for an empty query', () => {
    expect(filterItems(items, '')).toHaveLength(3);
    expect(filterItems(items, '   ')).toHaveLength(3);
  });

  it('matches on name, case-insensitively', () => {
    expect(filterItems(items, 'github')).toHaveLength(1);
    expect(filterItems(items, 'GITHUB')[0].id).toBe('1');
  });

  it('matches on a login username', () => {
    expect(filterItems(items, 'anthony')[0].id).toBe('1');
  });

  it('matches on the website, which is how people look a login up', () => {
    expect(filterItems(items, 'github.com')[0].id).toBe('1');
  });

  it('matches on an identity email and name', () => {
    expect(filterItems(items, 'lovelace')[0].id).toBe('3');
    expect(filterItems(items, 'me@example')[0].id).toBe('3');
  });

  it('matches on a card brand and cardholder', () => {
    expect(filterItems(items, 'visa').map((i) => i.id)).toContain('2');
    expect(filterItems(items, 'ettinger')[0].id).toBe('2');
  });

  it('matches on notes', () => {
    expect(filterItems(items, 'expires')[0].id).toBe('2');
  });

  it('returns nothing when nothing matches', () => {
    expect(filterItems(items, 'zzzz')).toEqual([]);
  });

  it('does not blow up on items missing field groups', () => {
    const sparse = [{ id: '9', type: 'note', name: 'Just a note' }];
    expect(filterItems(sparse, 'note')).toHaveLength(1);
    expect(filterItems(sparse, 'nothing')).toHaveLength(0);
  });
});

describe('a login that is only a passkey', () => {
  const item = {
    id: 'p',
    type: 'login',
    name: 'Shop',
    login: { username: '', fido2Credentials: [{ userName: 'ann@example.com', rpId: 'shop.test' }] },
  };
  it('is found by its account and shows it', () => {
    expect(filterItems([item], 'Ann@Example.com')).toEqual([item]);
    expect(rowOf(item).subtitle).toBe('ann@example.com');
  });
});

describe('assessPassword', () => {
  it('says nothing for an empty password', () => {
    expect(assessPassword('')).toMatchObject({ score: 0, label: '' });
  });

  it('rates a very short password weak without demanding a minimum length', () => {
    const result = assessPassword('Ab1!xy');
    expect(result.label).toBe('Weak');
    expect(result.hint).not.toMatch(/at least/);
  });

  it('accepts an eleven-character password as a normal rating', () => {
    const result = assessPassword('5stringerSS');
    expect(result.label).toBe('Fair');
    expect(result.score).toBeGreaterThanOrEqual(3);
  });

  it('rates a long mixed password highly', () => {
    const result = assessPassword('correct-horse-Battery-9-staple!');
    expect(result.score).toBeGreaterThanOrEqual(4);
    expect(['Good', 'Strong']).toContain(result.label);
  });

  it('rates a long but monotonous password lower than a mixed one', () => {
    const plain = assessPassword('aaaaaaaaaaaaaaaaaaaa');
    const mixed = assessPassword('aA1!aaaaaaaaaaaaaaaa');
    expect(plain.score).toBeLessThan(mixed.score);
  });

  it('is never negative or above five', () => {
    for (const pw of ['', 'a', 'abcdefghijkl', 'aA1!'.repeat(20)]) {
      const { score } = assessPassword(pw);
      expect(score).toBeGreaterThanOrEqual(0);
      expect(score).toBeLessThanOrEqual(5);
    }
  });
});

describe('a page of the list', () => {
  const secret = {
    id: '4',
    type: 'login',
    name: 'Bank',
    favorite: true,
    folder: 'Money',
    reprompt: 1,
    login: {
      username: 'ann',
      password: 'hunter2',
      totp: 'SEED',
      fido2Credentials: [{ keyValue: 'PRIVATE' }],
    },
  };
  const all = [...items, secret];

  it('holds no secret', () => {
    const { rows } = pageOf([
      secret,
      { id: '5', type: 'card', name: 'Visa', card: { number: '4111111111111111', code: '999' } },
    ]);
    const text = JSON.stringify(rows);
    for (const hidden of ['hunter2', 'SEED', 'PRIVATE', '41111111', '999']) {
      expect(text).not.toContain(hidden);
    }
    expect(rows[0]).toMatchObject({ passkey: true, reprompt: true, canCopyPassword: true });
    expect(rows[1].subtitle).toBe('•••• 1111');
  });

  it('filters by type, folder and favourites, and says how many there are', () => {
    expect(pageOf(all, { type: 'login' }).total).toBe(2);
    expect(pageOf(all, { folder: 'Money' }).rows.map((r) => r.id)).toEqual(['4']);
    expect(pageOf(all, { favorites: true }).rows.map((r) => r.id)).toEqual(['4']);
    expect(pageOf(all, { limit: 1 })).toMatchObject({ total: 4, rows: [{ id: '1' }] });
    expect(pageOf(all, { limit: 1, offset: 1 }).rows[0].id).toBe('2');
  });

  it('knows the folders in use', () => {
    expect(foldersIn(all)).toEqual([{ name: 'Money', count: 1 }]);
    expect(rowOf(items[0]).folder).toBe('');
  });
});

describe('editing a login keeps all of it', async () => {
  const { uriRows, cleanUriRows, fieldRows, cleanFieldRows, URI_MATCH_OPTIONS } =
    await import('../src/popup/components/vault/VaultItemEditor.jsx');

  it('shows every website with its rule, and always one row to type in', () => {
    expect(uriRows(undefined)).toEqual([{ uri: '', match: 'domain' }]);
    expect(uriRows([])).toEqual([{ uri: '', match: 'domain' }]);
    expect(
      uriRows([
        'https://a.example',
        { uri: 'https://b.example/login', match: 'exact' },
        { uri: 'https://c.example' },
      ])
    ).toEqual([
      { uri: 'https://a.example', match: 'domain' },
      { uri: 'https://b.example/login', match: 'exact' },
      { uri: 'https://c.example', match: 'domain' },
    ]);
  });

  it('saves them all back, trimmed, dropping the blank ones', () => {
    const rows = [
      { uri: ' https://a.example ', match: 'domain' },
      { uri: '', match: 'domain' },
      { uri: 'https://b.example/login', match: 'exact' },
    ];
    expect(cleanUriRows(rows)).toEqual([
      { uri: 'https://a.example', match: 'domain' },
      { uri: 'https://b.example/login', match: 'exact' },
    ]);
    // An unedited login comes back exactly as it went in.
    const stored = [
      { uri: 'https://a.example', match: 'host' },
      { uri: '^https://x', match: 'regex' },
    ];
    expect(cleanUriRows(uriRows(stored))).toEqual(stored);
  });

  it('offers every rule the matcher enforces', async () => {
    const { URI_MATCH_RULES } = await import('../src/autofill/match.js');
    expect(URI_MATCH_OPTIONS.map((o) => o.value).sort()).toEqual([...URI_MATCH_RULES].sort());
  });

  it('round-trips custom fields, hidden ones included', () => {
    const stored = [
      { name: 'PIN', value: '1234', type: 'hidden', hidden: true },
      { name: 'Member no', value: 'A-4417', type: 'text' },
      { name: 'Paperless', value: 'true', type: 'boolean' },
    ];
    expect(cleanFieldRows(fieldRows(stored))).toEqual(stored);
    expect(fieldRows(undefined)).toEqual([]);
    expect(fieldRows([null, 'x', { name: 'ok' }])).toEqual([
      { name: 'ok', value: '', type: 'text' },
    ]);
  });

  it('drops an empty custom field and keeps `hidden` in step with the type', () => {
    const rows = [
      { name: ' Answer ', value: ' Rex ', type: 'hidden' },
      { name: '', value: '', type: 'text' },
      { name: 'Was hidden', value: 'v', type: 'text', hidden: true },
    ];
    expect(cleanFieldRows(rows)).toEqual([
      { name: 'Answer', value: ' Rex ', type: 'hidden', hidden: true },
      { name: 'Was hidden', value: 'v', type: 'text' },
    ]);
  });
});

describe('describing an import before it is made', async () => {
  const { describeImport, sourceFromHash } = await import('../src/options/VaultImport.jsx');

  it('says what will be imported', () => {
    const parsed = {
      items: [
        { type: 'login' },
        { type: 'login' },
        { type: 'card' },
        { type: 'identity' },
        { type: 'key' },
      ],
      skipped: [],
    };
    expect(describeImport(parsed)).toMatchObject({
      total: 5,
      counts: ['2 logins', '1 card', '1 identity', '1 key'],
      notes: [],
    });
  });

  it('says what comes across and what cannot', () => {
    const parsed = {
      items: [{ type: 'login' }],
      skipped: [{ row: 3, reason: 'Unknown Bitwarden item type 9' }],
      summary: {
        inFolders: 4,
        folderCount: 2,
        passkeys: 1,
        attachments: 2,
        customFields: 3,
        totp: 1,
      },
    };
    const described = describeImport(parsed);
    expect(described.notes[0]).toBe(
      '4 items keep their folders (2 folders).'
    );
    expect(described.notes[1]).toMatch(/^1 login has a passkey, which will work/);
    expect(described.notes[2]).toMatch(/^2 items have file attachments/);
    expect(described.notes[3]).toBe('3 custom fields are kept.');
    expect(described.notes[4]).toBe('1 authenticator key is kept.');
    const marked = describeImport({ items: [{ type: 'login' }], summary: { reprompt: 2 } });
    expect(marked.notes[0]).toMatch(/^2 items were set to ask for your master password again/);
    expect(marked.notes[0]).toMatch(/ask for your vault password here/);
    expect(described.skipped).toHaveLength(1);
  });

  it('copes with nothing', () => {
    expect(describeImport(null)).toEqual({ total: 0, counts: [], notes: [], skipped: [] });
  });

  it('reads the source the popup linked to', () => {
    expect(sourceFromHash('#import-bitwarden')).toBe('bitwarden');
    expect(sourceFromHash('#import-opencreds')).toBe('opencreds');
    expect(sourceFromHash('#import-csv')).toBe('csv');
    expect(sourceFromHash('#import')).toBe('bitwarden');
    expect(sourceFromHash('#import-<script>')).toBe('bitwarden');
    expect(sourceFromHash('')).toBe('bitwarden');
  });
});
