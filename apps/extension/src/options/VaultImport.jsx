import React, { useEffect, useRef, useState } from 'react';
import {
  detectImportKind,
  inspectOpenCredsFile,
  parseBitwardenExport,
  parseImport,
  parseOpenCredsImport,
  IMPORT_SOURCES,
} from '@marksyncr/vault';
import { sendMessage } from '../lib/send.js';
import { BitwardenSignIn } from './BitwardenSignIn.jsx';

/**
 * Vault import, on the options page rather than in the popup.
 *
 * The popup could not host this. It is dismissed the moment it loses focus, and
 * a file chooser and a passphrase prompt both take focus; Chrome additionally
 * suppresses JS dialogs in an action popup, so `window.prompt` returned null
 * and the old handler cancelled silently. An import of a large OpenCreds
 * database looked exactly like a crash -- the window vanished, nothing was
 * written, and no message explained why.
 *
 * An options tab has none of those constraints: it survives the file chooser,
 * it can ask for the passphrase in the page, and it stays open long enough to
 * show progress for a database of a few thousand items.
 *
 * The flow is the same whatever the file is: choose where it came from (which
 * only changes the instructions), choose the file, unlock it if it is
 * encrypted, look at what it holds, then import. Nothing is written until the
 * last step, and everything up to it happens in this page: the file is read,
 * decrypted and parsed here and never leaves the browser.
 */

/** How often to ask the background how far the import has got. */
const POLL_MS = 400;
/** How often to look again while waiting for the vault to be unlocked. */
const STATUS_POLL_MS = 2500;

/** Times an import the browser cut short is picked up again without asking. */
const MAX_RESUMES = 5;

/** Where a file can come from. The choice only changes the instructions. */
export const SOURCES = [
  { id: 'bitwarden', label: 'Bitwarden' },
  { id: 'csv', label: '1Password or Chrome' },
  { id: 'opencreds', label: 'OpenCreds' },
];

const TYPE_WORDS = {
  login: ['login', 'logins'],
  card: ['card', 'cards'],
  identity: ['identity', 'identities'],
  note: ['note', 'notes'],
  key: ['key', 'keys'],
  account: ['account', 'accounts'],
};

function count(n, [one, many]) {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * What a parsed file holds, in words: what will be imported, and what could
 * not come across. A person should know both before anything is written.
 *
 * @param {{ items: Object[], skipped?: Array, summary?: Object }} parsed
 * @returns {{ total: number, counts: string[], notes: string[], skipped: Array }}
 */
export function describeImport(parsed) {
  const items = parsed?.items || [];
  const tally = {};
  for (const item of items) tally[item.type] = (tally[item.type] || 0) + 1;
  const counts = Object.keys(TYPE_WORDS)
    .filter((type) => tally[type])
    .map((type) => count(tally[type], TYPE_WORDS[type]));

  const notes = [];
  const summary = parsed?.summary;
  if (summary?.inFolders) {
    notes.push(
      `${count(summary.inFolders, ['item keeps its folder', 'items keep their folders'])} (${count(summary.folderCount || 0, ['folder', 'folders'])}).`
    );
  }
  if (summary?.passkeys) {
    notes.push(
      `${count(summary.passkeys, ['login has', 'logins have'])} a passkey, which will work from MarkSyncr. A login you imported before gets its passkey added.`
    );
  }
  if (summary?.passkeysSkipped) {
    notes.push(
      `${count(summary.passkeysSkipped, ['login has a passkey', 'logins have a passkey'])} that could not be read. The rest of each login is imported.`
    );
  }
  if (summary?.attachments) {
    notes.push(
      `${count(summary.attachments, ['item has', 'items have'])} file attachments, which a JSON export does not contain.`
    );
  }
  if (summary?.customFields) {
    notes.push(`${count(summary.customFields, ['custom field is', 'custom fields are'])} kept.`);
  }
  if (summary?.reprompt) {
    notes.push(
      `${count(summary.reprompt, ['item was', 'items were'])} set to ask for your master password again. They will ask for your vault password here.`
    );
  }
  if (summary?.totp) {
    notes.push(`${count(summary.totp, ['authenticator key is', 'authenticator keys are'])} kept.`);
  }
  return { total: items.length, counts, notes, skipped: parsed?.skipped || [] };
}

/** What an account held, by kind, to check against once it is here. */
function accountNotes(parsed) {
  const { counts, notes } = describeImport(parsed);
  return [`Bitwarden held ${counts.join(', ')}.`, ...notes];
}

/** The source to start on, read from the page address the popup linked to. */
export function sourceFromHash(hash) {
  const wanted = String(hash || '').replace(/^#import-?/, '');
  return SOURCES.some((source) => source.id === wanted) ? wanted : 'bitwarden';
}

function Steps({ children }) {
  return <ol className="list-decimal space-y-1.5 pl-5 text-sm text-slate-700">{children}</ol>;
}

function Instructions({ source }) {
  if (source === 'bitwarden') {
    return (
      <Steps>
        <li>
          In Bitwarden open <span className="font-medium">Settings</span>, then{' '}
          <span className="font-medium">Vault options</span>, then{' '}
          <span className="font-medium">Export vault</span>. In the web vault it is under{' '}
          <span className="font-medium">Tools</span>.
        </li>
        <li>
          Set <span className="font-medium">File format</span> to{' '}
          <span className="font-medium">.json</span>. It is the only format that keeps authenticator
          keys, password history, custom fields and every website of a login. A .csv works too, with
          less in it.
        </li>
        <li>
          For <span className="font-medium">Export type</span> choose{' '}
          <span className="font-medium">Password protected</span> and give it a file password. The
          file is then encrypted on disk, and that password opens it here. A plain .json also works.{' '}
          <span className="font-medium">Account restricted</span> does not: only Bitwarden can open
          that one.
        </li>
        <li>Choose the exported file below.</li>
      </Steps>
    );
  }
  if (source === 'csv') {
    return (
      <Steps>
        <li>
          Export a CSV: in 1Password, <span className="font-medium">File</span> then{' '}
          <span className="font-medium">Export</span>; in Chrome,{' '}
          <span className="font-medium">Google Password Manager</span> then{' '}
          <span className="font-medium">Settings</span> then{' '}
          <span className="font-medium">Export passwords</span>.
        </li>
        <li>
          Choose the file below. A CSV holds logins and little else: no folders, no password
          history, and it is not encrypted, so delete it once it is imported.
        </li>
      </Steps>
    );
  }
  return (
    <Steps>
      <li>
        Choose an OpenCreds database (<span className="font-mono text-xs">.opencreds</span>), from
        another MarkSyncr vault or any tool that writes the format.
      </li>
      <li>If it is encrypted, enter the passphrase it was exported under.</li>
    </Steps>
  );
}

/** Unlock the vault right here, rather than sending the person to the toolbar. */
function UnlockHere({ onUnlocked }) {
  const [password, setPassword] = useState('');
  const [state, setState] = useState({ busy: false, error: '' });

  const onSubmit = async (event) => {
    event.preventDefault();
    setState({ busy: true, error: '' });
    const res = await sendMessage({ type: 'VAULT_UNLOCK', payload: { password } });
    setState({ busy: false, error: res.success ? '' : res.error || 'Could not unlock the vault.' });
    if (!res.success) return;
    setPassword('');
    onUnlocked();
  };

  return (
    <form onSubmit={onSubmit} className="mt-2 flex flex-wrap items-center gap-2">
      <input
        type="password"
        aria-label="MarkSyncr vault password"
        placeholder="MarkSyncr vault password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        disabled={state.busy}
        autoComplete="off"
        className="min-w-0 flex-1 rounded-lg border border-amber-300 bg-white px-3 py-2 text-sm text-slate-900"
      />
      <button
        type="submit"
        disabled={state.busy || !password}
        className="rounded-lg bg-amber-700 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
      >
        {state.busy ? 'Unlocking…' : 'Unlock'}
      </button>
      {state.error && <p className="w-full text-red-700">{state.error}</p>}
    </form>
  );
}

export function VaultImport() {
  const fileRef = useRef(null);
  const pollRef = useRef(null);

  const [source, setSource] = useState(() =>
    sourceFromHash(typeof location !== 'undefined' ? location.hash : '')
  );
  const [vault, setVault] = useState(null);
  const [file, setFile] = useState(null);
  const [text, setText] = useState('');
  const [header, setHeader] = useState(null);
  const [kind, setKind] = useState(null);
  const [secret, setSecret] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  const [opening, setOpening] = useState(false);
  const [progress, setProgress] = useState(null);
  /** What the file holds, once it has been read. Plaintext: dropped after import. */
  const [parsed, setParsed] = useState(null);
  const [busy, setBusy] = useState(false);
  const [job, setJob] = useState(null);
  const [done, setDone] = useState(null);
  const [message, setMessage] = useState(null);

  // Stop polling when this page goes away.
  useEffect(() => () => clearInterval(pollRef.current), []);

  // An import needs an unlocked vault. Say so before a file is chosen rather
  // than after, and notice when it is unlocked from the toolbar meanwhile.
  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      const res = await sendMessage({ type: 'VAULT_STATUS' }).catch(() => null);
      if (cancelled || !res) return;
      setVault(
        res.success
          ? { exists: res.exists, unlocked: res.unlocked }
          : { unlocked: false, error: res.error }
      );
    };
    check();
    const timer = setInterval(() => {
      if (!vault?.unlocked) check();
    }, STATUS_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [vault?.unlocked]);

  const reset = () => {
    setFile(null);
    setText('');
    setHeader(null);
    setKind(null);
    setSecret('');
    setAcknowledged(false);
    setOpening(false);
    setProgress(null);
    setParsed(null);
    setJob(null);
    if (fileRef.current) fileRef.current.value = '';
  };

  /** Show what a parsed file holds, or say why there is nothing to import. */
  const present = (result) => {
    if (!result.items.length) {
      setMessage({ type: 'error', text: result.skipped?.[0]?.reason || 'Nothing to import.' });
      return false;
    }
    setParsed(result);
    return true;
  };

  const onPick = async (event) => {
    const picked = event.target.files?.[0];
    if (!picked) return;
    setMessage(null);
    setDone(null);
    setJob(null);
    setParsed(null);
    setSecret('');
    setAcknowledged(false);

    const content = await picked.text();
    const detected = detectImportKind(content);

    if (detected === 'unknown') {
      setMessage({
        type: 'error',
        text: 'That file is not one this reads: a Bitwarden .json or .csv export, a CSV from 1Password or Chrome, or an OpenCreds database.',
      });
      reset();
      return;
    }

    setFile(picked);
    setText(content);
    setKind(detected);
    setHeader(null);

    if (detected === 'opencreds') {
      try {
        setHeader(inspectOpenCredsFile(content));
      } catch (err) {
        // The header is authenticated, so a failure here means the file is
        // damaged rather than that the passphrase is wrong.
        setMessage({ type: 'error', text: err.message });
        reset();
      }
      return;
    }
    if (detected === 'bitwarden-protected') return;

    // Not encrypted, so there is nothing to ask for: read it now.
    try {
      const result =
        detected === 'csv' ? parseImport(content) : await parseBitwardenExport(content);
      if (!present(result)) reset();
    } catch (err) {
      setMessage({ type: 'error', text: err.message });
      reset();
    }
  };

  /** Open an encrypted file with what was typed, and show what is inside. */
  const onOpen = async () => {
    if (!text) return;
    setOpening(true);
    setProgress(null);
    setMessage(null);
    try {
      const result =
        kind === 'opencreds'
          ? await parseOpenCredsImport(text, { passphrase: secret })
          : await parseBitwardenExport(text, {
              password: secret,
              onProgress: (fraction) => setProgress(fraction),
            });
      present(result);
    } catch (err) {
      // A wrong password, an altered file and a manifest mismatch all land
      // here, and in every one of them nothing has been read out or written.
      setMessage({ type: 'error', text: err.message });
    } finally {
      setOpening(false);
      setProgress(null);
    }
  };

  const finish = (result, origin) => {
    setBusy(false);
    setJob(null);
    setDone({
      ...result,
      account: origin.account,
      notes: origin.account ? accountNotes(origin.parsed) : [],
      skipped: origin.account ? origin.parsed.skipped : [],
      fileName: file?.name || 'the export file',
      // Whether the file on disk is readable by anyone who finds it.
      inTheClear:
        kind === 'csv' || kind === 'bitwarden-json' || (kind === 'opencreds' && !header?.protected),
    });
    // The parsed items are plaintext; they have no reason to stay in memory.
    setParsed(null);
    setText('');
    setSecret('');
  };

  const startPolling = (origin) => {
    clearInterval(pollRef.current);
    const timer = setInterval(async () => {
      const res = await sendMessage({ type: 'VAULT_IMPORT_PROGRESS' });
      // An answer to a question asked before polling stopped is out of date.
      if (!res?.success || pollRef.current !== timer) return;
      if (!res.job) {
        // The browser stopped the worker and the job went with it. What is
        // stored is recognised, so starting again only sends the rest.
        clearInterval(timer);
        pollRef.current = null;
        if (origin.resumes < MAX_RESUMES) {
          runImport({ ...origin, resumes: origin.resumes + 1 });
          return;
        }
        setBusy(false);
        // The bar would otherwise sit beside the error, still claiming the
        // import "continues in the background".
        setJob(null);
        setMessage({
          type: 'error',
          text: 'The import keeps being interrupted. Run it again to carry on: items already stored are recognised and skipped.',
        });
        return;
      }
      setJob(res.job);
      if (!res.job.running) {
        clearInterval(timer);
        pollRef.current = null;
        if (res.job.error) setMessage({ type: 'error', text: res.job.error });
        finish(
          {
            imported: res.job.imported,
            already: res.job.already || 0,
            updated: res.job.updated || 0,
            failed: res.job.failed || 0,
            failures: res.job.failures || [],
          },
          origin
        );
      }
    }, POLL_MS);
    pollRef.current = timer;
  };

  /**
   * @param {{ parsed: Object, account: boolean, resumes: number }} origin what
   *   is being imported, whether it came from an account, and how many times
   *   this has been picked up after the browser stopped it
   */
  const runImport = async (origin) => {
    setBusy(true);
    setMessage(null);

    const res = await sendMessage({
      type: 'VAULT_IMPORT',
      payload: { items: origin.parsed.items },
    });

    if (!res?.success) {
      setBusy(false);
      if (res?.locked)
        setVault((current) => ({ ...(current || { exists: true }), unlocked: false }));
      setMessage({
        type: 'error',
        text: res?.locked
          ? 'The vault is locked. Unlock it above, then press Import again.'
          : res?.error || 'Import failed.',
      });
      return;
    }

    if (res.finished) {
      finish(
        {
          imported: res.imported,
          already: res.already || 0,
          updated: res.updated || 0,
          failed: res.failures?.length || 0,
          failures: res.failures || [],
        },
        origin
      );
      return;
    }

    setJob({
      total: res.total,
      done: 0,
      imported: 0,
      already: 0,
      failed: 0,
      running: true,
      failures: [],
    });
    startPolling(origin);
  };

  const fromAccount = Boolean(parsed) && !file;
  const onImport = () => {
    if (parsed?.items.length) runImport({ parsed, account: fromAccount, resumes: 0 });
  };

  /** A Bitwarden account was read: that was the one click, so carry straight on. */
  const onVault = (result) => {
    setDone(null);
    if (!present(result)) return;
    runImport({ parsed: result, account: true, resumes: 0 });
  };

  const isBitwardenProtected = kind === 'bitwarden-protected';
  // Asked for only while the file is still closed: not once it is open, and
  // not again after the import, when what was read has been let go of.
  const unopened = !parsed && !done;
  const needsSecret =
    unopened && (isBitwardenProtected || (kind === 'opencreds' && header?.protected));
  const needsAck = unopened && kind === 'opencreds' && header && !header.protected;
  const canOpen = Boolean(text) && !opening && (needsSecret ? secret.length > 0 : acknowledged);
  const preview = parsed ? describeImport(parsed) : null;
  const locked = vault && !vault.unlocked;

  return (
    <div className="space-y-4">
      {locked && (
        <div className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-800" role="status">
          {vault.error
            ? `${vault.error} If you are signed out, open MarkSyncr from the toolbar and sign in; this page will notice.`
            : vault.exists === false
              ? 'There is no vault to import into yet. Open MarkSyncr from the toolbar, go to Vault and set one up, then come back to this page.'
              : 'Your MarkSyncr vault is locked. Unlock it to import.'}
          {!vault.error && vault.exists !== false && (
            <UnlockHere onUnlocked={() => setVault({ exists: true, unlocked: true })} />
          )}
        </div>
      )}

      <div>
        <p className="text-sm font-medium text-slate-900">Where are your passwords now?</p>
        <div className="mt-2 flex flex-wrap gap-2" role="tablist" aria-label="Import source">
          {SOURCES.map((option) => (
            <button
              key={option.id}
              type="button"
              role="tab"
              aria-selected={source === option.id}
              onClick={() => setSource(option.id)}
              disabled={busy}
              className={`rounded-lg border px-3 py-1.5 text-sm font-medium ${
                source === option.id
                  ? 'border-primary-600 bg-primary-50 text-primary-700'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      {source === 'bitwarden' && !file && !parsed && !done && (
        <>
          <BitwardenSignIn disabled={Boolean(locked) || busy} onVault={onVault} />
          <p className="text-sm font-medium text-slate-900">Or use an export file</p>
        </>
      )}

      {!fromAccount && !done?.account && <Instructions source={source} />}

      {message && (
        <div
          className={`rounded-lg px-4 py-3 text-sm ${
            message.type === 'error' ? 'bg-red-50 text-red-700' : 'bg-emerald-50 text-emerald-700'
          }`}
          role="status"
        >
          {message.text}
        </div>
      )}

      {!fromAccount && !done?.account && (
        <input
          ref={fileRef}
          type="file"
          aria-label="Export file"
          accept=".csv,text/csv,.opencreds,.json,application/json,application/vnd.logicsrc.opencreds+json"
          onChange={onPick}
          disabled={busy || opening}
          className="block w-full text-sm text-slate-600 file:mr-3 file:rounded-lg file:border file:border-slate-300 file:bg-white file:px-4 file:py-2 file:text-sm file:font-medium file:text-slate-700 hover:file:bg-slate-50"
        />
      )}

      {file && isBitwardenProtected && unopened && (
        <p className="text-sm text-slate-600">
          <span className="font-medium">{file.name}</span> is a password-protected Bitwarden export.
          It is opened here, in this page; neither the file nor its password is sent anywhere.
        </p>
      )}

      {file && header && unopened && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700">
          <p>
            <span className="font-medium">{file.name}</span> — OpenCreds {header.opencreds},{' '}
            {header.protected ? 'encrypted' : 'unprotected'}, namespace {header.namespace}.
          </p>
          <p className="mt-1">
            {header.itemCount} {header.itemCount === 1 ? 'item' : 'items'} in {header.folderCount}{' '}
            {header.folderCount === 1 ? 'folder' : 'folders'}
            {header.types
              ? ` (${Object.entries(header.types)
                  .map(([type, n]) => `${n} ${type}`)
                  .join(', ')})`
              : ''}
            .
          </p>
          <p className="mt-1 text-xs text-slate-500">
            The header is authenticated, so these counts cannot be misstated by an altered file.
          </p>
        </div>
      )}

      {needsSecret && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (canOpen) onOpen();
          }}
          className="space-y-3"
        >
          <label className="block">
            <span className="text-sm font-medium text-slate-900">
              {isBitwardenProtected ? 'File password' : 'Export passphrase'}
            </span>
            <input
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              disabled={opening}
              autoComplete="off"
              placeholder={
                isBitwardenProtected
                  ? 'The password you set when exporting'
                  : 'The passphrase the database was exported under'
              }
              className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
            />
            <span className="mt-1 block text-xs text-slate-500">
              {isBitwardenProtected
                ? 'Not your Bitwarden master password, and not your MarkSyncr vault password: the file password chosen in Bitwarden at export time.'
                : 'Not your master password — the passphrase given when the file was exported.'}
            </span>
          </label>
          <button
            type="submit"
            disabled={!canOpen}
            className="rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {opening
              ? progress !== null
                ? `Unlocking… ${Math.round(progress * 100)}%`
                : 'Unlocking…'
              : 'Open file'}
          </button>
        </form>
      )}

      {needsAck && (
        <div className="space-y-3">
          <label className="flex items-start gap-2 rounded-lg bg-amber-50 p-3 text-sm text-amber-800">
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(e) => setAcknowledged(e.target.checked)}
              className="mt-0.5"
            />
            <span>
              This file is unprotected — every secret in it is in the clear on disk. Open it anyway.
            </span>
          </label>
          <button
            type="button"
            onClick={onOpen}
            disabled={!canOpen}
            className="rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {opening ? 'Opening…' : 'Open file'}
          </button>
        </div>
      )}

      {preview && !done && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700">
          <p>
            <span className="font-medium">{file?.name || 'Your Bitwarden vault'}</span> holds{' '}
            <span className="font-medium">{preview.counts.join(', ')}</span>
            {kind === 'csv' && parsed?.source && IMPORT_SOURCES[parsed.source]
              ? `, in ${IMPORT_SOURCES[parsed.source].label}'s CSV layout`
              : ''}
            .
          </p>
          {preview.notes.length > 0 && (
            <ul className="mt-2 list-disc space-y-1 pl-5 text-slate-600">
              {preview.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          )}
          {kind === 'csv' && (
            <p className="mt-2 text-slate-600">
              A CSV has no column for folders or password history, so those are not in it.
            </p>
          )}
          {preview.skipped.length > 0 && (
            <details className="mt-2">
              <summary className="cursor-pointer font-medium text-amber-800">
                {preview.skipped.length} {preview.skipped.length === 1 ? 'row' : 'rows'} could not
                be read and will be left out
              </summary>
              <ul className="mt-1 space-y-0.5 text-slate-600">
                {preview.skipped.slice(0, 50).map((row, i) => (
                  <li key={i}>
                    Row {row.row}: {row.reason}
                  </li>
                ))}
              </ul>
            </details>
          )}
          <p className="mt-2 text-xs text-slate-500">
            {busy ? '' : 'Nothing has been written yet. '}Importing the same thing twice does not
            duplicate anything.
          </p>
        </div>
      )}

      {job?.running && (
        <div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200">
            <div
              className="h-full bg-primary-600 transition-all"
              style={{ width: `${job.total ? Math.round((job.done / job.total) * 100) : 0}%` }}
            />
          </div>
          <p className="mt-2 text-sm text-slate-600">
            {job.done} of {job.total} — {job.imported} imported
            {job.updated ? `, ${job.updated} updated` : ''}
            {job.already ? `, ${job.already} already present` : ''}
            {job.failed ? `, ${job.failed} failed` : ''}. You can leave this page open; the import
            continues in the background.
          </p>
        </div>
      )}

      {done && (
        <div
          className={`rounded-lg px-4 py-3 text-sm ${
            done.failed ? 'bg-amber-50 text-amber-800' : 'bg-emerald-50 text-emerald-700'
          }`}
          role="status"
        >
          <p className="font-medium">
            Imported {done.imported}
            {done.updated ? `, added missing notes, passkeys or other details to ${done.updated} you already had` : ''}
            {done.already ? `, ${done.already} already in the vault` : ''}
            {done.failed ? `, ${done.failed} failed` : ''}.
          </p>
          <p className="mt-1">
            {done.account
              ? 'Your Bitwarden account was not changed. You can turn off the Bitwarden extension once you have checked that everything is here.'
              : done.inTheClear
              ? `Now delete ${done.fileName} from your computer, and empty the trash: it holds every password in the clear.`
              : `${done.fileName} is still encrypted with its password. Delete it once you are sure everything came across.`}
          </p>
          {done.notes.length > 0 && (
            <ul className="mt-2 list-disc space-y-1 pl-5">
              {done.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          )}
          {done.skipped.length > 0 && (
            <details className="mt-2">
              <summary className="cursor-pointer font-medium">
                {done.skipped.length} left out
              </summary>
              <ul className="mt-1 space-y-0.5">
                {done.skipped.slice(0, 50).map((row, i) => (
                  <li key={i}>{row.reason}</li>
                ))}
              </ul>
            </details>
          )}
          {done.failures.length > 0 && (
            <details className="mt-2">
              <summary className="cursor-pointer font-medium">
                {done.failed} item{done.failed === 1 ? '' : 's'} could not be stored
              </summary>
              <ul className="mt-1 space-y-0.5">
                {done.failures.map((f, i) => (
                  <li key={i}>
                    <span className="font-medium">{f.name || 'Untitled'}</span> — {f.reason}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}

      <div className="flex gap-3">
        {preview && !done && (
          <button
            type="button"
            onClick={onImport}
            disabled={busy || locked}
            className="rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy
              ? 'Importing…'
              : `Import ${preview.total} ${preview.total === 1 ? 'item' : 'items'} into vault`}
          </button>
        )}
        {(file || done) && !busy && !opening && (
          <button
            type="button"
            onClick={() => {
              reset();
              setDone(null);
              setMessage(null);
            }}
            className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
          >
            {done?.account ? 'Import again' : done ? 'Import another file' : 'Choose another file'}
          </button>
        )}
      </div>
    </div>
  );
}
