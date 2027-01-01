import React, { useCallback, useEffect, useState } from 'react';
import { VaultUnlock } from '../popup/components/vault/VaultUnlock.jsx';
import { getExtApi, sendMessage } from '../lib/send.js';

/**
 * The question a passkey request puts to the person.
 *
 * A window of the extension's own, so the page that asked can neither draw
 * over it nor press its buttons. It shows the site the browser reports, and
 * nothing the page said about itself except the account name.
 */

const row =
  'block w-full rounded-lg border px-3 py-2.5 text-left hover:border-primary-400 hover:bg-primary-50 disabled:opacity-50';

/**
 * Ask the background about this request. The browser may have stopped the
 * worker that knew it; the page then hands it to the next one, a moment later.
 * "Gone" is only believed once that has had time to happen.
 */
async function askAbout(message) {
  let res;
  for (const pause of [0, 300, 700, 1500]) {
    if (pause) await new Promise((resolve) => setTimeout(resolve, pause));
    res = await sendMessage(message);
    if (!res.gone) break;
  }
  return res;
}

export function PasskeyPrompt({ id }) {
  const [request, setRequest] = useState(null);
  const [choice, setChoice] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const res = await askAbout({ type: 'PASSKEY_PENDING', payload: { id } });
    if (!res.success) {
      if (res.gone) window.close();
      else setError(res.error || 'Could not reach MarkSyncr');
      return;
    }
    setRequest(res);
    // Start on the likeliest: the only passkey, or the login of the same name.
    if (res.kind === 'get') setChoice(res.passkeys?.[0]?.id || '');
    else setChoice(res.logins?.find((login) => login.same)?.id || '');
  }, [id]);
  useEffect(() => {
    load();
  }, [load]);
  // Tell the background which question this window shows, and tell the next
  // worker too when the browser stops this one: that is how it finds us.
  useEffect(() => {
    let port = null;
    let closed = false;
    const connect = () => {
      if (closed) return;
      try {
        port = getExtApi().runtime.connect({ name: 'marksyncr-passkey-window' });
        port.onDisconnect.addListener(() => setTimeout(connect, 100));
        port.postMessage({ id });
      } catch {
        // The extension itself was updated or removed.
        window.close();
      }
    };
    connect();
    return () => {
      closed = true;
      port?.disconnect();
    };
  }, [id]);
  // Reading takes as long as it takes; the background must not nod off.
  useEffect(() => {
    const beat = setInterval(async () => {
      const res = await askAbout({ type: 'PASSKEY_PENDING', payload: { id } });
      if (res.gone) window.close();
    }, 15_000);
    return () => clearInterval(beat);
  }, [id]);

  const answer = async (action, picked) => {
    setError('');
    setBusy(true);
    const res = await askAbout({
      type: 'PASSKEY_ANSWER',
      payload: { id, action, choice: picked },
    });
    setBusy(false);
    if (res.success || res.gone) window.close();
    else if (res.locked) load();
    else setError(res.error || 'That did not work');
  };

  if (!request) {
    return <p className="p-10 text-center text-sm text-slate-500">{error || 'Loading…'}</p>;
  }

  const get = request.kind === 'get';
  const passkeys = request.passkeys || [];
  const unasked = (request.unasked || []).filter(Boolean);
  const chosen = get ? passkeys.find((passkey) => passkey.id === choice) : null;

  const submit = async (event) => {
    event.preventDefault();
    if (chosen?.reprompt) {
      setBusy(true);
      const res = await sendMessage({
        type: 'PASSKEY_VERIFY',
        payload: { password, itemId: chosen.itemId },
      });
      setBusy(false);
      if (!res.success) {
        setError(res.error || 'Incorrect password');
        return;
      }
    }
    answer('use', choice || undefined);
  };

  const other = (
    <button
      type="button"
      disabled={busy}
      onClick={() => answer('other')}
      className="w-full py-1 text-center text-xs text-slate-500 underline hover:text-slate-700"
    >
      Use another device or app instead
    </button>
  );

  return (
    <main className="space-y-4 p-5">
      <header>
        <h1 className="text-base font-semibold text-slate-900">
          {get ? 'Sign in with a passkey' : 'Save a passkey'}
        </h1>
        <p className="mt-0.5 break-all text-sm text-slate-600">
          for <span className="font-medium text-slate-900">{request.host}</span>
          {!get && request.user ? ` as ${request.user}` : ''}
        </p>
      </header>

      {request.locked ? (
        <>
          <VaultUnlock
            exists={request.exists}
            onSetup={(pass) => sendMessage({ type: 'VAULT_SETUP', payload: { password: pass } })}
            onUnlock={(pass) => sendMessage({ type: 'VAULT_UNLOCK', payload: { password: pass } })}
            onRecover={(recoveryKey, newPassword) =>
              sendMessage({ type: 'VAULT_RECOVER', payload: { recoveryKey, newPassword } })
            }
            onUnlocked={load}
          />
          {other}
        </>
      ) : request.already ? (
        <>
          <p className="text-sm text-slate-700">
            Your vault already has a passkey for this account on {request.host}.
          </p>
          <button
            type="button"
            onClick={() => answer('already')}
            className="w-full rounded-lg bg-primary-600 py-2 text-sm font-medium text-white hover:bg-primary-700"
          >
            OK
          </button>
          {other}
        </>
      ) : request.error ? (
        <>
          <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700" role="alert">
            Your vault is unlocked, but could not be read: {request.error}
          </p>
          <button
            type="button"
            onClick={load}
            className="w-full rounded-lg bg-primary-600 py-2 text-sm font-medium text-white hover:bg-primary-700"
          >
            Try again
          </button>
          {other}
        </>
      ) : (
        <form onSubmit={submit} className="space-y-3">
          {get && passkeys.length === 0 && (
            <p className="text-sm text-slate-700">
              {request.unasked?.length > 0
                ? `Your vault has a passkey for ${request.rpId}${
                    unasked.length > 0 ? ` (${unasked.join(', ')})` : ''
                  }, but ${request.host} is asking for a different one. Sign in another way, then add a new passkey in your account there and save it here.`
                : `There is no passkey for ${request.host} in your vault. If Bitwarden has it, import from Bitwarden again. If not, sign in another way, then add a new passkey in your account there and save it here.`}
            </p>
          )}
          <div className="max-h-64 space-y-1.5 overflow-auto" role="radiogroup">
            {(get
              ? passkeys.map((passkey) => ({ ...passkey, detail: passkey.user }))
              : [
                  { id: '', name: 'Save as a new login', detail: request.user },
                  ...request.logins.map((login) => ({
                    ...login,
                    detail: [login.user, login.replaces && 'replaces the passkey it has']
                      .filter(Boolean)
                      .join(' · '),
                  })),
                ]
            ).map((option) => (
              <button
                key={option.id || 'new'}
                type="button"
                role="radio"
                aria-checked={choice === option.id}
                onClick={() => setChoice(option.id)}
                className={`${row} ${choice === option.id ? 'border-primary-500 bg-primary-50' : 'border-slate-200'}`}
              >
                <span className="block truncate text-sm font-medium text-slate-800">
                  {option.name}
                </span>
                {option.detail && (
                  <span className="block truncate text-xs text-slate-500">{option.detail}</span>
                )}
              </button>
            ))}
          </div>
          {chosen?.reprompt && (
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Vault password"
              aria-label="Vault password"
              autoComplete="current-password"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
          )}
          {error && (
            <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700" role="alert">
              {error}
            </p>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => answer('cancel')}
              className="flex-1 rounded-lg border border-slate-300 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            {(!get || passkeys.length > 0) && (
              <button
                type="submit"
                disabled={busy || (get && !choice)}
                className="flex-1 rounded-lg bg-primary-600 py-2 text-sm font-medium text-white hover:bg-primary-700 disabled:opacity-50"
              >
                {busy ? 'Working…' : get ? 'Sign in' : 'Save passkey'}
              </button>
            )}
          </div>
          {other}
        </form>
      )}
    </main>
  );
}
