import React, { useCallback, useEffect, useState } from 'react';

/**
 * Autofill and save-prompt settings, and the sites the person chose never to
 * be asked about.
 *
 * The switches are the same ones the popup shows. The lists live here because
 * they need room: "Never for this site" is pressed in passing on a page, and
 * the only way back is somewhere to see and undo it.
 */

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

export const SWITCHES = [
  {
    key: 'inlineMenu',
    label: 'Offer to fill logins and cards in page fields',
    hint: 'Shows a small MarkSyncr button in sign-in and payment fields when something saved matches the site.',
  },
  {
    key: 'menuOnFocus',
    label: 'Show suggestions as soon as a field is selected',
    hint: 'Otherwise they open when you press the button in the field.',
    needs: 'inlineMenu',
  },
  {
    key: 'askToSave',
    label: 'Ask to save new logins and changed passwords',
    hint: 'After you sign in, sign up or change a password, MarkSyncr asks before saving anything.',
  },
  {
    key: 'askToSaveCards',
    label: 'Ask to save cards used at checkout',
    hint: 'Only on secure (https) pages, and only after you pay.',
  },
  {
    key: 'passkeys',
    label: 'Save passkeys, and sign in with them',
    hint: 'When a site offers a passkey, MarkSyncr asks first. Turn this off to leave passkeys to the browser or another password manager.',
  },
  {
    key: 'badge',
    label: 'Show how many logins a site has on the toolbar button',
    hint: 'On sites with none, the button shows what the Shield blocked, as before.',
  },
  {
    key: 'fillOnLoad',
    label: 'Fill sign-in forms as soon as a page opens',
    hint: 'Off by default. It hands the password to the page without asking, including a page that has been tampered with.',
  },
];

const LISTS = [
  {
    kind: 'logins',
    title: 'Never ask to save logins on',
    empty: 'No sites. MarkSyncr asks everywhere.',
  },
  {
    kind: 'cards',
    title: 'Never ask to save cards on',
    empty: 'No sites. MarkSyncr asks at every checkout.',
  },
];

export function AutofillSettings() {
  const [prefs, setPrefs] = useState(null);
  const [never, setNever] = useState({ logins: [], cards: [] });
  const [drafts, setDrafts] = useState({ logins: '', cards: '' });
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const [p, n] = await Promise.all([
      sendMessage({ type: 'AUTOFILL_GET_PREFS' }),
      sendMessage({ type: 'AUTOFILL_GET_NEVER' }),
    ]);
    if (p?.success)
      setPrefs(Object.fromEntries(SWITCHES.map(({ key }) => [key, Boolean(p[key])])));
    if (n?.success) setNever({ logins: n.logins || [], cards: n.cards || [] });
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const toggle = async (key, value) => {
    setPrefs((current) => ({ ...current, [key]: value }));
    const res = await sendMessage({ type: 'AUTOFILL_SET_PREFS', payload: { [key]: value } });
    if (!res?.success) load();
  };

  const add = async (kind) => {
    setError('');
    const site = drafts[kind].trim();
    if (!site) return;
    const res = await sendMessage({ type: 'AUTOFILL_ADD_NEVER', payload: { kind, site } });
    if (!res?.success) {
      setError(res?.error || 'Could not add that site');
      return;
    }
    setNever({ logins: res.logins || [], cards: res.cards || [] });
    setDrafts((current) => ({ ...current, [kind]: '' }));
  };

  const remove = async (kind, host) => {
    const res = await sendMessage({ type: 'AUTOFILL_REMOVE_NEVER', payload: { kind, host } });
    if (res?.success) setNever({ logins: res.logins || [], cards: res.cards || [] });
  };

  if (!prefs) return <p className="text-sm text-slate-500">Loading…</p>;

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        {SWITCHES.map(({ key, label, hint, needs }) => (
          <label key={key} className="flex items-start gap-3">
            <input
              type="checkbox"
              checked={prefs[key]}
              disabled={Boolean(needs) && !prefs[needs]}
              onChange={(e) => toggle(key, e.target.checked)}
              className="mt-1"
            />
            <span>
              <span className="block text-sm font-medium text-slate-900">{label}</span>
              <span className="block text-sm text-slate-500">{hint}</span>
            </span>
          </label>
        ))}
        <p className="text-sm text-slate-500">
          Ctrl+Shift+L (⌘+Shift+L on Mac) fills the login for the current site. A login is only
          offered on the site it was saved for, and nothing is filled until you pick it unless you
          turn that on above.
        </p>
      </div>

      {error && (
        <p className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700" role="alert">
          {error}
        </p>
      )}

      {LISTS.map(({ kind, title, empty }) => (
        <div key={kind}>
          <h3 className="text-sm font-medium text-slate-900">{title}</h3>
          {never[kind].length === 0 ? (
            <p className="mt-1 text-sm text-slate-500">{empty}</p>
          ) : (
            <ul className="mt-2 divide-y divide-slate-200 rounded-lg border border-slate-200">
              {never[kind].map((host) => (
                <li key={host} className="flex items-center justify-between px-3 py-2 text-sm">
                  <span className="font-mono text-slate-700">{host}</span>
                  <button
                    type="button"
                    onClick={() => remove(kind, host)}
                    aria-label={`Ask again on ${host}`}
                    className="text-sm font-medium text-primary-600 hover:underline"
                  >
                    Ask again
                  </button>
                </li>
              ))}
            </ul>
          )}
          <form
            className="mt-2 flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              add(kind);
            }}
          >
            <input
              type="text"
              value={drafts[kind]}
              onChange={(e) => setDrafts((current) => ({ ...current, [kind]: e.target.value }))}
              aria-label={`${title}: add a site`}
              placeholder="example.com"
              autoComplete="off"
              spellCheck={false}
              className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
            />
            <button
              type="submit"
              disabled={!drafts[kind].trim()}
              className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              Add
            </button>
          </form>
        </div>
      ))}
    </div>
  );
}
