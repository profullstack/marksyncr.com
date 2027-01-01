import React, { useRef, useState } from 'react';
import { BITWARDEN_SERVERS, openBitwardenAccount } from '@marksyncr/vault';
import { getExtApi } from '../lib/send.js';

/** Kept so Bitwarden asks for its emailed "new device" code once, not every time. */
const DEVICE_KEY = 'bitwarden-import-device';

const INPUT =
  'mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500';

const METHOD_WORDS = {
  authenticator: 'The 6-digit code from your authenticator app',
  email: 'The code Bitwarden emailed you',
  yubikey: 'Touch your YubiKey with this box selected',
};

async function deviceId() {
  const storage = getExtApi()?.storage?.local;
  const stored = (await storage?.get(DEVICE_KEY))?.[DEVICE_KEY];
  if (stored) return stored;
  const made = globalThis.crypto.randomUUID();
  await storage?.set({ [DEVICE_KEY]: made });
  return made;
}

/** Chrome grants this on install; Firefox leaves it to the person to allow. */
async function allowBitwarden(server) {
  const permissions = getExtApi()?.permissions;
  if (!permissions?.request) return true;
  return permissions.request({ origins: [`${server.identity}/*`, `${server.api}/*`] });
}

/**
 * Import straight from a Bitwarden account: sign in, and everything follows.
 *
 * The sign-in goes from this page to Bitwarden and nowhere else. The password
 * is dropped as soon as the vault has been read, and no token is kept.
 *
 * @param {{ disabled: boolean, onVault: (parsed: Object) => void }} props
 *   `onVault` is given what the account held, in the shape a parsed file has.
 */
export function BitwardenSignIn({ disabled, onVault }) {
  const account = useRef(null);
  const [region, setRegion] = useState('us');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  /** What is being asked for: the sign-in, a two-step code, or a device code. */
  const [step, setStep] = useState('sign-in');
  const [methods, setMethods] = useState([]);
  const [method, setMethod] = useState('');
  const [code, setCode] = useState('');
  const [working, setWorking] = useState('');
  const [error, setError] = useState('');

  const startOver = () => {
    account.current = null;
    setStep('sign-in');
    setCode('');
    setError('');
  };

  const choose = async (next) => {
    setMethod(next);
    setCode('');
    if (next === 'email') await account.current.sendEmailCode();
  };

  const attempt = async (work) => {
    setError('');
    try {
      await work();
    } catch (err) {
      setError(err?.message || 'The import from Bitwarden failed.');
    } finally {
      setWorking('');
    }
  };

  const proceed = async (answer) => {
    const result = await account.current.signIn(answer);
    if (result.status === 'two-factor') {
      setMethods(result.methods);
      setStep('two-factor');
      await choose(result.methods[0]);
      return;
    }
    if (result.status === 'device-code') {
      setCode('');
      setStep('device-code');
      return;
    }
    setWorking('Reading your Bitwarden vault…');
    const parsed = await account.current.download();
    account.current = null;
    setPassword('');
    onVault(parsed);
  };

  const onSubmit = (event) => {
    event.preventDefault();
    if (disabled || working) return;
    const server = BITWARDEN_SERVERS[region];
    // Asked before anything is awaited: it only counts as part of the click.
    const allowed = step === 'sign-in' ? allowBitwarden(server) : null;
    setWorking('Signing in to Bitwarden…');
    attempt(async () => {
      if (step === 'sign-in') {
        if (!(await allowed)) throw new Error('MarkSyncr needs permission to reach Bitwarden.');
        account.current = openBitwardenAccount({
          server,
          email,
          password,
          deviceId: await deviceId(),
        });
        await proceed();
      } else if (step === 'two-factor') await proceed({ method, code });
      else await proceed({ deviceCode: code });
    });
  };

  const ready = step === 'sign-in' ? email.trim() && password : code.trim();

  return (
    <form
      onSubmit={onSubmit}
      aria-label="Import from your Bitwarden account"
      className="space-y-3 rounded-lg border border-primary-200 bg-primary-50/40 p-4"
    >
      <div>
        <p className="text-sm font-medium text-slate-900">Import everything from Bitwarden</p>
        <p className="mt-1 text-sm text-slate-600">
          Logins, passkeys, cards, identities, notes and folders, in one go. No export file needed.
          Use the same email and master password as the Bitwarden extension.
        </p>
      </div>

      {step === 'sign-in' && (
        <>
          <label className="block text-sm font-medium text-slate-900">
            Bitwarden email
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={Boolean(working)}
              autoComplete="off"
              className={INPUT}
            />
          </label>
          <label className="block text-sm font-medium text-slate-900">
            Bitwarden master password
            <input
              type="password"
              aria-label="Bitwarden master password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={Boolean(working)}
              autoComplete="off"
              className={INPUT}
            />
          </label>
          <label className="block text-sm font-medium text-slate-900">
            Account on
            <select
              value={region}
              onChange={(e) => setRegion(e.target.value)}
              disabled={Boolean(working)}
              className={INPUT}
            >
              {Object.entries(BITWARDEN_SERVERS).map(([id, server]) => (
                <option key={id} value={id}>
                  {server.label}
                </option>
              ))}
            </select>
          </label>
        </>
      )}

      {step !== 'sign-in' && (
        <label className="block text-sm font-medium text-slate-900">
          {step === 'device-code'
            ? 'Bitwarden emailed you a code, because it has not seen MarkSyncr before'
            : METHOD_WORDS[method]}
          <input
            type="text"
            aria-label="Verification code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            disabled={Boolean(working)}
            autoComplete="one-time-code"
            autoFocus
            className={INPUT}
          />
        </label>
      )}

      {error && (
        <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={disabled || Boolean(working) || !ready}
          className="rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {working || (step === 'sign-in' ? 'Import from Bitwarden' : 'Continue')}
        </button>
        {step === 'two-factor' &&
          methods
            .filter((other) => other !== method)
            .map((other) => (
              <button
                key={other}
                type="button"
                disabled={Boolean(working)}
                onClick={() => attempt(() => choose(other))}
                className="text-sm text-primary-700 underline"
              >
                Use {other === 'email' ? 'an emailed code' : other === 'yubikey' ? 'a YubiKey' : 'the authenticator app'}
              </button>
            ))}
        {step !== 'sign-in' && !working && (
          <button type="button" onClick={startOver} className="text-sm text-slate-600 underline">
            Start over
          </button>
        )}
      </div>

      <p className="text-xs text-slate-500">
        Your master password stays in this page and is never sent to MarkSyncr. Everything is
        decrypted here, then encrypted under your own vault. Bitwarden is only read, not changed,
        and will list this as a device called “MarkSyncr import”.
      </p>
    </form>
  );
}
