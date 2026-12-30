'use client';

import { useState, useTransition } from 'react';
import Link from 'next/link';
import { changePassword } from '../../actions/auth';

const FIELDS = [
  { name: 'current_password', label: 'Current password', autoComplete: 'current-password' },
  {
    name: 'new_password',
    label: 'New password',
    autoComplete: 'new-password',
    minLength: 8,
    placeholder: 'At least 8 characters',
  },
  {
    name: 'confirm_password',
    label: 'Confirm new password',
    autoComplete: 'new-password',
    minLength: 8,
  },
];

// Change the sign-in password. The vault has its own password, set in the extension.
export default function ChangePassword({ email }) {
  const [result, setResult] = useState(null);
  const [pending, start] = useTransition();

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        const form = e.currentTarget;
        const data = new FormData(form);
        setResult(null);
        start(async () => {
          try {
            const r = await changePassword(data);
            setResult(r);
            if (r?.success) form.reset();
          } catch {
            setResult({ error: 'Could not change your password. Please try again.' });
          }
        });
      }}
    >
      {/* Tells password managers which login to update. */}
      <input type="text" name="username" autoComplete="username" value={email} readOnly hidden />
      {FIELDS.map(({ name, label, ...input }) => (
        <div key={name}>
          <label htmlFor={name} className="block text-sm font-medium text-slate-700">
            {label}
          </label>
          <input
            id={name}
            name={name}
            type="password"
            required
            className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-primary-500 focus:outline-none focus:ring-2 focus:ring-primary-500"
            {...input}
          />
        </div>
      ))}
      <label className="flex items-center gap-2 text-sm text-slate-700">
        <input type="checkbox" name="sign_out_extensions" />
        Also sign out the browser extension on all my devices
      </label>
      <p className="text-xs text-slate-500">
        Other browsers signed in to the website are signed out. Your vault password is separate and
        does not change.
      </p>
      <div role="status" className="text-sm">
        {result?.error && <p className="text-red-600">{result.error}</p>}
        {result?.success && <p className="text-green-600">Password changed.</p>}
        {result?.warning && <p className="text-amber-700">{result.warning}</p>}
      </div>
      <div className="flex items-center gap-4">
        <button
          type="submit"
          disabled={pending}
          className="rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-primary-700 disabled:opacity-50"
        >
          {pending ? 'Changing…' : 'Change password'}
        </button>
        <Link href="/forgot-password" className="text-sm text-primary-600 hover:text-primary-700">
          Forgot password?
        </Link>
      </div>
    </form>
  );
}
