import { beforeEach, describe, expect, it, vi } from 'vitest';

const auth = { getUser: vi.fn(), updateUser: vi.fn() };
const verifier = { signInWithPassword: vi.fn(), signOut: vi.fn() };
const revoke = { update: vi.fn(), eq: vi.fn(), is: vi.fn() };

vi.mock('../lib/supabase/server', () => ({
  createClient: async () => ({ auth }),
  createFreshClient: () => ({ auth: verifier }),
  createAdminClient: () => ({ from: () => revoke }),
}));
vi.mock('../lib/profile', () => ({ profileStore: vi.fn() }));
vi.mock('../lib/credits', () => ({ INVITE_COOKIE: 'i', REF_COOKIE: 'r', onSignedIn: vi.fn() }));
vi.mock('next/headers', () => ({ headers: vi.fn(), cookies: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));

const { changePassword } = await import('../app/actions/auth.js');

const form = (over = {}) => {
  const f = new FormData();
  const values = {
    current_password: 'old-secret',
    new_password: 'new-secret',
    confirm_password: 'new-secret',
    ...over,
  };
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};

describe('changePassword', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.getUser.mockResolvedValue({ data: { user: { id: 'u1', email: 'a@example.com' } } });
    auth.updateUser.mockResolvedValue({ error: null });
    verifier.signInWithPassword.mockResolvedValue({ error: null });
    verifier.signOut.mockResolvedValue({ error: null });
    revoke.update.mockReturnValue(revoke);
    revoke.eq.mockReturnValue(revoke);
    revoke.is.mockResolvedValue({ error: null });
  });

  it('checks the current password, then sets the new one', async () => {
    expect(await changePassword(form())).toEqual({ success: true });
    expect(verifier.signInWithPassword).toHaveBeenCalledWith({
      email: 'a@example.com',
      password: 'old-secret',
    });
    expect(auth.updateUser).toHaveBeenCalledWith({ password: 'new-secret' });
    expect(revoke.update).not.toHaveBeenCalled();
  });

  it('refuses a wrong current password', async () => {
    verifier.signInWithPassword.mockResolvedValue({ error: { code: 'invalid_credentials' } });
    expect((await changePassword(form())).error).toMatch(/not correct/);
    expect(auth.updateUser).not.toHaveBeenCalled();
  });

  it.each([
    ['missing current', { current_password: '' }],
    ['too short', { new_password: 'short', confirm_password: 'short' }],
    ['mismatch', { confirm_password: 'other-secret' }],
    ['unchanged', { new_password: 'old-secret', confirm_password: 'old-secret' }],
  ])('rejects %s before contacting the auth server', async (_name, over) => {
    expect((await changePassword(form(over))).error).toBeTruthy();
    expect(verifier.signInWithPassword).not.toHaveBeenCalled();
    expect(auth.updateUser).not.toHaveBeenCalled();
  });

  it('refuses when signed out', async () => {
    auth.getUser.mockResolvedValue({ data: { user: null } });
    expect((await changePassword(form())).error).toMatch(/sign in/);
    expect(auth.updateUser).not.toHaveBeenCalled();
  });

  it('revokes only this user\'s extension sessions when asked', async () => {
    expect(await changePassword(form({ sign_out_extensions: 'on' }))).toEqual({ success: true });
    expect(revoke.eq).toHaveBeenCalledWith('user_id', 'u1');
    expect(revoke.is).toHaveBeenCalledWith('revoked_at', null);
  });

  it('reports a failed extension sign-out without hiding the change', async () => {
    revoke.is.mockResolvedValue({ error: { message: 'boom' } });
    const r = await changePassword(form({ sign_out_extensions: 'on' }));
    expect(r.success).toBe(true);
    expect(r.warning).toBeTruthy();
  });
});
