'use server';

import { createAdminClient, createClient, createFreshClient } from '../../lib/supabase/server';
import { redirect } from 'next/navigation';
import { headers, cookies } from 'next/headers';
import { validateProfile, saveSignupProfile } from '@profullstack/profile';
import { profileStore } from '../../lib/profile';
import { INVITE_COOKIE, REF_COOKIE, onSignedIn } from '../../lib/credits';

/** The invite (/i/<code> cookie) and ?ref= (referral_code cookie) this browser carries. */
async function pendingCodes() {
  try {
    const jar = await cookies();
    return {
      inviteCode: jar.get(INVITE_COOKIE)?.value || null,
      refCode: jar.get(REF_COOKIE)?.value || null,
    };
  } catch {
    return { inviteCode: null, refCode: null };
  }
}

/**
 * Sign in with email and password
 * @param {FormData} formData
 */
export async function signInWithEmail(formData) {
  const email = formData.get('email');
  const password = formData.get('password');

  if (!email || !password) {
    return { error: 'Email and password are required' };
  }

  const supabase = await createClient();

  const { data, error } = await supabase.auth.signInWithPassword({
    email,
    password,
  });

  if (error) {
    return { error: error.message };
  }

  // Accept a pending invite / record a ?ref= and settle any invite bonus.
  await onSignedIn(data?.user, await pendingCodes());

  redirect('/dashboard');
}

/**
 * Sign up with email and password
 * @param {FormData} formData
 */
export async function signUpWithEmail(formData) {
  const email = formData.get('email');
  const password = formData.get('password');

  if (!email || !password) {
    return { error: 'Email and password are required' };
  }

  // The @profullstack/profile fields (first/last name required; company
  // domain, job title, LinkedIn optional) are checked before the user exists.
  const check = validateProfile(formData);
  if (!check.ok) {
    return { error: 'Some fields need fixing.', fieldErrors: check.errors };
  }
  const p = check.profile;

  const supabase = await createClient();
  const headersList = await headers();

  // Use NEXT_PUBLIC_APP_URL if available, otherwise construct from headers
  const origin =
    process.env.NEXT_PUBLIC_APP_URL ||
    headersList.get('origin') ||
    `https://${headersList.get('host')}`;

  // The invite and ?ref= travel in the account's metadata, so they still count
  // when the confirmation link is opened in another browser or on a phone.
  const pending = await pendingCodes();
  const typedInvite = String(formData.get('invite_code') ?? '').trim().slice(0, 64);
  const inviteCode = typedInvite || pending.inviteCode;

  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: {
      emailRedirectTo: `${origin}/auth/callback`,
      data: {
        ...(inviteCode ? { invite_code: inviteCode } : {}),
        ...(pending.refCode ? { ref_code: String(pending.refCode).slice(0, 64) } : {}),
        name: [p.first_name, p.last_name].filter(Boolean).join(' '),
        first_name: p.first_name,
        last_name: p.last_name,
        company_domain: p.company_domain ?? null,
        job_title: p.job_title ?? null,
        linkedin_url: p.linkedin_url ?? null,
      },
    },
  });

  if (error) {
    console.error('Signup error:', error.message);
    return { error: error.message };
  }

  // Check if user already exists (Supabase returns a user with identities: [] for existing users)
  if (data?.user?.identities?.length === 0) {
    return { error: 'An account with this email already exists. Please sign in instead.' };
  }

  // The auth trigger has created the public.users row; store the profile on it.
  // The fields are also in user metadata, so a failed save never fails signup.
  if (data?.user?.id) {
    try {
      await saveSignupProfile(profileStore(), data.user.id, formData, { email: data.user.email });
    } catch (e) {
      console.error('[signup] profile save failed', e);
    }
  }

  // Log successful signup for debugging
  console.log('Signup successful for:', email, 'User ID:', data?.user?.id);

  return {
    success: true,
    message: 'Check your email for the confirmation link',
  };
}

const OAUTH_PROVIDERS = ['github', 'google'];

/**
 * OAuth providers the auth server has enabled, so the UI never offers a button
 * that ends on GoTrue's "Unsupported provider: provider is not enabled" JSON.
 * Fails closed: if the settings endpoint is unreachable, no OAuth buttons show.
 * @returns {Promise<Array<'github' | 'google'>>}
 */
export async function getEnabledOAuthProviders() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey) return [];

  try {
    const res = await fetch(`${url}/auth/v1/settings`, {
      headers: { apikey: anonKey },
      next: { revalidate: 300 },
    });
    if (!res.ok) return [];
    const { external = {} } = await res.json();
    return OAUTH_PROVIDERS.filter((provider) => external[provider] === true);
  } catch {
    return [];
  }
}

/**
 * Sign in with OAuth provider
 * @param {'github' | 'google'} provider
 */
export async function signInWithOAuth(provider) {
  const supabase = await createClient();
  const headersList = await headers();

  // Use NEXT_PUBLIC_APP_URL if available, otherwise construct from headers
  const origin =
    process.env.NEXT_PUBLIC_APP_URL ||
    headersList.get('origin') ||
    `https://${headersList.get('host')}`;

  const { data, error } = await supabase.auth.signInWithOAuth({
    provider,
    options: {
      redirectTo: `${origin}/auth/callback`,
    },
  });

  if (error) {
    console.error('OAuth error:', error.message);
    return { error: error.message };
  }

  if (data?.url) {
    redirect(data.url);
  }

  return { error: 'Failed to get OAuth URL' };
}

/**
 * Sign out the current user
 */
export async function signOut() {
  const supabase = await createClient();

  const { error } = await supabase.auth.signOut();

  if (error) {
    return { error: error.message };
  }

  redirect('/');
}

/**
 * Reset password
 * @param {FormData} formData
 */
export async function resetPassword(formData) {
  const email = formData.get('email');

  if (!email) {
    return { error: 'Email is required' };
  }

  const supabase = await createClient();
  const headersList = await headers();

  // Use NEXT_PUBLIC_APP_URL if available, otherwise construct from headers
  const origin =
    process.env.NEXT_PUBLIC_APP_URL ||
    headersList.get('origin') ||
    `https://${headersList.get('host')}`;

  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: `${origin}/reset-password`,
  });

  if (error) {
    console.error('Password reset error:', error.message);
    return { error: error.message };
  }

  console.log('Password reset email sent to:', email);

  return {
    success: true,
    message: 'Check your email for the password reset link',
  };
}

/**
 * Update password
 * @param {FormData} formData
 */
export async function updatePassword(formData) {
  const password = formData.get('password');

  if (!password) {
    return { error: 'Password is required' };
  }

  const supabase = await createClient();

  const { error } = await supabase.auth.updateUser({
    password,
  });

  if (error) {
    return { error: error.message };
  }

  redirect('/dashboard');
}

const MIN_PASSWORD_LENGTH = 8;

/**
 * Change the password of the signed-in user, from the settings page.
 *
 * The current password is checked first, so an unattended browser is not enough
 * to take over the account. The auth server ends every other web session when the
 * password changes. Browser extensions hold their own long-lived token that
 * survives it, so those are revoked only when `sign_out_extensions` is ticked.
 * @param {FormData} formData
 */
export async function changePassword(formData) {
  const current = formData.get('current_password');
  const next = formData.get('new_password');

  if (typeof current !== 'string' || typeof next !== 'string' || !current || !next) {
    return { error: 'Enter your current password and a new one.' };
  }
  if (next.length < MIN_PASSWORD_LENGTH) {
    return { error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` };
  }
  if (next !== formData.get('confirm_password')) {
    return { error: 'Passwords do not match' };
  }
  if (next === current) {
    return { error: 'The new password must be different from the current one.' };
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user?.email) {
    return { error: 'Please sign in again.' };
  }

  // A fresh client, so this check never replaces the browser's own session.
  const verifier = createFreshClient();
  const { error: verifyError } = await verifier.auth.signInWithPassword({
    email: user.email,
    password: current,
  });
  if (verifyError) {
    return {
      error:
        verifyError.code === 'invalid_credentials'
          ? 'Your current password is not correct.'
          : verifyError.message,
    };
  }

  const { error } = await supabase.auth.updateUser({ password: next });
  // Drop the session the check opened (already gone if the update succeeded).
  await verifier.auth.signOut({ scope: 'local' }).catch(() => {});
  if (error) {
    return { error: error.message };
  }

  if (formData.get('sign_out_extensions')) {
    const { error: revokeError } = await createAdminClient()
      .from('extension_sessions')
      .update({ revoked_at: new Date().toISOString(), revoked_reason: 'Password changed' })
      .eq('user_id', user.id)
      .is('revoked_at', null);
    if (revokeError) {
      console.error('[settings] extension sign-out failed', revokeError.message);
      return {
        success: true,
        warning: 'Your password was changed, but the browser extensions could not be signed out.',
      };
    }
  }

  return { success: true };
}
