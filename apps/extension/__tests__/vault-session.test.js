/**
 * Tests for the extension's vault session.
 *
 * The properties that matter here are about *where the key lives*: in session
 * storage so it survives a service-worker restart, out of local storage so it
 * never touches disk, and gone on lock, auto-lock and sign-out.
 * @module __tests__/vault-session.test
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockBrowser, localRef, sessionRef, alarmRef } = vi.hoisted(() => {
  const localRef = { data: {} };
  const sessionRef = { data: {}, supported: true, accessLevel: null };
  const alarmRef = { alarms: {} };

  const area = (ref) => ({
    get: vi.fn(async (key) =>
      typeof key === 'string' ? (key in ref.data ? { [key]: ref.data[key] } : {}) : { ...ref.data }
    ),
    set: vi.fn(async (obj) => {
      Object.assign(ref.data, obj);
    }),
    remove: vi.fn(async (key) => {
      for (const k of [].concat(key)) delete ref.data[k];
    }),
    clear: vi.fn(async () => {
      ref.data = {};
    }),
  });

  const mockBrowser = {
    storage: {
      local: area(localRef),
      session: {
        ...area(sessionRef),
        setAccessLevel: vi.fn(async ({ accessLevel }) => {
          sessionRef.accessLevel = accessLevel;
        }),
      },
    },
    alarms: {
      create: vi.fn(async (name, opts) => {
        alarmRef.alarms[name] = opts;
      }),
      clear: vi.fn(async (name) => {
        delete alarmRef.alarms[name];
      }),
    },
  };
  return { mockBrowser, localRef, sessionRef, alarmRef };
});

vi.mock('webextension-polyfill', () => ({ default: mockBrowser }));

// The API layer is mocked: these tests are about session handling, not HTTP.
const { serverRef } = vi.hoisted(() => ({ serverRef: { meta: null, items: [], nextId: 1 } }));
vi.mock('../src/lib/vault-api.js', () => ({
  fetchVaultMeta: vi.fn(async () =>
    serverRef.meta ? { exists: true, meta: serverRef.meta } : { exists: false, meta: null }
  ),
  saveVaultMeta: vi.fn(async (meta) => {
    serverRef.meta = meta;
    return true;
  }),
  fetchVaultItems: vi.fn(async ({ trash, since, onServerTime } = {}) => {
    onServerTime?.(new Date().toISOString());
    return serverRef.items
      .filter((row) => Boolean(row.deleted_at) === Boolean(trash))
      .filter((row) => !since || !row.updated_at || row.updated_at > since)
      .map((row) => ({ ...row }));
  }),
  createVaultItem: vi.fn(async (row) => {
    // Mirrors the real route: the id is chosen by the client, so a second
    // create of the same id is a 409 rather than a duplicate row. Import
    // resume depends on that being reported as a conflict, not an error.
    if (serverRef.items.some((r) => r.id === row.id)) return { conflict: true };
    const stored = { ...row, revision: 1, deleted_at: null };
    serverRef.items.push(stored);
    return stored;
  }),
  createVaultItems: vi.fn(async (rows) => {
    // Mirrors the real batch route: ON CONFLICT DO NOTHING, so an id that is
    // already stored is skipped and counted as already-present rather than
    // failing the whole batch. That is what makes a re-run resume.
    let created = 0;
    let already = 0;
    for (const row of rows) {
      if (serverRef.items.some((r) => r.id === row.id)) {
        already += 1;
        continue;
      }
      serverRef.items.push({ ...row, revision: 1, deleted_at: null });
      created += 1;
    }
    return { created, already };
  }),
  updateVaultItem: vi.fn(async (id, row) => {
    const existing = serverRef.items.find((r) => r.id === id);
    if (!existing) return null;
    if (existing.revision !== row.revision) return { conflict: true };
    Object.assign(existing, row, { revision: existing.revision + 1 });
    return existing;
  }),
  patchVaultItem: vi.fn(async (id, action) => {
    const existing = serverRef.items.find((r) => r.id === id);
    if (!existing) return false;
    existing.deleted_at = action === 'trash' ? new Date().toISOString() : null;
    existing.revision += 1;
    return true;
  }),
  deleteVaultItem: vi.fn(async (id) => {
    serverRef.items = serverRef.items.filter((r) => r.id !== id);
    return true;
  }),
}));

// The copy on this device, which outlives a worker restart.
const { diskRef } = vi.hoisted(() => ({ diskRef: {} }));
vi.mock('../src/lib/vault-disk.js', () => ({
  readVaultCopy: vi.fn(async () => diskRef.copy),
  writeVaultCopy: vi.fn(async (sealed) => {
    diskRef.copy = sealed;
  }),
  readVaultMeta: vi.fn(async () => diskRef.meta),
  writeVaultMeta: vi.fn(async (meta) => {
    diskRef.meta = meta;
  }),
}));

async function loadModule() {
  vi.resetModules();
  return import('../src/background/vault-session.js');
}

const PASSWORD = 'a-long-enough-master-password';

beforeEach(() => {
  localRef.data = {};
  sessionRef.data = {};
  sessionRef.accessLevel = null;
  alarmRef.alarms = {};
  serverRef.meta = null;
  serverRef.items = [];
  delete diskRef.copy;
  delete diskRef.meta;
});

describe('setup and unlock', () => {
  it('creates a vault, unlocks it, and returns a recovery key once', async () => {
    const mod = await loadModule();
    const res = await mod.setupVault(PASSWORD);

    expect(res.success).toBe(true);
    expect(res.unlocked).toBe(true);
    expect(res.recoveryKey).toMatch(/^[0-9A-F-]+$/);
    expect((await mod.getVaultStatus()).unlocked).toBe(true);
  }, 30_000);

  it('refuses to create a second vault over an existing one', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    const again = await mod.setupVault('another-password-entirely');
    expect(again.success).toBe(false);
    expect(again.error).toMatch(/already exists/);
  }, 30_000);

  it('unlocks with the right password after a lock', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    await mod.lockVault();
    expect((await mod.getVaultStatus()).unlocked).toBe(false);

    expect((await mod.unlock(PASSWORD)).success).toBe(true);
    expect((await mod.getVaultStatus()).unlocked).toBe(true);
  }, 30_000);

  it('rejects the wrong password', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    await mod.lockVault();

    const res = await mod.unlock('not the password');
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/Incorrect password/);
    expect((await mod.getVaultStatus()).unlocked).toBe(false);
  }, 30_000);

  it('reports that no vault exists before setup', async () => {
    const mod = await loadModule();
    const status = await mod.getVaultStatus();
    expect(status.exists).toBe(false);
    expect(status.unlocked).toBe(false);
  });
});

describe('where the key lives', () => {
  it('keeps the unlocked key in session storage, never in local', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);

    // Session storage is memory-only and cleared when the browser closes.
    expect(Object.keys(sessionRef.data)).toContain('vault-user-key');
    // Local storage is on disk — the key must never be written there.
    expect(JSON.stringify(localRef.data)).not.toContain('vault-user-key');
  }, 30_000);

  it('never stores the master password anywhere', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);

    expect(JSON.stringify(localRef.data)).not.toContain(PASSWORD);
    expect(JSON.stringify(sessionRef.data)).not.toContain(PASSWORD);
    expect(JSON.stringify(serverRef.meta)).not.toContain(PASSWORD);
  }, 30_000);

  it('restricts session storage to trusted contexts, so content scripts cannot read it', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    expect(sessionRef.accessLevel).toBe('TRUSTED_CONTEXTS');
  }, 30_000);

  it('survives a service-worker restart', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);

    // Re-importing the module is what a worker restart looks like: module state
    // is gone, session storage is not.
    const restarted = await loadModule();
    expect((await restarted.getVaultStatus()).unlocked).toBe(true);
  }, 30_000);

  it('forgets the key on lock', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    await mod.lockVault();
    expect(sessionRef.data['vault-user-key']).toBeUndefined();
  }, 30_000);
});

describe('auto-lock', () => {
  it('stays unlocked until the browser closes unless told otherwise', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    expect(alarmRef.alarms['marksyncr-vault-autolock']).toBeUndefined();
    expect((await mod.getVaultStatus()).lockMinutes).toBe(0);
  }, 30_000);

  it('ignores an alarm left behind by a version that locked after 15 minutes', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    await mod.onVaultLockAlarm();
    expect((await mod.getVaultStatus()).unlocked).toBe(true);
    await mod.setVaultPrefs({ lockMinutes: 5 });
    await mod.onVaultLockAlarm();
    expect((await mod.getVaultStatus()).unlocked).toBe(false);
  }, 30_000);

  it('arms an alarm when a timeout was chosen', async () => {
    const mod = await loadModule();
    await mod.setVaultPrefs({ lockMinutes: 15 });
    await mod.setupVault(PASSWORD);
    expect(alarmRef.alarms['marksyncr-vault-autolock']).toBeDefined();
  }, 30_000);

  it('uses an alarm and not a timer, so it survives the worker dying', async () => {
    const mod = await loadModule();
    await mod.setVaultPrefs({ lockMinutes: 15 });
    await mod.setupVault(PASSWORD);
    expect(mockBrowser.alarms.create).toHaveBeenCalledWith(
      'marksyncr-vault-autolock',
      expect.objectContaining({ delayInMinutes: expect.any(Number) })
    );
  }, 30_000);

  it('clears the alarm on lock', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    await mod.lockVault();
    expect(alarmRef.alarms['marksyncr-vault-autolock']).toBeUndefined();
  }, 30_000);

  it('arms no alarm when the timeout is "never"', async () => {
    const mod = await loadModule();
    await mod.setVaultPrefs({ lockMinutes: 0 });
    await mod.setupVault(PASSWORD);
    expect(alarmRef.alarms['marksyncr-vault-autolock']).toBeUndefined();
  }, 30_000);

  it('recognises its own alarm and no other', async () => {
    const mod = await loadModule();
    expect(mod.isVaultLockAlarm('marksyncr-vault-autolock')).toBe(true);
    expect(mod.isVaultLockAlarm('marksyncr-auto-sync')).toBe(false);
  });
});

describe('items', () => {
  it('reports a failed load instead of an empty vault', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    const { fetchVaultItems } = await import('../src/lib/vault-api.js');
    fetchVaultItems.mockRejectedValueOnce(new Error('MarkSyncr could not load your vault (502).'));
    const res = await mod.getUnlockedItems();
    expect(res).toMatchObject({ success: false });
    expect(res.items).toBeUndefined();
    expect(res.error).toMatch(/502/);
    // And the failure is not remembered.
    expect((await mod.getUnlockedItems()).success).toBe(true);
  }, 30_000);

  it('loads once for everyone who asks at the same time', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    const { fetchVaultItems } = await import('../src/lib/vault-api.js');
    fetchVaultItems.mockClear();
    await Promise.all([mod.getUnlockedItems(), mod.getUnlockedItems(), mod.getUnlockedItems()]);
    expect(fetchVaultItems).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('refuses to list while locked', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    await mod.lockVault();

    const res = await mod.listItems();
    expect(res.success).toBe(false);
    expect(res.locked).toBe(true);
  }, 30_000);

  it('round-trips an item through encryption', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);

    const item = mod.buildItem('login', {
      name: 'GitHub',
      login: { username: 'anthony', password: 'hunter2' },
    });
    expect((await mod.saveItem(item)).success).toBe(true);

    const { items } = await mod.listItems();
    expect(items).toHaveLength(1);
    expect(items[0].name).toBe('GitHub');
    expect(items[0].login.password).toBe('hunter2');
  }, 30_000);

  it('stores only ciphertext on the server', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    await mod.saveItem(
      mod.buildItem('login', { name: 'My Bank', login: { username: 'me', password: 'hunter2' } })
    );

    const wire = JSON.stringify(serverRef.items);
    expect(wire).not.toContain('hunter2');
    expect(wire).not.toContain('My Bank');
  }, 30_000);

  it('reports a conflict rather than overwriting another device', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    await mod.saveItem(mod.buildItem('login', { name: 'GitHub' }));

    const { items } = await mod.listItems();
    const stale = { ...items[0], revision: 99 };

    const res = await mod.saveItem(stale);
    expect(res.success).toBe(false);
    expect(res.conflict).toBe(true);
  }, 30_000);

  it('moves to trash, restores, and deletes', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    await mod.saveItem(mod.buildItem('login', { name: 'GitHub' }));

    const { items } = await mod.listItems();
    const id = items[0].id;

    await mod.trashItem(id);
    expect((await mod.listItems()).items).toHaveLength(0);
    expect((await mod.listItems({ trash: true })).items).toHaveLength(1);

    await mod.restoreItem(id);
    expect((await mod.listItems()).items).toHaveLength(1);

    await mod.destroyItem(id);
    expect((await mod.listItems()).items).toHaveLength(0);
    expect((await mod.listItems({ trash: true })).items).toHaveLength(0);
  }, 30_000);

  it('imports many items and reports the count', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);

    const batch = [
      mod.buildItem('login', { name: 'One' }),
      mod.buildItem('login', { name: 'Two' }),
    ];
    const res = await mod.importItems(batch);

    expect(res.success).toBe(true);
    expect(res.imported).toBe(2);
    expect((await mod.listItems()).items).toHaveLength(2);
  }, 30_000);

  /**
   * A database of a few thousand keys is a few thousand POSTs. Blocking the
   * caller for that long is what made a large import impossible: the popup that
   * was awaiting it had already been dismissed, so the result went nowhere. A
   * big import is scheduled and reported through progress instead.
   */
  it('schedules a large import and finishes it in the background', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);

    const batch = Array.from({ length: 120 }, (_, i) =>
      mod.buildItem('login', { name: `Item ${i}` })
    );
    const res = await mod.importItems(batch);

    // Returns immediately, before the writes are done.
    expect(res.success).toBe(true);
    expect(res.started).toBe(true);
    expect(res.total).toBe(120);

    await vi.waitFor(
      () => {
        const { job } = mod.getImportProgress();
        expect(job.running).toBe(false);
      },
      { timeout: 30_000, interval: 50 }
    );

    const { job } = mod.getImportProgress();
    expect(job.imported).toBe(120);
    expect(job.failed).toBe(0);
    expect(job.done).toBe(120);
    expect((await mod.listItems()).items).toHaveLength(120);
  }, 60_000);

  /**
   * The service worker can be killed mid-import and the job is lost with it, so
   * the recovery is to import the same file again. That is only safe if an item
   * already stored counts as done rather than as a failure.
   */
  it('falls back to one request per item against a server with no batch route', async () => {
    // An extension updates before the site does, so for a while the batch route
    // may not exist yet. Losing somebody's import to that would be worse than
    // being slow, so an unsupported batch drops back to single posts.
    const api = await import('../src/lib/vault-api.js');
    api.createVaultItems.mockResolvedValueOnce({ refused: true });

    const mod = await loadModule();
    await mod.setupVault(PASSWORD);

    const batch = Array.from({ length: 120 }, (_, i) =>
      mod.buildItem('login', { name: `Fallback ${i}` })
    );

    await mod.importItems(batch);
    await vi.waitFor(() => expect(mod.getImportProgress().job.running).toBe(false), {
      timeout: 30_000,
      interval: 50,
    });

    const { job } = mod.getImportProgress();
    expect(job.failed).toBe(0);
    expect(job.imported + job.already).toBe(120);
    expect(api.createVaultItem).toHaveBeenCalled();
  });

  it('sends only the refused batch one by one, not the whole import', async () => {
    const api = await import('../src/lib/vault-api.js');
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    api.createVaultItem.mockClear();
    api.createVaultItems.mockResolvedValueOnce({ refused: true });
    await mod.importItems(
      Array.from({ length: 500 }, (_, i) => mod.buildItem('login', { name: `Big ${i}` }))
    );
    await vi.waitFor(() => expect(mod.getImportProgress().job.running).toBe(false), {
      timeout: 30_000,
      interval: 50,
    });
    expect(mod.getImportProgress().job.imported).toBe(500);
    // One batch of at most 200; which one is refused depends on timing.
    expect(api.createVaultItem.mock.calls.length).toBeLessThanOrEqual(200);
  });

  it('is not left "running" when the vault cannot be loaded', async () => {
    const api = await import('../src/lib/vault-api.js');
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    const item = mod.buildItem('login', { name: 'One' });
    api.fetchVaultItems.mockRejectedValueOnce(new Error('Timed out'));
    expect((await mod.importItems([item])).success).toBe(false);
    expect(await mod.importItems([item])).toMatchObject({ success: true, imported: 1 });
  });

  it('knows a card and an identity it already has under another id', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    const make = () => [
      mod.buildItem('card', { name: 'Visa', card: { number: '4111 1111 1111 1111', expMonth: '09', expYear: '2031' } }),
      mod.buildItem('identity', { name: 'Me', identity: { firstName: 'Ann', city: 'Oslo' } }),
    ];
    expect((await mod.importItems(make())).imported).toBe(2);
    const again = make();
    again[0].card = { ...again[0].card, number: '4111111111111111', expMonth: '9', expYear: '31' };
    expect(await mod.importItems(again)).toMatchObject({ imported: 0, already: 2 });
  });

  it('counts already-stored items as present, so re-running resumes', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);

    const batch = Array.from({ length: 120 }, (_, i) =>
      mod.buildItem('login', { name: `Item ${i}` })
    );

    await mod.importItems(batch);
    await vi.waitFor(() => expect(mod.getImportProgress().job.running).toBe(false), {
      timeout: 30_000,
      interval: 50,
    });

    // The same file again: every id is already on the server.
    await mod.importItems(batch);
    await vi.waitFor(() => expect(mod.getImportProgress().job.running).toBe(false), {
      timeout: 30_000,
      interval: 50,
    });

    const { job } = mod.getImportProgress();
    expect(job.already).toBe(120);
    expect(job.imported).toBe(0);
    expect(job.failed).toBe(0);
    // Re-running must not duplicate anything.
    expect((await mod.listItems()).items).toHaveLength(120);
  }, 60_000);

  it('refuses to start a second import while one is running', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);

    const batch = Array.from({ length: 120 }, (_, i) =>
      mod.buildItem('login', { name: `Item ${i}` })
    );
    const first = await mod.importItems(batch);
    expect(first.started).toBe(true);

    const second = await mod.importItems(batch);
    expect(second.success).toBe(false);
    expect(second.error).toMatch(/already running/i);

    await vi.waitFor(() => expect(mod.getImportProgress().job.running).toBe(false), {
      timeout: 30_000,
      interval: 50,
    });
  }, 60_000);
});

describe('buildItem', () => {
  it('creates a new item with an id', async () => {
    const mod = await loadModule();
    const item = mod.buildItem('login', { name: 'New' });
    expect(item.id).toBeTruthy();
    expect(item.name).toBe('New');
  });

  it('keeps the replaced password in history when editing', async () => {
    const mod = await loadModule();
    const original = mod.buildItem('login', { login: { password: 'old-one' } });
    const edited = mod.buildItem('login', { login: { password: 'new-one' } }, original);

    expect(edited.login.password).toBe('new-one');
    expect(edited.history[0].password).toBe('old-one');
    expect(edited.id).toBe(original.id);
  });

  it('does not add history when the password is unchanged', async () => {
    const mod = await loadModule();
    const original = mod.buildItem('login', { name: 'x', login: { password: 'same' } });
    const edited = mod.buildItem(
      'login',
      { name: 'renamed', login: { password: 'same' } },
      original
    );

    expect(edited.history).toHaveLength(0);
    expect(edited.name).toBe('renamed');
  });

  it('keeps the other login fields that were edited alongside the password', async () => {
    // The editor always sends the whole login group, password included, so
    // every login edit takes the password path. That path used to rebuild the
    // group from the stored item, which threw away a changed username, website
    // or authenticator key and saved only the name, the notes and the password.
    const mod = await loadModule();
    const original = mod.buildItem('login', {
      name: 'Site',
      login: {
        username: 'old-user',
        password: 'old-one',
        totp: '',
        uris: [{ uri: 'https://old.example', match: 'domain' }],
      },
    });
    const edited = mod.buildItem(
      'login',
      {
        login: {
          username: 'new-user',
          password: 'new-one',
          totp: 'JBSWY3DPEHPK3PXP',
          uris: [{ uri: 'https://new.example', match: 'exact' }],
        },
      },
      original
    );

    expect(edited.login).toEqual({
      username: 'new-user',
      password: 'new-one',
      totp: 'JBSWY3DPEHPK3PXP',
      uris: [{ uri: 'https://new.example', match: 'exact' }],
    });
    expect(edited.history.map((h) => h.password)).toEqual(['old-one']);

    // The same holds when the password did not change.
    const renamed = mod.buildItem(
      'login',
      { login: { username: 'third', password: 'new-one' } },
      edited
    );
    expect(renamed.login.username).toBe('third');
    expect(renamed.login.uris).toEqual([{ uri: 'https://new.example', match: 'exact' }]);
    expect(renamed.history.map((h) => h.password)).toEqual(['old-one']);
  });

  it('carries custom fields through an edit', async () => {
    const mod = await loadModule();
    const original = {
      ...mod.buildItem('login', { name: 'Bank', login: { password: 'pw' } }),
      fields: [{ name: 'PIN', value: '1234', type: 'hidden', hidden: true }],
    };
    const untouched = mod.buildItem(
      'login',
      { name: 'Bank 2', login: { password: 'pw' } },
      original
    );
    expect(untouched.fields).toEqual(original.fields);

    const changed = mod.buildItem(
      'login',
      {
        fields: [{ name: 'PIN', value: '9999', type: 'hidden', hidden: true }],
        login: { password: 'pw' },
      },
      original
    );
    expect(changed.fields[0].value).toBe('9999');
  });
});

describe('changing the master password', () => {
  it('works with the current password and keeps the items readable', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    await mod.saveItem(mod.buildItem('login', { name: 'GitHub', login: { password: 'p' } }));

    expect((await mod.changeMasterPassword(PASSWORD, 'a-new-master-password')).success).toBe(true);

    await mod.lockVault();
    expect((await mod.unlock('a-new-master-password')).success).toBe(true);
    expect((await mod.listItems()).items[0].login.password).toBe('p');
  }, 60_000);

  it('refuses when the current password is wrong', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);

    const res = await mod.changeMasterPassword('wrong', 'a-new-master-password');
    expect(res.success).toBe(false);
  }, 30_000);
});

describe('recovery', () => {
  it('gets back in with the recovery key and a new password', async () => {
    const mod = await loadModule();
    const { recoveryKey } = await mod.setupVault(PASSWORD);
    await mod.saveItem(mod.buildItem('login', { name: 'GitHub', login: { password: 'p' } }));
    await mod.lockVault();

    const res = await mod.recoverVault(recoveryKey, 'a-brand-new-password');
    expect(res.success).toBe(true);
    expect((await mod.listItems()).items[0].login.password).toBe('p');

    // The old password no longer works.
    await mod.lockVault();
    expect((await mod.unlock(PASSWORD)).success).toBe(false);
  }, 60_000);

  it('rejects a wrong recovery key', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    await mod.lockVault();

    const res = await mod.recoverVault(
      'AAAAA-BBBBB-CCCCC-DDDDD-EEEEE-FFFFF-11111-22222',
      'new-password-here'
    );
    expect(res.success).toBe(false);
  }, 30_000);
});

describe('whether there is a vault at all', () => {
  // A browser that only syncs bookmarks has no vault and no session key, which
  // looks exactly like "locked". This is what tells them apart, so that a
  // sign-in page is not told to offer "unlock your vault" to someone who never
  // made one.
  const api = async () => import('../src/lib/vault-api.js');

  it('is false with no vault, and asks the server once, not on every field', async () => {
    const mod = await loadModule();
    const { fetchVaultMeta } = await api();
    fetchVaultMeta.mockClear();
    expect(await mod.vaultExists()).toBe(false);
    expect(await mod.vaultExists()).toBe(false);
    expect(await mod.vaultExists()).toBe(false);
    expect(fetchVaultMeta).toHaveBeenCalledTimes(1);
  });

  it('is true for a locked vault', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    await mod.lockVault();
    expect(await mod.vaultExists()).toBe(true);
  }, 30_000);

  it('turns true the moment a vault is made, whatever was remembered before', async () => {
    const mod = await loadModule();
    expect(await mod.vaultExists()).toBe(false);
    await mod.setupVault(PASSWORD);
    await mod.lockVault();
    expect(await mod.vaultExists()).toBe(true);
  }, 30_000);

  it('is false when the server cannot be asked, and tries again after a minute', async () => {
    const mod = await loadModule();
    const { fetchVaultMeta } = await api();
    serverRef.meta = { anything: true };
    fetchVaultMeta.mockClear();
    fetchVaultMeta.mockResolvedValueOnce(null);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      expect(await mod.vaultExists()).toBe(false);
      // Signed out or offline: not asked again on the next field.
      expect(await mod.vaultExists()).toBe(false);
      expect(fetchVaultMeta).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date('2026-01-01T00:01:01Z'));
      expect(await mod.vaultExists()).toBe(true);
      expect(fetchVaultMeta).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the copy on this device', () => {
  const PASSKEY = { credentialId: 'pk-1', keyValue: 'k', rpId: 'a.test' };
  const login = (mod, name, extra = {}) =>
    mod.buildItem('login', {
      name,
      login: { username: name, password: 'hunter2', uris: [], ...extra },
    });
  const api = async () => import('../src/lib/vault-api.js');
  const settled = () => vi.waitFor(() => expect(diskRef.copy).toBeDefined());
  const openTexts = () => new TextDecoder().decode(diskRef.copy.ciphertext);

  async function vaultWith(...names) {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    for (const name of names) await mod.saveItem(login(mod, name));
    await mod.getUnlockedItems();
    await settled();
    return mod;
  }

  it('answers after a worker restart without asking the server for the vault', async () => {
    await vaultWith('One', 'Two');
    expect(openTexts()).not.toContain('hunter2');

    const restarted = await loadModule();
    const { fetchVaultItems } = await api();
    fetchVaultItems.mockClear();
    const res = await restarted.getUnlockedItems();
    expect(res.items.map((item) => item.name)).toEqual(['One', 'Two']);
    // Only what changed since is asked for, and nobody waited for that.
    expect(fetchVaultItems.mock.calls.every(([ask]) => ask.since)).toBe(true);
  }, 30_000);

  it('has an item that was saved the moment before locking', async () => {
    const mod = await vaultWith('One');
    await mod.saveItem(login(mod, 'Just now'));
    await mod.lockVault();
    await mod.unlock(PASSWORD);
    expect((await mod.getUnlockedItems()).items.map((i) => i.name)).toEqual(['Just now', 'One']);
  }, 30_000);

  it('does not answer a later question with a sync that began before it', async () => {
    const mod = await vaultWith('One');
    const { fetchVaultItems } = await api();
    let release;
    const slow = new Promise((resolve) => (release = resolve));
    fetchVaultItems.mockImplementationOnce(async () => {
      await slow;
      return [];
    });
    mod.invalidateItemCache();
    const first = mod.getUnlockedItems();
    // Written elsewhere while that sync was already on its way.
    const { encryptItem } = await import('@marksyncr/vault');
    const key = Uint8Array.from(atob(sessionRef.data['vault-user-key']), (c) => c.charCodeAt(0));
    serverRef.items.push({ ...(await encryptItem(key, login(mod, 'Late'))), revision: 1 });
    mod.invalidateItemCache();
    const second = mod.getUnlockedItems();
    release();
    await first;
    expect((await second).items.map((i) => i.name)).toEqual(['Late', 'One']);
  }, 30_000);

  it('brings itself up to date by asking only for what changed', async () => {
    const mod = await vaultWith('One', 'Two', 'Three');
    const { items } = await mod.getUnlockedItems();
    const id = (name) => items.find((item) => item.name === name).id;

    // Another device: one edited, one trashed, one added.
    const { encryptItem } = await import('@marksyncr/vault');
    const key = Uint8Array.from(atob(sessionRef.data['vault-user-key']), (c) => c.charCodeAt(0));
    const row = (name) => serverRef.items.find((r) => r.id === id(name));
    Object.assign(row('One'), await encryptItem(key, { ...items[0], id: id('One'), name: 'Uno' }), {
      revision: 2,
    });
    Object.assign(row('Two'), { deleted_at: 'now', revision: 2 });
    serverRef.items.push({ ...(await encryptItem(key, login(mod, 'Four'))), revision: 1 });

    const { fetchVaultItems } = await api();
    fetchVaultItems.mockClear();
    mod.invalidateItemCache();
    const res = await mod.getUnlockedItems();
    expect(res.items.map((item) => item.name)).toEqual(['Four', 'Three', 'Uno']);
    expect(fetchVaultItems.mock.calls.every(([ask]) => ask.since)).toBe(true);
  }, 30_000);

  it('keeps what was just saved when a sync that began earlier comes back', async () => {
    const mod = await vaultWith('One');
    const { items } = await mod.getUnlockedItems();
    const { fetchVaultItems } = await api();
    const before = serverRef.items.map((r) => ({ ...r }));
    let release;
    const held = new Promise((resolve) => (release = resolve));
    fetchVaultItems.mockImplementationOnce(async () => {
      await held;
      return before;
    });
    mod.invalidateItemCache();
    const syncing = mod.getUnlockedItems();
    await mod.saveItem({ ...items[0], name: 'Renamed' });
    release();
    await syncing;
    expect((await mod.getUnlockedItems()).items.map((i) => i.name)).toEqual(['Renamed']);
  }, 30_000);

  it('opens, and unlocks, with the server away', async () => {
    const mod = await vaultWith('One');
    await mod.lockVault();
    const { fetchVaultMeta, fetchVaultItems } = await api();
    fetchVaultMeta.mockResolvedValue(null);
    fetchVaultItems.mockRejectedValue(new Error('offline'));
    try {
      expect(await mod.getVaultStatus()).toMatchObject({ success: true, exists: true, unlocked: false });
      expect((await mod.unlock('wrong')).success).toBe(false);
      expect((await mod.unlock(PASSWORD)).success).toBe(true);
      expect((await mod.getUnlockedItems()).items).toHaveLength(1);
    } finally {
      fetchVaultMeta.mockImplementation(async () =>
        serverRef.meta ? { exists: true, meta: serverRef.meta } : { exists: false, meta: null }
      );
      fetchVaultItems.mockImplementation(async ({ trash } = {}) =>
        serverRef.items.filter((r) => Boolean(r.deleted_at) === Boolean(trash))
      );
    }
  }, 30_000);

  it('never says "no vault" when it could not ask', async () => {
    const mod = await loadModule();
    const { fetchVaultMeta } = await api();
    fetchVaultMeta.mockResolvedValueOnce(null);
    expect((await mod.getVaultStatus()).success).toBe(false);
  });

  it("ignores another account's copy", async () => {
    await vaultWith('Mine');
    const copy = diskRef.copy;
    serverRef.meta = null;
    serverRef.items = [];
    sessionRef.data = {};
    const mod = await loadModule();
    await mod.setupVault('somebody-else');
    diskRef.copy = copy;
    expect((await mod.getUnlockedItems()).items).toEqual([]);
  }, 30_000);

  it('asks for the password again for an item set to ask', async () => {
    const mod = await loadModule();
    await mod.setupVault(PASSWORD);
    const { item } = await mod.saveItem({ ...login(mod, 'Bank'), reprompt: 1 });
    expect(await mod.getItem(item.id)).toMatchObject({ success: false, reprompt: true });
    expect((await mod.verifyPassword('wrong', item.id)).success).toBe(false);
    expect((await mod.getItem(item.id)).success).toBe(false);
    expect((await mod.verifyPassword(PASSWORD, item.id)).success).toBe(true);
    expect((await mod.getItem(item.id)).item.login.password).toBe('hunter2');
  }, 30_000);

  it('adds passkeys and folders to logins an earlier import left without them', async () => {
    const mod = await vaultWith('One', 'Two');
    const { items } = await mod.getUnlockedItems();
    const changedHere = { ...items[0], notes: 'written here' };
    await mod.saveItem(changedHere);

    const res = await mod.importItems([
      // By id, with a stale password that must not win.
      {
        ...items[0],
        folder: 'Work',
        login: { ...items[0].login, password: 'old', fido2Credentials: [PASSKEY] },
      },
      // The same login under another id, as a CSV import would have left it.
      { ...login(mod, 'Two', { fido2Credentials: [PASSKEY] }) },
      login(mod, 'New'),
    ]);
    expect(res).toMatchObject({ success: true, imported: 1, updated: 2, already: 0 });

    const { items: now } = await mod.listItems();
    expect(now.map((item) => item.name)).toEqual(['New', 'One', 'Two']);
    expect(now[1]).toMatchObject({
      folder: 'Work',
      notes: 'written here',
      login: { password: 'hunter2', fido2Credentials: [PASSKEY] },
    });
    expect(now[2].login.fido2Credentials).toEqual([PASSKEY]);

    // Once more changes nothing.
    const again = await mod.importItems(now);
    expect(again).toMatchObject({ imported: 0, updated: 0, already: 3 });
  }, 30_000);

  it('fills in notes and details an earlier import left empty, and replaces none', async () => {
    const mod = await vaultWith('One', 'Two');
    const { items } = await mod.getUnlockedItems();
    await mod.saveItem({
      ...items[1],
      notes: 'mine',
      fields: [{ name: 'PIN', value: '1111', type: 'text' }],
    });
    const details = {
      notes: 'recovery codes',
      fields: [
        { name: 'PIN', value: '0000', type: 'text' },
        { name: 'Answer', value: 'blue', type: 'hidden', hidden: true },
      ],
      history: [{ password: 'before', changedAt: '2026-01-01T00:00:00.000Z' }],
    };
    const res = await mod.importItems(
      items.map((item) => ({ ...item, ...details, login: { ...item.login, totp: 'JBSWY3DP' } }))
    );
    expect(res).toMatchObject({ success: true, imported: 0, updated: 2 });

    const { items: now } = await mod.listItems();
    expect(now[0]).toMatchObject({ ...details, login: { password: 'hunter2', totp: 'JBSWY3DP' } });
    expect(now[1].notes).toBe('mine');
    expect(now[1].fields.map((field) => field.value)).toEqual(['1111', 'blue']);
    expect(await mod.importItems(now)).toMatchObject({ updated: 0, already: 2 });
  }, 30_000);
});
