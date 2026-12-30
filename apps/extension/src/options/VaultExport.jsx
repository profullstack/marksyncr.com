import React, { useState } from 'react';
import { exportBitwardenJson, exportCsv, exportOpenCredsDatabase } from '@marksyncr/vault';
import { sendMessage } from '../lib/send.js';

/**
 * Take the vault out as a file. The vault password is asked for whatever the
 * format, and the file is made in this page: nothing is sent anywhere.
 */

const FORMATS = [
  {
    id: 'opencreds',
    label: 'Encrypted backup (.opencreds)',
    hint: 'Everything, passkeys included, locked with a password you choose. MarkSyncr can read it back.',
  },
  {
    id: 'bitwarden',
    label: 'Bitwarden JSON, not encrypted',
    hint: 'Everything, passkeys included, in the clear. Bitwarden and most other managers import it.',
  },
  {
    id: 'csv',
    label: 'CSV, not encrypted',
    hint: 'Logins and notes only, in the clear. Passkeys, cards and identities are left out.',
  },
];

function download(name, type, text) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const input =
  'w-full max-w-sm rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500';

export function VaultExport() {
  const [format, setFormat] = useState('opencreds');
  const [password, setPassword] = useState('');
  const [filePassword, setFilePassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const encrypted = format === 'opencreds';

  const run = async () => {
    const checked = await sendMessage({ type: 'VAULT_VERIFY', payload: { password } });
    if (!checked.success) throw new Error(checked.error);
    const vault = await sendMessage({ type: 'VAULT_LIST', payload: {} });
    if (vault.locked) throw new Error('Unlock the vault from the toolbar button first.');
    if (!vault.success) throw new Error(vault.error);
    // What the server keeps about a row is no part of the item.
    const items = vault.items.map(({ revision: _r, deletedAt: _d, ...item }) => item);
    const name = `marksyncr-vault-${new Date().toISOString().slice(0, 10)}`;

    if (encrypted) {
      const db = await exportOpenCredsDatabase({ folders: [], items }, { passphrase: filePassword });
      download(`${name}.opencreds`, 'application/json', JSON.stringify(db));
      return `Exported ${items.length} items, encrypted.`;
    }
    if (format === 'bitwarden') {
      download(`${name}.json`, 'application/json', JSON.stringify(exportBitwardenJson(items), null, 2));
      return `Exported ${items.length} items. The file is not encrypted: delete it once you have used it.`;
    }
    const { csv, written, left } = exportCsv(items);
    download(`${name}.csv`, 'text/csv', csv);
    return `Exported ${written} items${left ? `, leaving out ${left} a CSV cannot hold` : ''}. The file is not encrypted: delete it once you have used it.`;
  };

  const submit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      setMessage({ ok: true, text: await run() });
      setPassword('');
      setFilePassword('');
    } catch (err) {
      setMessage({ ok: false, text: err.message || 'Could not export the vault' });
    }
    setBusy(false);
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      {FORMATS.map(({ id, label, hint }) => (
        <label key={id} className="flex items-start gap-3">
          <input
            type="radio"
            name="vault-export-format"
            checked={format === id}
            onChange={() => setFormat(id)}
            className="mt-1"
          />
          <span>
            <span className="block text-sm font-medium text-slate-900">{label}</span>
            <span className="block text-sm text-slate-500">{hint}</span>
          </span>
        </label>
      ))}
      {encrypted && (
        <input
          type="password"
          value={filePassword}
          onChange={(e) => setFilePassword(e.target.value)}
          placeholder="Password for the file"
          aria-label="Password for the file"
          autoComplete="new-password"
          className={input}
        />
      )}
      <input
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        placeholder="Your vault password"
        aria-label="Your vault password"
        autoComplete="current-password"
        className={input}
      />
      {message && (
        <p
          role={message.ok ? 'status' : 'alert'}
          className={`rounded-lg px-4 py-3 text-sm ${message.ok ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'}`}
        >
          {message.text}
        </p>
      )}
      <button
        type="submit"
        disabled={busy || !password || (encrypted && !filePassword)}
        className="rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700 disabled:opacity-50"
      >
        {busy ? 'Exporting…' : 'Export vault'}
      </button>
    </form>
  );
}
