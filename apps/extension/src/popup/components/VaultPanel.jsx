import React, { useCallback, useEffect, useRef, useState } from 'react';
import { VaultUnlock } from './vault/VaultUnlock.jsx';
import { VaultItemEditor } from './vault/VaultItemEditor.jsx';
import { Generator } from './vault/Generator.jsx';
import { Reprompt } from './vault/Reprompt.jsx';
import { askVaultStatus, getExtApi, sendMessage } from '../../lib/send.js';

/**
 * The Vault tab.
 *
 * It opens on the logins for the page behind it, which is what the popup is
 * nearly always opened for; everything else is one press away.
 *
 * This component never holds a key, and holds no secret it was not asked to
 * show. The background owns the vault and does the searching; what comes back
 * is a page of rows (names and usernames), and a password only for the one
 * item being copied or opened.
 */

/** How long a copied secret stays on the clipboard before being cleared. */
const CLIPBOARD_CLEAR_MS = 30_000;

const TYPE_META = {
  login: { label: 'Login', badge: 'bg-sky-50 text-sky-700' },
  card: { label: 'Card', badge: 'bg-violet-50 text-violet-700' },
  identity: { label: 'Identity', badge: 'bg-amber-50 text-amber-700' },
  note: { label: 'Note', badge: 'bg-slate-100 text-slate-600' },
  key: { label: 'Key', badge: 'bg-emerald-50 text-emerald-700' },
  account: { label: 'Account', badge: 'bg-rose-50 text-rose-700' },
};
const TYPES = Object.keys(TYPE_META);

/** The autofill switches, in the order they are shown. */
export const AUTOFILL_SWITCHES = [
  { key: 'inlineMenu', label: 'Offer to fill in page fields' },
  { key: 'menuOnFocus', label: 'Show suggestions as soon as a field is selected' },
  { key: 'askToSave', label: 'Ask to save new logins and changed passwords' },
  { key: 'askToSaveCards', label: 'Ask to save cards used at checkout' },
  { key: 'passkeys', label: 'Save passkeys, and sign in with them' },
  { key: 'badge', label: 'Show how many logins a site has on the toolbar button' },
  { key: 'fillOnLoad', label: 'Fill sign-in forms as soon as a page opens' },
];

const LOCK_CHOICES = [
  [0, 'when the browser closes'],
  [1, 'after 1 minute'],
  [5, 'after 5 minutes'],
  [15, 'after 15 minutes'],
  [30, 'after 30 minutes'],
  [60, 'after 1 hour'],
];

/** Copy a secret, then clear it from the clipboard after a delay. */
async function copySecret(value) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    return false;
  }
  setTimeout(() => {
    // Best effort: only clear if the clipboard still holds what we put there,
    // so we never wipe something the user copied in the meantime.
    navigator.clipboard
      .readText()
      .then((current) => {
        if (current === value) navigator.clipboard.writeText('');
      })
      .catch(() => {
        /* read permission denied — leave the clipboard alone */
      });
  }, CLIPBOARD_CLEAR_MS);
  return true;
}

const ICONS = {
  user: 'M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z',
  copy: 'M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z',
  trash:
    'M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16',
};

function IconButton({ icon, label, title, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={title}
      className="shrink-0 rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
    >
      <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={ICONS[icon]} />
      </svg>
    </button>
  );
}

function ItemRow({ row, trash, showFill, onOpen, onCopy, onFill, onTrash, onRestore, onDelete }) {
  const meta = TYPE_META[row.type] || TYPE_META.note;
  const name = row.name || 'Untitled';
  return (
    <div className="flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-2">
      <button
        type="button"
        onClick={() => onOpen(row)}
        disabled={trash}
        className="min-w-0 flex-1 text-left"
        title={name}
      >
        <div className="flex items-center gap-1.5">
          {row.favorite && (
            <span className="text-amber-500" title="Favourite" aria-label="Favourite">
              ★
            </span>
          )}
          <span className="truncate text-sm font-medium text-slate-800">{name}</span>
          {row.type !== 'login' && (
            <span
              className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${meta.badge}`}
            >
              {meta.label}
            </span>
          )}
          {row.passkey && (
            <span className="shrink-0 rounded-full bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700">
              Passkey
            </span>
          )}
        </div>
        {row.subtitle && <p className="truncate text-xs text-slate-500">{row.subtitle}</p>}
      </button>

      {trash ? (
        <>
          <button
            type="button"
            onClick={() => onRestore(row)}
            className="shrink-0 rounded px-2 py-1 text-[11px] font-medium text-primary-600 hover:bg-primary-50"
          >
            Restore
          </button>
          <button
            type="button"
            onClick={() => onDelete(row)}
            className="shrink-0 rounded px-2 py-1 text-[11px] font-medium text-red-600 hover:bg-red-50"
          >
            Delete
          </button>
        </>
      ) : (
        <>
          {showFill && row.fillable && (
            <button
              type="button"
              onClick={() => onFill(row)}
              className="shrink-0 rounded bg-primary-50 px-2 py-1 text-[11px] font-medium text-primary-700 hover:bg-primary-100"
              aria-label={`Fill ${name} into this page`}
              title="Fill into this page"
            >
              Fill
            </button>
          )}
          {row.canCopyUsername && (
            <IconButton
              icon="user"
              label={`Copy username for ${name}`}
              title="Copy username"
              onClick={() => onCopy(row, 'username')}
            />
          )}
          {row.canCopyPassword && (
            <IconButton
              icon="copy"
              label={`Copy password for ${name}`}
              title="Copy password"
              onClick={() => onCopy(row, 'password')}
            />
          )}
          <IconButton
            icon="trash"
            label={`Move ${name} to trash`}
            title="Move to trash"
            onClick={() => onTrash(row)}
          />
        </>
      )}
    </div>
  );
}

/** Rows asked for at a time. */
const PAGE = 100;

const chip = (on) =>
  `min-w-0 flex-1 truncate rounded-md px-2 py-1.5 text-xs font-medium ${
    on ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'
  }`;
const select =
  'min-w-0 flex-1 rounded-lg border border-slate-300 px-1.5 py-1 text-[11px] text-slate-700 focus:border-primary-500 focus:outline-none';

export function VaultPanel() {
  const [status, setStatus] = useState(null);
  const [statusError, setStatusError] = useState('');
  /** The page behind the popup, and the logins saved for it. */
  const [site, setSite] = useState(null);
  /** 'site' or 'all'; null until it is known whether there is a site. */
  const [view, setView] = useState(null);
  const [list, setList] = useState(null);
  const [listError, setListError] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState({ type: '', folder: '', favorites: false });
  const [showTrash, setShowTrash] = useState(false);
  const [editing, setEditing] = useState(null); // { item } | { type, start }
  const [asking, setAsking] = useState(null); // { row, then }
  const [open, setOpen] = useState(''); // '' | 'new' | 'generator' | 'settings'
  const [toast, setToast] = useState('');
  const [prefs, setPrefs] = useState(null);
  const seq = useRef(0);

  const loadStatus = useCallback(async () => {
    const res = await askVaultStatus();
    if (res.success) {
      setStatus(res);
      setStatusError('');
    } else setStatusError(res.error || 'Could not open the vault.');
    return res;
  }, []);

  const loadSite = useCallback(async () => {
    const res = await sendMessage({ type: 'AUTOFILL_ACTIVE_MATCHES' });
    const next = res.success ? res : { host: '', rows: [] };
    setSite(next);
    setView((current) => current || (next.host ? 'site' : 'all'));
  }, []);

  const loadList = useCallback(async () => {
    const mine = ++seq.current;
    setListError('');
    const res = await sendMessage({
      type: 'VAULT_QUERY',
      payload: showTrash ? { trash: true, query, limit } : { ...filter, query, limit },
    });
    // Typing asks faster than a slow answer arrives; only the last one counts.
    if (mine !== seq.current) return;
    if (res.success) setList(res);
    else if (res.locked) setStatus((s) => (s ? { ...s, unlocked: false } : s));
    else setListError(res.error || 'Could not load your vault.');
  }, [showTrash, query, limit, filter]);

  const unlocked = Boolean(status?.unlocked);

  useEffect(() => {
    loadStatus();
    sendMessage({ type: 'AUTOFILL_GET_PREFS' }).then((res) => res.success && setPrefs(res));
  }, [loadStatus]);
  useEffect(() => {
    if (unlocked) loadSite();
  }, [unlocked, loadSite]);
  useEffect(() => {
    if (unlocked) loadList();
  }, [unlocked, loadList]);
  // The background found something new on the server.
  useEffect(() => {
    const events = getExtApi()?.runtime?.onMessage;
    if (!unlocked || !events) return undefined;
    const onMessage = (message) => {
      if (message?.type !== 'VAULT_CHANGED') return;
      loadList();
      loadSite();
    };
    events.addListener(onMessage);
    return () => events.removeListener(onMessage);
  }, [unlocked, loadList, loadSite]);

  const notify = (message) => {
    setToast(message);
    setTimeout(() => setToast(''), 2500);
  };
  const reload = () => Promise.all([loadList(), loadSite()]);

  /** Run `act`, asking for the vault password first if the item wants it. */
  const guarded = (row, act) => {
    if (row.reprompt) setAsking({ row, then: act });
    else act();
  };
  const fetchItem = async (row) => {
    const res = await sendMessage({ type: 'VAULT_GET_ITEM', payload: { id: row.id } });
    if (!res.success) notify(res.error || 'Could not open that item');
    return res.item;
  };

  const onOpen = (row) =>
    guarded(row, async () => {
      const item = await fetchItem(row);
      if (item) setEditing({ item });
    });
  const copy = async (row, what) => {
    const item = await fetchItem(row);
    if (!item) return;
    const copied = await copySecret(item.login?.[what] || '');
    notify(copied ? `${what === 'password' ? 'Password' : 'Username'} copied` : 'Could not copy');
  };
  const onCopy = (row, what) => guarded(row, () => copy(row, what));

  /**
   * Fill into the active tab. The background re-checks a login against the
   * page's own URL, so a login saved for another site is refused here rather
   * than typed into the wrong form.
   */
  const onFill = (row) =>
    guarded(row, async () => {
      const res = await sendMessage({
        type: 'AUTOFILL_ACTIVE_TAB',
        payload: { itemId: row.id, kind: row.type },
      });
      if (res.success) window.close();
      else notify(res.error || 'Could not fill this page');
    });

  const change = (type, done, failed) => async (row) => {
    const res = await sendMessage({ type, payload: { id: row.id } });
    if (res.success) await reload();
    notify(res.success ? done : res.error || failed);
  };
  const rowProps = {
    trash: showTrash,
    onOpen,
    onCopy,
    onFill,
    onTrash: change('VAULT_TRASH_ITEM', 'Moved to trash', 'Could not move to trash'),
    onRestore: change('VAULT_RESTORE_ITEM', 'Restored', 'Could not restore'),
    onDelete: change('VAULT_DELETE_ITEM', 'Deleted permanently', 'Could not delete'),
  };

  const onSave = async (type, fields, existing) => {
    const res = await sendMessage({ type: 'VAULT_SAVE_ITEM', payload: { type, fields, existing } });
    if (res.success) {
      setEditing(null);
      await reload();
      notify('Saved');
    }
    return res;
  };

  const startNew = (type) => {
    setOpen('');
    const here = type === 'login' && site?.origin;
    setEditing({
      type,
      start: here
        ? { name: site.host, login: { uris: [{ uri: site.origin, match: 'domain' }] } }
        : undefined,
    });
  };

  /**
   * Hand a vault import to the options page. A popup is dismissed as soon as
   * it loses focus, which a file chooser takes; an options tab stays open.
   */
  const openOptions = (section) => {
    const api = getExtApi();
    if (!api) return;
    const url = api.runtime.getURL(`options/index.html#${section}`);
    if (api.tabs?.create) api.tabs.create({ url });
    else window.open(url);
  };

  if (!status) {
    return statusError ? (
      <Failure
        text={statusError}
        onRetry={() => {
          setStatusError('');
          loadStatus();
        }}
      />
    ) : (
      <p className="py-10 text-center text-sm text-slate-500">Loading vault…</p>
    );
  }

  if (status.sessionSupported === false) {
    return (
      <div className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">
        This browser cannot hold an unlocked vault safely in memory, so the vault is unavailable
        here.
      </div>
    );
  }

  if (!unlocked) {
    return (
      <VaultUnlock
        exists={Boolean(status.exists)}
        onSetup={(password) => sendMessage({ type: 'VAULT_SETUP', payload: { password } })}
        onUnlock={(password) => sendMessage({ type: 'VAULT_UNLOCK', payload: { password } })}
        onRecover={(recoveryKey, newPassword) =>
          sendMessage({ type: 'VAULT_RECOVER', payload: { recoveryKey, newPassword } })
        }
        onUnlocked={loadStatus}
      />
    );
  }

  if (asking) {
    return (
      <Reprompt
        item={asking.row}
        onCancel={() => setAsking(null)}
        onVerified={() => {
          setAsking(null);
          asking.then();
        }}
      />
    );
  }

  if (editing) {
    return (
      <VaultItemEditor
        key={editing.item?.id || editing.type}
        item={editing.item || null}
        type={editing.type}
        start={editing.start}
        folders={(list?.folders || []).map((folder) => folder.name)}
        onSave={onSave}
        onClone={(item) =>
          setEditing({ type: item.type, start: { ...item, name: `${item.name} (copy)` } })
        }
        onCancel={() => setEditing(null)}
      />
    );
  }

  const onSite = view === 'site' && !query && !showTrash;
  const rows = onSite ? site?.rows || [] : list?.rows || [];
  const waiting = onSite ? !site : !list;
  const total = onSite ? rows.length : list?.total || 0;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <input
          type="search"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setLimit(PAGE);
          }}
          autoFocus
          placeholder={showTrash ? 'Search trash…' : 'Search vault…'}
          className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
        />
        {!showTrash && (
          <button
            type="button"
            onClick={() => setOpen(open === 'new' ? '' : 'new')}
            aria-expanded={open === 'new'}
            className="shrink-0 rounded-lg bg-primary-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-primary-700"
          >
            + New
          </button>
        )}
        <button
          type="button"
          onClick={async () => {
            await sendMessage({ type: 'VAULT_LOCK' });
            setList(null);
            setSite(null);
            setView(null);
            await loadStatus();
          }}
          className="shrink-0 rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          title="Lock the vault"
        >
          Lock
        </button>
      </div>

      {open === 'new' && (
        <div className="grid grid-cols-3 gap-1.5">
          {TYPES.map((type) => (
            <button
              key={type}
              type="button"
              onClick={() => startNew(type)}
              className="rounded-lg border border-slate-300 py-1.5 text-[11px] font-medium text-slate-600 hover:border-primary-400 hover:text-primary-700"
            >
              {TYPE_META[type].label}
            </button>
          ))}
        </div>
      )}

      {!showTrash && !query && site?.host && (
        <div className="flex gap-1 rounded-lg bg-slate-100 p-1" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={view === 'site'}
            onClick={() => setView('site')}
            className={chip(view === 'site')}
          >
            {site.host} ({site.rows.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'all'}
            onClick={() => setView('all')}
            className={chip(view === 'all')}
          >
            All items{list ? ` (${list.all.toLocaleString()})` : ''}
          </button>
        </div>
      )}

      {!onSite && !showTrash && (
        <div className="flex items-center gap-1.5">
          <select
            aria-label="Type"
            value={filter.type}
            onChange={(e) => setFilter((f) => ({ ...f, type: e.target.value }))}
            className={select}
          >
            <option value="">All types</option>
            {TYPES.map((type) => (
              <option key={type} value={type}>
                {TYPE_META[type].label}
              </option>
            ))}
          </select>
          <select
            aria-label="Folder"
            value={filter.folder}
            onChange={(e) => setFilter((f) => ({ ...f, folder: e.target.value }))}
            className={select}
          >
            <option value="">All folders</option>
            {(list?.folders || []).map(({ name, count }) => (
              <option key={name} value={name}>
                {name} ({count})
              </option>
            ))}
          </select>
          <button
            type="button"
            aria-pressed={filter.favorites}
            title="Favourites only"
            onClick={() => setFilter((f) => ({ ...f, favorites: !f.favorites }))}
            className={`shrink-0 rounded-lg border px-2 py-1 text-[11px] ${
              filter.favorites
                ? 'border-amber-400 bg-amber-50 text-amber-600'
                : 'border-slate-300 text-slate-500'
            }`}
          >
            ★
          </button>
        </div>
      )}

      {list?.failed > 0 && (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
          {list.failed} {list.failed === 1 ? 'item' : 'items'} could not be decrypted and are hidden.
        </p>
      )}

      <div className="space-y-1.5">
        {listError ? (
          <Failure
            text={listError}
            note="Your saved items are safe. They could not be shown just now."
            onRetry={() => {
              setList(null);
              reload();
            }}
          />
        ) : waiting ? (
          <p className="px-3 py-6 text-center text-xs text-slate-500">Loading your vault…</p>
        ) : rows.length === 0 ? (
          <Empty
            onSite={onSite}
            host={site?.host}
            searched={Boolean(query || filter.type || filter.folder || filter.favorites)}
            trash={showTrash}
            bare={list?.all === 0}
            onAdd={() => startNew('login')}
            onImport={() => openOptions('import-bitwarden')}
          />
        ) : (
          <>
            {rows.map((row) => (
              <ItemRow key={row.id} row={row} showFill={Boolean(site?.host)} {...rowProps} />
            ))}
            {total > rows.length && (
              <button
                type="button"
                onClick={() => setLimit((n) => Math.min(500, n + PAGE))}
                disabled={limit >= 500}
                className="w-full rounded-lg border border-slate-300 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:border-transparent"
              >
                {limit >= 500
                  ? `Search to find the other ${(total - rows.length).toLocaleString()}`
                  : `Show more (${(total - rows.length).toLocaleString()} left)`}
              </button>
            )}
          </>
        )}
      </div>

      <div className="flex items-center justify-between border-t border-slate-200 pt-2 text-xs font-medium text-slate-600">
        <button
          type="button"
          onClick={() => {
            setShowTrash(!showTrash);
            setQuery('');
            setList(null);
            setLimit(PAGE);
          }}
          className="hover:text-slate-900"
        >
          {showTrash ? '← Back to vault' : 'Trash'}
        </button>
        {!showTrash && (
          <>
            <button
              type="button"
              onClick={() => setOpen(open === 'generator' ? '' : 'generator')}
              aria-expanded={open === 'generator'}
              className="hover:text-slate-900"
            >
              Generator
            </button>
            <button
              type="button"
              onClick={() => setOpen(open === 'settings' ? '' : 'settings')}
              aria-expanded={open === 'settings'}
              className="hover:text-slate-900"
            >
              Settings
            </button>
            <button
              type="button"
              onClick={() => openOptions('import')}
              className="text-primary-600 hover:underline"
            >
              Import
            </button>
            <button
              type="button"
              onClick={() => openOptions('export')}
              className="text-primary-600 hover:underline"
            >
              Export
            </button>
          </>
        )}
      </div>

      {toast && (
        <p
          className="rounded-lg bg-slate-800 px-3 py-2 text-center text-xs text-white"
          role="status"
        >
          {toast}
        </p>
      )}

      {!showTrash && open === 'generator' && (
        <Generator
          onCopy={async (value) => notify((await copySecret(value)) ? 'Copied' : 'Could not copy')}
        />
      )}

      {!showTrash && open === 'settings' && prefs && (
        <div className="space-y-1.5 rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-xs text-slate-700">
          <label className="flex items-center gap-2 pb-1">
            Lock the vault
            <select
              value={status.lockMinutes}
              onChange={async (e) => {
                const lockMinutes = Number(e.target.value);
                setStatus((s) => ({ ...s, lockMinutes }));
                await sendMessage({ type: 'VAULT_SET_PREFS', payload: { lockMinutes } });
              }}
              className={select}
            >
              {LOCK_CHOICES.map(([minutes, label]) => (
                <option key={minutes} value={minutes}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {AUTOFILL_SWITCHES.map(({ key, label }) => (
            <label key={key} className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={Boolean(prefs[key])}
                // Suggestions on focus mean nothing with the in-field offer off.
                disabled={key === 'menuOnFocus' && !prefs.inlineMenu}
                onChange={(e) => {
                  const change = { [key]: e.target.checked };
                  setPrefs((current) => ({ ...current, ...change }));
                  sendMessage({ type: 'AUTOFILL_SET_PREFS', payload: change });
                }}
                className="mt-0.5"
              />
              <span>{label}</span>
            </label>
          ))}
          <p className="text-[11px] leading-relaxed text-slate-500">
            Ctrl+Shift+L (⌘+Shift+L on Mac) fills the login for the current site. Sites you chose
            never to save for are listed in{' '}
            <button
              type="button"
              onClick={() => openOptions('autofill')}
              className="font-medium text-primary-600 hover:underline"
            >
              settings
            </button>
            .
          </p>
        </div>
      )}
    </div>
  );
}

function Failure({ text, note, onRetry }) {
  return (
    <div
      role="alert"
      className="rounded-lg bg-amber-50 px-3 py-6 text-center text-xs text-amber-800"
    >
      <p>{text}</p>
      {note && <p className="mt-1">{note}</p>}
      <button
        type="button"
        onClick={onRetry}
        className="mt-3 rounded-lg bg-primary-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-primary-700"
      >
        Try again
      </button>
    </div>
  );
}

function Empty({ onSite, host, searched, trash, bare, onAdd, onImport }) {
  let text = 'Your vault is empty. Add a login, or bring your passwords over from another manager.';
  let action = { label: 'Import from Bitwarden', run: onImport };
  if (trash) {
    text = searched ? 'Nothing matches that search.' : 'The trash is empty.';
    action = null;
  } else if (searched) {
    text = 'Nothing matches that search.';
    action = null;
  } else if (onSite && !bare) {
    text = `No logins saved for ${host}.`;
    action = { label: `Add a login for ${host}`, run: onAdd };
  }
  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-6 text-center text-xs text-slate-500">
      <p>{text}</p>
      {action && (
        <button
          type="button"
          onClick={action.run}
          className="mt-3 max-w-full truncate rounded-lg bg-primary-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-primary-700"
        >
          {action.label}
        </button>
      )}
    </div>
  );
}
