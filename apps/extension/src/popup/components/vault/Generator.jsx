import React, { useCallback, useEffect, useState } from 'react';
import {
  generatePassword,
  generatePassphrase,
  passwordEntropyBits,
  passphraseEntropyBits,
} from '@marksyncr/vault';

/**
 * Passwords, passphrases and usernames made here, on this device.
 *
 * Used on its own from the vault, and inside a login's password field.
 */

const PREFS_KEY = 'marksyncr-generator';
const DEFAULTS = {
  kind: 'password',
  length: 20,
  uppercase: true,
  lowercase: true,
  digits: true,
  symbols: true,
  avoidAmbiguous: false,
  words: 5,
  separator: '-',
  capitalize: true,
  includeNumber: true,
  email: '',
};

/** The choices made last time. None of them is a secret. */
function savedOptions() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') };
  } catch {
    return DEFAULTS;
  }
}

/** Make one value for a set of options. */
export function generate(options) {
  if (options.kind === 'passphrase') return generatePassphrase(options);
  if (options.kind === 'username') {
    const word = generatePassphrase({ words: 3, separator: '', capitalize: false });
    const [name, domain] = String(options.email || '').split('@');
    // The same inbox, under an address no other site was given.
    if (name && domain) {
      const tag = generatePassword({ length: 8, uppercase: false, symbols: false });
      return `${name}+${tag}@${domain}`;
    }
    return word + generatePassword({ length: 4, lowercase: false, uppercase: false, symbols: false });
  }
  return generatePassword(options);
}

const KINDS = [
  ['password', 'Password'],
  ['passphrase', 'Passphrase'],
  ['username', 'Username'],
];

const Check = ({ label, checked, onChange }) => (
  <label className="flex items-center gap-1.5">
    <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
    {label}
  </label>
);

/**
 * @param {Object} props
 * @param {(value: string) => void} [props.onUse] put the value somewhere
 * @param {(value: string) => void} [props.onCopy]
 * @param {boolean} [props.passwordsOnly] leave out usernames
 */
export function Generator({ onUse, onCopy, passwordsOnly = false }) {
  const [options, setOptions] = useState(() => {
    const saved = savedOptions();
    return passwordsOnly && saved.kind === 'username' ? { ...saved, kind: 'password' } : saved;
  });
  const [value, setValue] = useState('');

  const again = useCallback(() => {
    try {
      setValue(generate(options));
    } catch {
      // Every kind of character switched off.
      setValue('');
    }
  }, [options]);

  useEffect(() => {
    again();
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(options));
    } catch {
      /* remembered next time */
    }
  }, [again, options]);

  const set = (key) => (next) => setOptions((current) => ({ ...current, [key]: next }));
  const { kind } = options;

  return (
    <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-[11px] text-slate-600">
      <div className="flex gap-3" role="radiogroup" aria-label="What to generate">
        {KINDS.filter(([id]) => !passwordsOnly || id !== 'username').map(([id, label]) => (
          <label key={id} className="flex items-center gap-1.5">
            <input type="radio" checked={kind === id} onChange={() => set('kind')(id)} />
            {label}
          </label>
        ))}
      </div>

      <output className="block break-all rounded border border-slate-200 bg-white px-2 py-1.5 font-mono text-xs text-slate-900">
        {value || 'Choose at least one kind of character'}
      </output>

      {kind === 'password' && (
        <>
          <label className="block">
            Length: <span className="font-semibold tabular-nums">{options.length}</span>
            <input
              type="range"
              min="8"
              max="128"
              value={options.length}
              onChange={(e) => set('length')(Number(e.target.value))}
              className="mt-1 w-full"
            />
          </label>
          <div className="grid grid-cols-2 gap-1">
            <Check label="A-Z" checked={options.uppercase} onChange={set('uppercase')} />
            <Check label="a-z" checked={options.lowercase} onChange={set('lowercase')} />
            <Check label="0-9" checked={options.digits} onChange={set('digits')} />
            <Check label="!@#$%" checked={options.symbols} onChange={set('symbols')} />
          </div>
          <Check
            label="Avoid look-alikes (0 O, 1 l I)"
            checked={options.avoidAmbiguous}
            onChange={set('avoidAmbiguous')}
          />
          {value && <p>About {passwordEntropyBits(options)} bits of entropy</p>}
        </>
      )}

      {kind === 'passphrase' && (
        <>
          <label className="block">
            Words: <span className="font-semibold tabular-nums">{options.words}</span>
            <input
              type="range"
              min="3"
              max="12"
              value={options.words}
              onChange={(e) => set('words')(Number(e.target.value))}
              className="mt-1 w-full"
            />
          </label>
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-1.5">
              Between
              <input
                type="text"
                maxLength={1}
                value={options.separator}
                onChange={(e) => set('separator')(e.target.value)}
                className="w-8 rounded border border-slate-300 px-1.5 py-0.5 text-center font-mono"
              />
            </label>
            <Check label="Capitals" checked={options.capitalize} onChange={set('capitalize')} />
            <Check label="Number" checked={options.includeNumber} onChange={set('includeNumber')} />
          </div>
          <p>About {passphraseEntropyBits(options)} bits of entropy</p>
        </>
      )}

      {kind === 'username' && (
        <label className="block">
          Your email, for a private address (optional)
          <input
            type="email"
            value={options.email}
            onChange={(e) => set('email')(e.target.value)}
            placeholder="you@example.com"
            className="mt-0.5 w-full rounded border border-slate-300 px-2 py-1 text-xs"
          />
        </label>
      )}

      <div className="flex gap-1.5">
        <button
          type="button"
          onClick={again}
          className="flex-1 rounded-lg border border-slate-300 bg-white py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
        >
          Again
        </button>
        <button
          type="button"
          disabled={!value}
          onClick={() => (onUse ? onUse(value) : onCopy(value))}
          className="flex-1 rounded-lg bg-primary-600 py-1.5 text-xs font-medium text-white hover:bg-primary-700 disabled:opacity-50"
        >
          {onUse ? 'Use' : 'Copy'}
        </button>
      </div>
    </div>
  );
}
