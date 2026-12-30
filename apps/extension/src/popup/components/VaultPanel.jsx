import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { VaultUnlock } from './vault/VaultUnlock.jsx';
import { VaultItemEditor } from './vault/VaultItemEditor.jsx';

/**
 * The Vault tab.
 *
 * This component never holds a key. It sends messages to the background, which
 * owns the unlocked key and does every encrypt and decrypt — so a bug here can
 * leak what is on screen, but not the vault.
 */

/** How long a copied secret stays on the clipboard before being cleared. */
const CLIPBOARD_CLEAR_MS = 30_000;

function getExtApi() {
  if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) return chrome;
  if (typeof browser !== 'undefined' && browser.runtime?.sendMessage) return browser;
  return null;
}

async function sendMessage(message) {
  const api = getExtApi();
  if (!api) return { success: false, error: 'Extension API unavailable' };
  return api.runtime.sendMessage(message);
}

const TYPE_META = {
  login: { label: 'Login', badge: 'bg-sky-50 text-sky-700' },
  card: { label: 'Card', badge: 'bg-violet-50 text-violet-700' },
  identity: { label: 'Identity', badge: 'bg-amber-50 text-amber-700' },
  note: { label: 'Note', badge: 'bg-slate-100 text-slate-600' },
  key: { label: 'Key', badge: 'bg-emerald-50 text-emerald-700' },
  account: { label: 'Account', badge: 'bg-rose-50 text-rose-700' },
};

/** The types offered as new-item buttons. Notes are reachable from import. */
const NEW_ITEM_TYPES = ['login', 'card', 'identity', 'key', 'account'];

/** Search across the fields a person would actually search by. */
export function filterItems(items, query) {
  const q = String(query || '')
    .trim()
    .toLowerCase();
  if (!q) return items;

  return items.filter((item) => {
    const haystack = [
      item.name,
      item.notes,
      item.login?.username,
      item.login?.uris?.[0]?.uri,
      item.identity?.email,
      item.identity?.firstName,
      item.identity?.lastName,
      item.card?.cardholderName,
      item.card?.brand,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

/**
 * Split the vault into the logins that belong to the page in the active tab
 * and everything else, keeping each list in its existing order.
 * @param {Object[]} items
 * @param {string[]} ids ids of the matching logins, best match first
 * @returns {{ matches: Object[], rest: Object[] }}
 */
export function splitMatches(items, ids) {
  const wanted = Array.isArray(ids) ? ids : [];
  if (wanted.length === 0) return { matches: [], rest: items };
  const byId = new Map(items.map((item) => [item.id, item]));
  const matches = wanted.map((id) => byId.get(id)).filter(Boolean);
  const taken = new Set(matches.map((item) => item.id));
  return { matches, rest: items.filter((item) => !taken.has(item.id)) };
}

/** The autofill switches, in the order they are shown. */
export const AUTOFILL_SWITCHES = [
  { key: 'inlineMenu', label: 'Offer to fill logins and cards in page fields' },
  { key: 'menuOnFocus', label: 'Show suggestions as soon as a field is selected' },
  { key: 'askToSave', label: 'Ask to save new logins and changed passwords' },
  { key: 'askToSaveCards', label: 'Ask to save cards used at checkout' },
];

/** Logins and cards can be filled into the page; other types cannot. */
export function isFillable(item) {
  if (item?.type === 'login') return Boolean(item.login?.password || item.login?.username);
  if (item?.type === 'card') return Boolean(item.card?.number);
  return false;
}

/** Copy a secret, then clear it from the clipboard after a delay. */
async function copySecret(value, onCopied) {
  try {
    await navigator.clipboard.writeText(value);
    onCopied();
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
  } catch {
    onCopied('Could not copy');
  }
}

function ItemRow({ item, trash, onOpen, onCopy, onFill, onTrash, onRestore, onDelete }) {
  const meta = TYPE_META[item.type] || TYPE_META.note;
  const subtitle =
    item.login?.username ||
    item.identity?.email ||
    (item.card?.number ? `•••• ${item.card.number.slice(-4)}` : '') ||
    '';

  return (
    <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2">
      <button
        type="button"
        onClick={() => onOpen(item)}
        className="min-w-0 flex-1 text-left"
        title={item.name}
      >
        <div className="flex items-center gap-1.5">
          <span className="truncate text-sm font-medium text-slate-800">
            {item.name || 'Untitled'}
          </span>
          <span
            className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${meta.badge}`}
          >
            {meta.label}
          </span>
        </div>
        {subtitle && <p className="truncate text-xs text-slate-500">{subtitle}</p>}
      </button>

      {!trash && isFillable(item) && (
        <button
          type="button"
          onClick={() => onFill(item)}
          className="shrink-0 rounded px-2 py-1 text-[11px] font-medium text-primary-600 hover:bg-primary-50"
          aria-label={`Fill ${item.name || 'item'} into this page`}
          title="Fill into this page"
        >
          Fill
        </button>
      )}

      {!trash && item.type === 'login' && item.login?.password && (
        <button
          type="button"
          onClick={() => onCopy(item.login.password)}
          className="shrink-0 rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          aria-label={`Copy password for ${item.name}`}
          title="Copy password"
        >
          <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"
            />
          </svg>
        </button>
      )}

      {trash ? (
        <>
          <button
            type="button"
            onClick={() => onRestore(item)}
            className="shrink-0 rounded px-2 py-1 text-[11px] font-medium text-primary-600 hover:bg-primary-50"
          >
            Restore
          </button>
          <button
            type="button"
            onClick={() => onDelete(item)}
            className="shrink-0 rounded px-2 py-1 text-[11px] font-medium text-red-600 hover:bg-red-50"
          >
            Delete
          </button>
        </>
      ) : (
        <button
          type="button"
          onClick={() => onTrash(item)}
          className="shrink-0 rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600"
          aria-label={`Move ${item.name} to trash`}
          title="Move to trash"
        >
          <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
            />
          </svg>
        </button>
      )}
    </div>
  );
}

/** Rows drawn at once. Thousands of them freeze the popup; search covers all. */
const ROWS_AT_ONCE = 200;

export function VaultPanel() {
  const [status, setStatus] = useState(null);
  const [items, setItems] = useState([]);
  const [failed, setFailed] = useState([]);
  /** 'loading' until the first answer: an unloaded vault is not an empty one. */
  const [listState, setListState] = useState('loading');
  const [listError, setListError] = useState('');
  const [limit, setLimit] = useState(ROWS_AT_ONCE);
  const [query, setQuery] = useState('');
  const [showTrash, setShowTrash] = useState(false);
  const [editing, setEditing] = useState(null); // { item } | { type }
  const [toast, setToast] = useState('');
  const [loading, setLoading] = useState(true);
  const [autofill, setAutofill] = useState({
    inlineMenu: true,
    menuOnFocus: true,
    askToSave: true,
    askToSaveCards: true,
  });
  const [showSettings, setShowSettings] = useState(false);
  const [site, setSite] = useState({ host: '', ids: [] });

  const refreshStatus = useCallback(async () => {
    const res = await sendMessage({ type: 'VAULT_STATUS' });
    if (res?.success) setStatus(res);
    return res;
  }, []);

  const loadItems = useCallback(async (trash) => {
    setListState((s) => (s === 'ready' ? s : 'loading'));
    const res = await sendMessage({ type: 'VAULT_LIST', payload: { trash } });
    if (res?.success) {
      setItems(res.items || []);
      setFailed(res.failed || []);
      setListState('ready');
    } else if (res?.locked) {
      setStatus((s) => (s ? { ...s, unlocked: false } : s));
    } else {
      setListError(res?.error || 'Could not load your vault.');
      setListState('error');
    }
  }, []);

  /** Which saved logins belong to the page behind the popup. */
  const loadSite = useCallback(async () => {
    const res = await sendMessage({ type: 'AUTOFILL_ACTIVE_MATCHES' });
    setSite(res?.success ? { host: res.host || '', ids: res.ids || [] } : { host: '', ids: [] });
  }, []);

  useEffect(() => {
    (async () => {
      const res = await refreshStatus();
      if (res?.unlocked) {
        await loadItems(false);
        await loadSite();
      }
      const prefs = await sendMessage({ type: 'AUTOFILL_GET_PREFS' });
      if (prefs?.success) {
        setAutofill(
          Object.fromEntries(AUTOFILL_SWITCHES.map(({ key }) => [key, prefs[key] !== false]))
        );
      }
      setLoading(false);
    })();
  }, [refreshStatus, loadItems, loadSite]);

  const notify = (message) => {
    setToast(message);
    setTimeout(() => setToast(''), 2500);
  };

  const onUnlocked = async () => {
    setListState('loading');
    await refreshStatus();
    await loadItems(showTrash);
    await loadSite();
  };

  const onSave = async (type, fields, existing) => {
    const res = await sendMessage({
      type: 'VAULT_SAVE_ITEM',
      payload: { type, fields, existing },
    });
    if (res?.success) {
      setEditing(null);
      await loadItems(showTrash);
      // A login just added or re-pointed may now belong to this page.
      await loadSite();
      notify('Saved');
    }
    return res;
  };

  const onTrash = async (item) => {
    const res = await sendMessage({ type: 'VAULT_TRASH_ITEM', payload: { id: item.id } });
    if (res?.success) {
      await loadItems(showTrash);
      notify('Moved to trash');
    } else notify(res?.error || 'Could not move to trash');
  };

  const onRestore = async (item) => {
    const res = await sendMessage({ type: 'VAULT_RESTORE_ITEM', payload: { id: item.id } });
    if (res?.success) {
      await loadItems(showTrash);
      notify('Restored');
    } else notify(res?.error || 'Could not restore');
  };

  const onDelete = async (item) => {
    const res = await sendMessage({ type: 'VAULT_DELETE_ITEM', payload: { id: item.id } });
    if (res?.success) {
      await loadItems(showTrash);
      notify('Deleted permanently');
    } else notify(res?.error || 'Could not delete');
  };

  /**
   * Fill into the active tab. The background re-checks a login against the
   * page's own URL, so a login saved for another site is refused here rather
   * than typed into the wrong form.
   */
  const onFill = async (item) => {
    const res = await sendMessage({
      type: 'AUTOFILL_ACTIVE_TAB',
      payload: { itemId: item.id, kind: item.type },
    });
    if (res?.success) window.close();
    else notify(res?.error || 'Could not fill this page');
  };

  const onToggleAutofill = async (key, next) => {
    setAutofill((current) => ({ ...current, [key]: next }));
    await sendMessage({ type: 'AUTOFILL_SET_PREFS', payload: { [key]: next } });
  };

  const onLock = async () => {
    await sendMessage({ type: 'VAULT_LOCK' });
    setItems([]);
    await refreshStatus();
  };

  /**
   * Hand a vault import to the options page.
   *
   * This used to run in the popup, and could not work there. A popup is
   * dismissed as soon as it loses focus, and both halves of the old flow took
   * focus away: the file chooser, and then `window.prompt` for the export
   * passphrase. Chrome suppresses JS dialogs in an action popup, so the prompt
   * returned null and the handler took its `passphrase === null` cancel path --
   * silently, with no message -- if the popup had not already closed under the
   * file chooser. Either way not one item was ever sent, which is exactly what
   * an import of a 3,000-item database looked like: the window vanished and the
   * vault stayed empty.
   *
   * The options page is an ordinary extension tab, so it keeps focus through a
   * file chooser, can ask for a passphrase in the page, and can stay open long
   * enough to show progress.
   */
  const openOptions = (section) => {
    const api = getExtApi();
    if (!api) return;
    // A tab at the section asked for: `import`, `import-bitwarden` (the import
    // with its source already chosen) or `autofill`. The options page cannot be
    // handed a fragment through openOptionsPage.
    const url = api.runtime.getURL(`options/index.html#${section}`);
    if (api.tabs?.create) api.tabs.create({ url });
    else if (api.runtime.openOptionsPage) api.runtime.openOptionsPage();
    else window.open(url);
  };

  const visible = useMemo(() => filterItems(items, query), [items, query]);
  // The logins for this page lead the list, unless the person is searching or
  // looking at the trash.
  const { matches, rest } = useMemo(
    () => (query || showTrash ? { matches: [], rest: visible } : splitMatches(visible, site.ids)),
    [visible, site.ids, query, showTrash]
  );
  const rowProps = {
    trash: showTrash,
    onOpen: (it) => setEditing({ item: it }),
    onCopy: (value) => copySecret(value, (err) => notify(err || 'Password copied')),
    onFill,
    onTrash,
    onRestore,
    onDelete,
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-10 text-sm text-slate-500">
        Loading vault…
      </div>
    );
  }

  if (status?.sessionSupported === false) {
    return (
      <div className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">
        This browser cannot hold an unlocked vault safely in memory, so the vault is unavailable
        here.
      </div>
    );
  }

  if (!status?.unlocked) {
    return (
      <VaultUnlock
        exists={Boolean(status?.exists)}
        onSetup={(password) => sendMessage({ type: 'VAULT_SETUP', payload: { password } })}
        onUnlock={(password) => sendMessage({ type: 'VAULT_UNLOCK', payload: { password } })}
        onRecover={(recoveryKey, newPassword) =>
          sendMessage({ type: 'VAULT_RECOVER', payload: { recoveryKey, newPassword } })
        }
        onUnlocked={onUnlocked}
      />
    );
  }

  if (editing) {
    return (
      <VaultItemEditor
        item={editing.item || null}
        type={editing.type}
        onSave={onSave}
        onCancel={() => setEditing(null)}
      />
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={showTrash ? 'Search trash…' : 'Search vault…'}
          className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
        />
        <button
          type="button"
          onClick={onLock}
          className="shrink-0 rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          title="Lock the vault"
        >
          Lock
        </button>
      </div>

      {!showTrash && (
        <div className="flex flex-wrap gap-1.5">
          {NEW_ITEM_TYPES.map((type) => (
            <button
              key={type}
              type="button"
              onClick={() => setEditing({ type })}
              className="flex-1 rounded-lg border border-dashed border-slate-300 py-1.5 text-[11px] font-medium text-slate-600 hover:border-primary-400 hover:text-primary-700"
            >
              + {TYPE_META[type].label}
            </button>
          ))}
        </div>
      )}

      {failed.length > 0 && (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
          {failed.length} {failed.length === 1 ? 'item' : 'items'} could not be decrypted and are
          hidden.
        </p>
      )}

      {matches.length > 0 && (
        <div className="space-y-1.5" aria-label={`Logins for ${site.host}`}>
          <p className="px-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
            For {site.host}
          </p>
          {matches.map((item) => (
            <ItemRow key={item.id} item={item} {...rowProps} />
          ))}
          {rest.length > 0 && (
            <p className="px-1 pt-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              Everything else
            </p>
          )}
        </div>
      )}

      <div className="space-y-1.5">
        {listState === 'loading' ? (
          <p className="px-3 py-6 text-center text-xs text-slate-500">Loading your vault…</p>
        ) : listState === 'error' ? (
          <div
            role="alert"
            className="rounded-lg bg-amber-50 px-3 py-6 text-center text-xs text-amber-800"
          >
            <p>{listError}</p>
            <p className="mt-1">Your saved items are safe. They could not be shown just now.</p>
            <button
              type="button"
              onClick={() => {
                setListState('loading');
                loadItems(showTrash);
              }}
              className="mt-3 rounded-lg bg-primary-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-primary-700"
            >
              Try again
            </button>
          </div>
        ) : visible.length === 0 ? (
          <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-6 text-center text-xs text-slate-500">
            <p>
              {query
                ? 'Nothing matches that search.'
                : showTrash
                  ? 'The trash is empty.'
                  : 'Your vault is empty. Add a login, or bring your passwords over from another manager.'}
            </p>
            {!query && !showTrash && (
              <button
                type="button"
                onClick={() => openOptions('import-bitwarden')}
                className="mt-3 rounded-lg bg-primary-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-primary-700"
              >
                Import from Bitwarden
              </button>
            )}
          </div>
        ) : (
          <>
            {rest.slice(0, limit).map((item) => (
              <ItemRow key={item.id} item={item} {...rowProps} />
            ))}
            {rest.length > limit && (
              <button
                type="button"
                onClick={() => setLimit((n) => n + ROWS_AT_ONCE)}
                className="w-full rounded-lg border border-slate-300 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Show more ({(rest.length - limit).toLocaleString()} left)
              </button>
            )}
          </>
        )}
      </div>

      <div className="flex items-center justify-between border-t border-slate-200 pt-2">
        <button
          type="button"
          onClick={async () => {
            const next = !showTrash;
            setShowTrash(next);
            setQuery('');
            setItems([]);
            setLimit(ROWS_AT_ONCE);
            setListState('loading');
            await loadItems(next);
          }}
          className="text-xs font-medium text-slate-600 hover:text-slate-900"
        >
          {showTrash ? '← Back to vault' : 'Trash'}
        </button>

        {!showTrash && (
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setShowSettings((open) => !open)}
              aria-expanded={showSettings}
              className="text-xs font-medium text-slate-600 hover:text-slate-900"
            >
              Autofill
            </button>
            <button
              type="button"
              onClick={() => openOptions('import')}
              className="text-xs font-medium text-primary-600 hover:underline"
            >
              Import
            </button>
          </div>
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

      {!showTrash && showSettings && (
        <div className="space-y-1.5 rounded-lg border border-slate-200 bg-slate-50 p-2.5">
          {AUTOFILL_SWITCHES.map(({ key, label }) => (
            <label key={key} className="flex items-start gap-2 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={autofill[key]}
                // Suggestions on focus mean nothing with the in-field offer off.
                disabled={key === 'menuOnFocus' && !autofill.inlineMenu}
                onChange={(e) => onToggleAutofill(key, e.target.checked)}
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
              Settings
            </button>
            .
          </p>
        </div>
      )}

      <p className="px-1 text-[11px] leading-relaxed text-slate-400">
        Everything here is encrypted on this device before it is saved. MarkSyncr cannot read your
        vault, and cannot reset your vault password. Copied passwords clear from the clipboard after
        30 seconds.
      </p>
    </div>
  );
}
