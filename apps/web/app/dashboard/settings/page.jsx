import { redirect } from 'next/navigation';
import { getUser } from '@/lib/supabase/server';
import ChangePassword from './change-password';
import DeleteAccountSection from './delete-account';
import ProfileCard from './profile-card';
import RedeemCode from './redeem-code';
import CoinpayIdentity from '@/components/account/CoinpayIdentity';
import { getCreditDeps, planView } from '@/lib/credits';

async function currentPlan(userId) {
  try {
    return await planView(getCreditDeps().db, userId);
  } catch (err) {
    console.error('[settings] plan view failed', err?.message);
    return null;
  }
}

export const metadata = {
  title: 'Settings — MarkSyncr',
};

export default async function SettingsPage() {
  const user = await getUser();
  if (!user) redirect('/login');
  const plan = await currentPlan(user.id);

  return (
    <div className="max-w-2xl mx-auto py-8 px-4">
      <h1 className="text-2xl font-bold text-slate-900 mb-8">Settings</h1>

      <div className="space-y-8">
        {/* Account Info */}
        <section className="bg-white rounded-lg border border-slate-200 p-6">
          <h2 className="text-lg font-semibold text-slate-900 mb-4">Account</h2>
          <div className="text-sm text-slate-600">
            <p><span className="font-medium text-slate-700">Email:</span> {user.email}</p>
            <p className="mt-1"><span className="font-medium text-slate-700">User ID:</span> {user.id}</p>
          </div>
        </section>

        {/* Plan & codes */}
        <section id="code" className="bg-white rounded-lg border border-slate-200 p-6">
          <h2 className="text-lg font-semibold text-slate-900 mb-4">Plan &amp; codes</h2>
          <RedeemCode initialView={plan} />
        </section>

        {/* Profile */}
        <section className="bg-white rounded-lg border border-slate-200 p-6">
          <h2 className="text-lg font-semibold text-slate-900 mb-4">Profile</h2>
          <ProfileCard />
        </section>

        {/* Password */}
        <section id="password" className="bg-white rounded-lg border border-slate-200 p-6">
          <h2 className="text-lg font-semibold text-slate-900 mb-4">Password</h2>
          <ChangePassword email={user.email} />
        </section>

        <CoinpayIdentity />

        {/* Danger Zone */}
        <section className="bg-white rounded-lg border border-red-200 p-6">
          <h2 className="text-lg font-semibold text-red-600 mb-2">Danger Zone</h2>
          <p className="text-sm text-slate-600 mb-4">
            Permanently delete your account and all associated data. This action cannot be undone.
          </p>
          <DeleteAccountSection />
        </section>
      </div>
    </div>
  );
}
