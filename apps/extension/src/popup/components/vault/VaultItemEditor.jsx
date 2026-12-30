import React, { useState } from 'react';
import { Generator } from './Generator.jsx';

/**
 * Create and edit vault items.
 *
 * One editor for every type — logins, cards, identities, notes, keys and
 * accounts differ only in which field group they render, because they are one
 * record shape underneath. The types are the OpenCreds six; see
 * https://logicsrc.com/opencreds.
 */

const TYPE_LABELS = {
  login: 'Login',
  card: 'Card',
  identity: 'Identity',
  note: 'Note',
  key: 'Key',
  account: 'Account',
};

/** Key kinds, in the order people reach for them. */
const KEY_TYPES = ['ssh', 'api', 'pgp', 'certificate', 'symmetric', 'env'];

/**
 * Where a saved website may be filled. `domain` is the default: the host and
 * its subdomains. The others narrow it, and are what an import from Bitwarden
 * brings along (see src/autofill/match.js, which enforces them).
 */
export const URI_MATCH_OPTIONS = [
  { value: 'domain', label: 'This site' },
  { value: 'host', label: 'This host only' },
  { value: 'startsWith', label: 'Starts with' },
  { value: 'exact', label: 'Exact address' },
  { value: 'regex', label: 'Regular expression' },
  { value: 'never', label: 'Never fill' },
];

/**
 * A login's websites as editable rows. A login can hold several, each with its
 * own rule; a stored entry may be a bare string, which means the default rule.
 * There is always at least one row to type into.
 */
export function uriRows(uris) {
  const rows = (Array.isArray(uris) ? uris : [])
    .map((entry) =>
      typeof entry === 'string'
        ? { uri: entry, match: 'domain' }
        : { ...entry, uri: String(entry?.uri ?? ''), match: entry?.match || 'domain' }
    )
    .filter((row) => row.uri !== '');
  return rows.length ? rows : [{ uri: '', match: 'domain' }];
}

/** The rows worth saving: trimmed, with the empty ones dropped. */
export function cleanUriRows(rows) {
  return rows
    .map((row) => ({ ...row, uri: String(row.uri || '').trim(), match: row.match || 'domain' }))
    .filter((row) => row.uri !== '');
}

/** Custom fields as editable rows, in the OpenCreds shape. */
export function fieldRows(fields) {
  return (Array.isArray(fields) ? fields : [])
    .filter((field) => field && typeof field === 'object')
    .map((field) => ({
      ...field,
      name: String(field.name ?? ''),
      value: String(field.value ?? ''),
      type: field.type || (field.hidden ? 'hidden' : 'text'),
    }));
}

/** The custom fields worth saving. A row with neither a name nor a value is dropped. */
export function cleanFieldRows(rows) {
  return rows
    .map((row) => {
      const { hidden: _hidden, ...rest } = row;
      const field = { ...rest, name: row.name.trim(), value: row.value };
      // `hidden` mirrors the type, as the specification writes it.
      return row.type === 'hidden' ? { ...field, hidden: true } : field;
    })
    .filter((field) => field.name !== '' || field.value !== '');
}

/**
 * Placeholder shown in place of a hidden password. Built rather than written as
 * a literal so credential scanners do not read a run of bullet characters
 * sitting next to `password` as a hardcoded secret.
 */
const MASK = '\u2022'.repeat(12);

function Field({ label, value, onChange, type = 'text', mono = false, autoFocus = false }) {
  return (
    <label className="block">
      <span className="text-[11px] font-medium text-slate-600">{label}</span>
      <input
        type={type}
        value={value || ''}
        onChange={(e) => onChange(e.target.value)}
        autoFocus={autoFocus}
        autoComplete="off"
        spellCheck={false}
        className={`mt-0.5 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500 ${
          mono ? 'font-mono text-xs' : ''
        }`}
      />
    </label>
  );
}

/** A multi-line field, for key bodies and anything else that wraps. */
function TextArea({ label, value, onChange, rows = 3 }) {
  return (
    <label className="block">
      <span className="text-[11px] font-medium text-slate-600">{label}</span>
      <textarea
        value={value || ''}
        onChange={(e) => onChange(e.target.value)}
        rows={rows}
        spellCheck={false}
        className="mt-0.5 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
      />
    </label>
  );
}

/**
 * A secret that is masked until asked for.
 *
 * Distinct from PasswordField because these have no generator: nobody generates
 * an access token here, they paste the one the provider issued.
 */
function SecretField({ label, value, onChange, multiline = false }) {
  const [revealed, setRevealed] = useState(false);

  return (
    <div>
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-medium text-slate-600">{label}</span>
        <button
          type="button"
          onClick={() => setRevealed((v) => !v)}
          className="text-[10px] text-primary-600 hover:underline"
        >
          {revealed ? 'Hide' : 'Show'}
        </button>
      </div>
      {multiline ? (
        <textarea
          value={revealed ? value || '' : value ? MASK : ''}
          onChange={(e) => onChange(e.target.value)}
          readOnly={!revealed && Boolean(value)}
          rows={3}
          spellCheck={false}
          className="mt-0.5 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
        />
      ) : (
        <input
          type={revealed ? 'text' : 'password'}
          value={value || ''}
          onChange={(e) => onChange(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          className="mt-0.5 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
        />
      )}
    </div>
  );
}

/**
 * How often a password appears in known breaches (haveibeenpwned.com).
 *
 * The password is not sent, nor its hash: only the first five of the hash's
 * forty characters, which some eight hundred other passwords share. The
 * matching is done here, against everything the service lists under those five.
 */
export async function timesExposed(password) {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(password));
  const hash = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
  const res = await fetch(`https://api.pwnedpasswords.com/range/${hash.slice(0, 5)}`, {
    headers: { 'Add-Padding': 'true' },
  });
  if (!res.ok) throw new Error(String(res.status));
  const line = (await res.text()).split(/\r?\n/).find((entry) => entry.startsWith(hash.slice(5)));
  return line ? Number(line.split(':')[1]) || 0 : 0;
}

/** The password field, with reveal, a generator and a breach check. */
function PasswordField({ value, onChange }) {
  const [revealed, setRevealed] = useState(false);
  const [showGenerator, setShowGenerator] = useState(false);
  const [exposed, setExposed] = useState('');

  const check = async () => {
    setExposed('Checking…');
    try {
      const times = await timesExposed(value);
      setExposed(
        times
          ? `Found ${times.toLocaleString()} times in known breaches. Change this password.`
          : 'Not found in any known breach.'
      );
    } catch {
      setExposed('Could not check just now.');
    }
  };

  return (
    <div>
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-medium text-slate-600">Password</span>
        <button
          type="button"
          onClick={() => setShowGenerator((v) => !v)}
          className="text-[11px] font-medium text-primary-600 hover:underline"
        >
          {showGenerator ? 'Hide generator' : 'Generate'}
        </button>
      </div>

      <div className="mt-0.5 flex gap-1.5">
        <input
          type={revealed ? 'text' : 'password'}
          value={value || ''}
          onChange={(e) => {
            setExposed('');
            onChange(e.target.value);
          }}
          autoComplete="new-password"
          spellCheck={false}
          className="min-w-0 flex-1 rounded-lg border border-slate-300 px-2.5 py-1.5 font-mono text-xs focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
        />
        <button
          type="button"
          onClick={() => setRevealed((v) => !v)}
          aria-label={revealed ? 'Hide password' : 'Show password'}
          className="rounded-lg border border-slate-300 px-2 text-slate-500 hover:bg-slate-50"
        >
          <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            {revealed ? (
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21"
              />
            ) : (
              <>
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
                />
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"
                />
              </>
            )}
          </svg>
        </button>
      </div>

      {value && (
        <p className="mt-1 text-[10px] text-slate-500" role="status">
          {exposed || (
            <button type="button" onClick={check} className="text-primary-600 hover:underline">
              Check whether this password has leaked
            </button>
          )}
        </p>
      )}

      {showGenerator && (
        <div className="mt-2">
          <Generator
            passwordsOnly
            onUse={(next) => {
              onChange(next);
              setExposed('');
              setRevealed(true);
              setShowGenerator(false);
            }}
          />
        </div>
      )}
    </div>
  );
}

/** Previous passwords, newest first. */
function PasswordHistory({ history }) {
  const [open, setOpen] = useState(false);
  const [revealed, setRevealed] = useState(null);

  if (!history?.length) return null;

  return (
    <div className="rounded-lg border border-slate-200">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between px-2.5 py-2 text-left"
      >
        <span className="text-[11px] font-medium text-slate-600">
          Password history ({history.length})
        </span>
        <span className="text-[11px] text-slate-400">{open ? 'Hide' : 'Show'}</span>
      </button>

      {open && (
        <ul className="space-y-1 border-t border-slate-200 p-2">
          {history.map((entry, i) => (
            <li key={`${entry.changedAt}-${i}`} className="flex items-center justify-between gap-2">
              <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-slate-700">
                {revealed === i ? entry.password : MASK}
              </code>
              <span className="shrink-0 text-[10px] text-slate-400">
                {/* An imported entry may carry no date at all. */}
                {Number.isNaN(Date.parse(entry.changedAt))
                  ? ''
                  : new Date(entry.changedAt).toLocaleDateString()}
              </span>
              <button
                type="button"
                onClick={() => setRevealed(revealed === i ? null : i)}
                className="shrink-0 text-[10px] text-primary-600 hover:underline"
              >
                {revealed === i ? 'Hide' : 'Show'}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * @param {Object} props
 * @param {Object|null} props.item the item being edited, or null to create
 * @param {string} props.type item type when creating
 * @param {(type: string, fields: Object, existing: Object|null) => Promise<Object>} props.onSave
 * @param {() => void} props.onCancel
 * @param {Object} [props.start] what a new item begins with
 * @param {string[]} [props.folders] folders already in use, to choose from
 * @param {(item: Object) => void} [props.onClone]
 */
export function VaultItemEditor({
  item,
  type: initialType,
  start,
  folders = [],
  onSave,
  onClone,
  onCancel,
}) {
  const type = item?.type || initialType || 'login';
  const from = item || start;
  const [name, setName] = useState(from?.name || '');
  const [notes, setNotes] = useState(from?.notes || '');
  const [folder, setFolder] = useState(from?.folder || '');
  const [favorite, setFavorite] = useState(Boolean(from?.favorite));
  const [reprompt, setReprompt] = useState(from?.reprompt === 1);
  const [group, setGroup] = useState(() => {
    const own = { ...(from?.[type] || {}) };
    // A copy of a login is not a second registration of its passkey.
    if (!item) delete own.fido2Credentials;
    return own;
  });
  const [uris, setUris] = useState(() => uriRows(from?.login?.uris));
  const [customFields, setCustomFields] = useState(() => fieldRows(from?.fields));
  const [revealedFields, setRevealedFields] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const setField = (key) => (value) => setGroup((g) => ({ ...g, [key]: value }));
  const setUri = (index, change) =>
    setUris((rows) => rows.map((row, i) => (i === index ? { ...row, ...change } : row)));
  const setCustomField = (index, change) =>
    setCustomFields((rows) => rows.map((row, i) => (i === index ? { ...row, ...change } : row)));

  const submit = async (event) => {
    event.preventDefault();
    setError('');
    setBusy(true);

    const fields = { name, notes, favorite, [type]: { ...group } };
    if (folder.trim() || item?.folder) fields.folder = folder.trim();
    if (reprompt || item?.reprompt) fields.reprompt = reprompt ? 1 : 0;
    if (type === 'login') {
      // Every website and its rule, not just the first: saving used to write
      // back one address with the default rule, which dropped the rest and
      // widened a login that had been pinned to an exact address.
      fields.login.uris = cleanUriRows(uris);
    }
    // Only touched when there is something to say, so an item that never had
    // custom fields does not gain an empty list.
    const cleanedFields = cleanFieldRows(customFields);
    if (cleanedFields.length > 0 || Array.isArray(item?.fields)) fields.fields = cleanedFields;

    const res = await onSave(type, fields, item);
    setBusy(false);
    if (!res?.success) setError(res?.error || 'Could not save');
  };

  return (
    <form onSubmit={submit} className="space-y-2.5">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-slate-900">
          {item ? 'Edit' : 'New'} {TYPE_LABELS[type].toLowerCase()}
        </h3>
        <div className="flex items-center gap-3 text-xs text-slate-500">
          <button
            type="button"
            aria-pressed={favorite}
            onClick={() => setFavorite((v) => !v)}
            title={favorite ? 'Remove from favourites' : 'Add to favourites'}
            className={favorite ? 'text-amber-500' : 'hover:text-slate-700'}
          >
            {favorite ? '★' : '☆'} Favourite
          </button>
          {item && onClone && (
            <button type="button" onClick={() => onClone(item)} className="hover:text-slate-700">
              Clone
            </button>
          )}
          <button type="button" onClick={onCancel} className="hover:text-slate-700">
            Cancel
          </button>
        </div>
      </div>

      <Field label="Name" value={name} onChange={setName} autoFocus />

      {type === 'login' && (
        <>
          <Field label="Username" value={group.username} onChange={setField('username')} />
          <PasswordField value={group.password} onChange={setField('password')} />
          <div className="space-y-1.5">
            <span className="text-[11px] font-medium text-slate-600">
              {uris.length > 1 ? 'Websites' : 'Website'}
            </span>
            {uris.map((row, index) => (
              <div key={index} className="flex gap-1.5">
                <input
                  type="text"
                  value={row.uri}
                  onChange={(e) => setUri(index, { uri: e.target.value })}
                  aria-label={`Website ${index + 1}`}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="https://example.com"
                  className="min-w-0 flex-1 rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
                />
                <select
                  value={row.match}
                  onChange={(e) => setUri(index, { match: e.target.value })}
                  aria-label={`Where website ${index + 1} is filled`}
                  title="Where this login is offered"
                  className="w-[104px] shrink-0 rounded-lg border border-slate-300 px-1.5 py-1.5 text-[11px] focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
                >
                  {URI_MATCH_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
                {uris.length > 1 && (
                  <button
                    type="button"
                    onClick={() => setUris((rows) => rows.filter((_, i) => i !== index))}
                    aria-label={`Remove website ${index + 1}`}
                    className="shrink-0 rounded-lg border border-slate-300 px-2 text-slate-500 hover:bg-slate-50"
                  >
                    ×
                  </button>
                )}
              </div>
            ))}
            <button
              type="button"
              onClick={() => setUris((rows) => [...rows, { uri: '', match: 'domain' }])}
              className="text-[11px] font-medium text-primary-600 hover:underline"
            >
              + Add website
            </button>
          </div>
          <Field
            label="Authenticator key (optional)"
            value={group.totp}
            onChange={setField('totp')}
            mono
          />
          {(group.fido2Credentials || []).map((passkey) => (
            <div
              key={passkey.credentialId}
              className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 px-2.5 py-2 text-[11px]"
            >
              <span className="min-w-0 truncate text-slate-700">
                <span className="font-medium">Passkey</span> for {passkey.rpId}
                {passkey.userName ? ` · ${passkey.userName}` : ''}
              </span>
              <button
                type="button"
                onClick={() =>
                  setField('fido2Credentials')(
                    group.fido2Credentials.filter((other) => other !== passkey)
                  )
                }
                aria-label={`Remove the passkey for ${passkey.rpId}`}
                className="shrink-0 text-red-600 hover:underline"
              >
                Remove
              </button>
            </div>
          ))}
          <PasswordHistory history={item?.history} />
        </>
      )}

      {type === 'card' && (
        <>
          <Field
            label="Cardholder name"
            value={group.cardholderName}
            onChange={setField('cardholderName')}
          />
          <Field label="Number" value={group.number} onChange={setField('number')} mono />
          <div className="grid grid-cols-3 gap-2">
            <Field label="Month" value={group.expMonth} onChange={setField('expMonth')} />
            <Field label="Year" value={group.expYear} onChange={setField('expYear')} />
            <Field label="CVC" value={group.code} onChange={setField('code')} mono />
          </div>
          <Field label="Brand" value={group.brand} onChange={setField('brand')} />
        </>
      )}

      {type === 'identity' && (
        <>
          <div className="grid grid-cols-3 gap-2">
            <Field label="Title" value={group.title} onChange={setField('title')} />
            <Field label="First name" value={group.firstName} onChange={setField('firstName')} />
            <Field label="Middle name" value={group.middleName} onChange={setField('middleName')} />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Last name" value={group.lastName} onChange={setField('lastName')} />
            <Field label="Username" value={group.username} onChange={setField('username')} />
          </div>
          <Field label="Email" value={group.email} onChange={setField('email')} type="email" />
          <Field label="Phone" value={group.phone} onChange={setField('phone')} />
          <Field label="Company" value={group.company} onChange={setField('company')} />
          <Field label="Address" value={group.address1} onChange={setField('address1')} />
          <Field label="Address 2" value={group.address2} onChange={setField('address2')} />
          <div className="grid grid-cols-2 gap-2">
            <Field label="City" value={group.city} onChange={setField('city')} />
            <Field label="Postal code" value={group.postalCode} onChange={setField('postalCode')} />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <Field label="State" value={group.state} onChange={setField('state')} />
            <Field label="Country" value={group.country} onChange={setField('country')} />
          </div>
          <SecretField label="Social security number" value={group.ssn} onChange={setField('ssn')} />
          <SecretField
            label="Passport number"
            value={group.passportNumber}
            onChange={setField('passportNumber')}
          />
          <SecretField
            label="Licence number"
            value={group.licenseNumber}
            onChange={setField('licenseNumber')}
          />
        </>
      )}

      {type === 'key' && (
        <>
          <label className="block">
            <span className="text-[11px] font-medium text-slate-600">Kind</span>
            <select
              value={group.keyType || ''}
              onChange={(e) => setField('keyType')(e.target.value)}
              className="mt-0.5 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
            >
              <option value="">Choose…</option>
              {KEY_TYPES.map((kind) => (
                <option key={kind} value={kind}>
                  {kind}
                </option>
              ))}
            </select>
          </label>

          {/* An api, env or symmetric key is one opaque string; the rest are a
              keypair. Rendering both would ask for a public key for an API
              token, which is a question with no answer. */}
          {['api', 'env', 'symmetric'].includes(group.keyType) ? (
            <SecretField label="Secret" value={group.value} onChange={setField('value')} />
          ) : (
            <>
              <TextArea
                label="Public key"
                value={group.publicKey}
                onChange={setField('publicKey')}
              />
              <SecretField
                label="Private key"
                value={group.privateKey}
                onChange={setField('privateKey')}
                multiline
              />
              <SecretField
                label="Key passphrase"
                value={group.passphrase}
                onChange={setField('passphrase')}
              />
            </>
          )}

          <Field label="Algorithm" value={group.algorithm} onChange={setField('algorithm')} />
          {/* Path and mode make a restore total: a private key written back
              with the wrong mode is a key ssh refuses to use, and one at the
              wrong path is a key nothing finds. */}
          <div className="grid grid-cols-3 gap-2">
            <div className="col-span-2">
              <Field label="Path" value={group.path} onChange={setField('path')} mono />
            </div>
            <Field label="Mode" value={group.mode} onChange={setField('mode')} mono />
          </div>
          <Field
            label="Fingerprint"
            value={group.fingerprint}
            onChange={setField('fingerprint')}
            mono
          />
        </>
      )}

      {type === 'account' && (
        <>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Provider" value={group.provider} onChange={setField('provider')} />
            <Field label="Handle" value={group.handle} onChange={setField('handle')} />
          </div>
          <Field label="Account id" value={group.accountId} onChange={setField('accountId')} mono />
          <Field label="Email" value={group.email} onChange={setField('email')} type="email" />
          <SecretField
            label="Access token"
            value={group.accessToken}
            onChange={setField('accessToken')}
          />
          <SecretField
            label="Refresh token"
            value={group.refreshToken}
            onChange={setField('refreshToken')}
          />
          <div className="grid grid-cols-2 gap-2">
            {/* A test key and a live key look identical and are not. */}
            <Field
              label="Environment"
              value={group.environment}
              onChange={setField('environment')}
            />
            <Field label="Expires" value={group.expiresAt} onChange={setField('expiresAt')} />
          </div>
          <Field
            label="Scopes (comma separated)"
            value={Array.isArray(group.scopes) ? group.scopes.join(', ') : group.scopes}
            onChange={(value) =>
              setField('scopes')(
                String(value)
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean)
              )
            }
          />
        </>
      )}

      <label className="block">
        <span className="text-[11px] font-medium text-slate-600">Notes</span>
        <textarea
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          rows={2}
          className="mt-0.5 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
        />
      </label>

      <div className="space-y-1.5">
        {customFields.length > 0 && (
          <span className="text-[11px] font-medium text-slate-600">Custom fields</span>
        )}
        {customFields.map((row, index) => {
          const hidden = row.type === 'hidden';
          const revealed = revealedFields.has(index);
          return (
            <div key={index} className="flex gap-1.5">
              <input
                type="text"
                value={row.name}
                onChange={(e) => setCustomField(index, { name: e.target.value })}
                aria-label={`Custom field ${index + 1} name`}
                placeholder="Name"
                autoComplete="off"
                spellCheck={false}
                className="w-[92px] shrink-0 rounded-lg border border-slate-300 px-2 py-1.5 text-xs focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
              />
              <input
                type={hidden && !revealed ? 'password' : 'text'}
                value={row.value}
                onChange={(e) => setCustomField(index, { value: e.target.value })}
                aria-label={`Custom field ${index + 1} value`}
                placeholder="Value"
                autoComplete="off"
                spellCheck={false}
                className="min-w-0 flex-1 rounded-lg border border-slate-300 px-2 py-1.5 font-mono text-xs focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
              />
              <button
                type="button"
                onClick={() => {
                  if (!hidden) {
                    setCustomField(index, { type: 'hidden' });
                    return;
                  }
                  setRevealedFields((set) => {
                    const next = new Set(set);
                    if (next.has(index)) next.delete(index);
                    else next.add(index);
                    return next;
                  });
                }}
                title={hidden ? 'Show or hide this value' : 'Keep this value hidden'}
                className="shrink-0 rounded-lg border border-slate-300 px-2 text-[10px] text-slate-600 hover:bg-slate-50"
              >
                {hidden ? (revealed ? 'Hide' : 'Show') : 'Mask'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setCustomFields((rows) => rows.filter((_, i) => i !== index));
                  setRevealedFields(new Set());
                }}
                aria-label={`Remove custom field ${index + 1}`}
                className="shrink-0 rounded-lg border border-slate-300 px-2 text-slate-500 hover:bg-slate-50"
              >
                ×
              </button>
            </div>
          );
        })}
        <button
          type="button"
          onClick={() =>
            setCustomFields((rows) => [...rows, { name: '', value: '', type: 'text' }])
          }
          className="text-[11px] font-medium text-primary-600 hover:underline"
        >
          + Add custom field
        </button>
      </div>

      <label className="block">
        <span className="text-[11px] font-medium text-slate-600">Folder</span>
        <input
          type="text"
          list="vault-folders"
          value={folder}
          onChange={(e) => setFolder(e.target.value)}
          placeholder="No folder"
          autoComplete="off"
          className="mt-0.5 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
        />
        <datalist id="vault-folders">
          {folders.map((entry) => (
            <option key={entry} value={entry} />
          ))}
        </datalist>
      </label>

      <label className="flex items-center gap-2 text-[11px] text-slate-600">
        <input type="checkbox" checked={reprompt} onChange={(e) => setReprompt(e.target.checked)} />
        Ask for the vault password before showing or filling this
      </label>

      {error && (
        <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700" role="alert">
          {error}
        </p>
      )}

      <button
        type="submit"
        disabled={busy}
        className="w-full rounded-lg bg-primary-600 py-2 text-sm font-medium text-white hover:bg-primary-700 disabled:opacity-50"
      >
        {busy ? 'Saving…' : 'Save'}
      </button>
    </form>
  );
}
