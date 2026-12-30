import React, { useState } from 'react';
import { sendMessage } from '../../../lib/send.js';

/**
 * The vault password again, for an item set to ask for it.
 * @param {Object} props
 * @param {{ id: string, name: string }} props.item
 * @param {() => void} props.onVerified
 * @param {() => void} props.onCancel
 */
export function Reprompt({ item, onVerified, onCancel }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    const res = await sendMessage({ type: 'VAULT_VERIFY', payload: { id: item.id, password } });
    setBusy(false);
    if (res.success) onVerified();
    else setError(res.error || 'Incorrect password');
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      <p className="text-sm text-slate-700">
        <span className="font-medium">{item.name || 'This item'}</span> asks for your vault password
        each time.
      </p>
      <input
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        aria-label="Vault password"
        autoComplete="current-password"
        autoFocus
        className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
      />
      {error && (
        <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700" role="alert">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="flex-1 rounded-lg border border-slate-300 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={busy || !password}
          className="flex-1 rounded-lg bg-primary-600 py-2 text-sm font-medium text-white hover:bg-primary-700 disabled:opacity-50"
        >
          {busy ? 'Checking…' : 'Continue'}
        </button>
      </div>
    </form>
  );
}
