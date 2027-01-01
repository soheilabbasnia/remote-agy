import React, { useEffect, useState } from 'react';
import type { UserPublic } from '@remote-agy/core';
import { apiFetch } from '../lib/api.js';

interface AdminPanelProps {
  currentUsername: string;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  onLogout: () => void;
}

function randomString(prefix: string, len: number): string {
  const chars = 'abcdefghijkmnpqrstuvwxyz23456789';
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  let out = prefix;
  for (let i = 0; i < len; i++) {
    out += chars[buf[i]! % chars.length];
  }
  return out;
}

function randomPassword(len = 16): string {
  const chars = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#$%';
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += chars[buf[i]! % chars.length];
  }
  return out;
}

export function AdminPanel({ currentUsername, theme, onToggleTheme, onLogout }: AdminPanelProps) {
  const [users, setUsers] = useState<UserPublic[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [newUsername, setNewUsername] = useState(() => randomString('usr_', 8));
  const [newPassword, setNewPassword] = useState(() => randomPassword(16));
  const [newRole, setNewRole] = useState<'user' | 'admin'>('user');
  const [createdCreds, setCreatedCreds] = useState<{ username: string; password: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const loadUsers = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await apiFetch<{ users: UserPublic[] }>('/api/admin/users');
      setUsers(res.users ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load users');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadUsers();
  }, []);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    setSubmitting(true);
    try {
      await apiFetch('/api/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          username: newUsername.trim(),
          password: newPassword,
          role: newRole,
          maxVms: 1,
        }),
      });
      setCreatedCreds({ username: newUsername.trim(), password: newPassword });
      setNotice(`User '${newUsername.trim()}' created.`);
      setNewUsername(randomString('usr_', 8));
      setNewPassword(randomPassword(16));
      await loadUsers();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create user');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (u: UserPublic) => {
    if (!window.confirm(`Delete user '${u.username}'?`)) return;
    setError('');
    setNotice('');
    try {
      await apiFetch(`/api/admin/users/${encodeURIComponent(u.id)}`, { method: 'DELETE' });
      setNotice(`Deleted '${u.username}'.`);
      await loadUsers();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete user');
    }
  };

  const handleResetPassword = async (u: UserPublic) => {
    const pw = randomPassword(16);
    setError('');
    setNotice('');
    try {
      await apiFetch(`/api/admin/users/${encodeURIComponent(u.id)}/reset-password`, {
        method: 'POST',
        body: JSON.stringify({ password: pw }),
      });
      setCreatedCreds({ username: u.username, password: pw });
      setNotice(`Password reset for '${u.username}'.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reset password');
    }
  };

  return (
    <div
      className="min-h-screen w-full flex flex-col"
      style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
    >
      <header
        className="h-14 px-4 sm:px-6 flex items-center justify-between gap-2 border-b shrink-0"
        style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="font-mono text-sm sm:text-base font-semibold whitespace-nowrap">
            ragy · Admin
          </span>
          <span
            className="hidden sm:inline-block px-2 py-0.5 text-[11px] font-mono rounded border truncate"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            {currentUsername}
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onToggleTheme}
            className="px-3 py-1.5 min-h-[38px] text-xs font-mono rounded border"
            style={{
              backgroundColor: 'var(--btn-sec-bg)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            {theme === 'dark' ? 'LIGHT' : 'DARK'}
          </button>
          <button
            type="button"
            onClick={onLogout}
            className="px-3 py-1.5 min-h-[38px] text-xs font-mono rounded border"
            style={{
              backgroundColor: 'var(--btn-sec-bg)',
              borderColor: 'var(--border-strong)',
              color: 'var(--text-primary)',
            }}
          >
            Logout
          </button>
        </div>
      </header>

      <main className="flex-1 w-full max-w-4xl mx-auto p-4 sm:p-6 space-y-6">
        <div className="space-y-1">
          <h1 className="text-lg font-mono font-semibold">User Management</h1>
          <p className="text-xs font-mono" style={{ color: 'var(--text-secondary)' }}>
            Admin panel is isolated from client VMs, projects, and Backblaze storage. Create a separate client account for your own daily use.
          </p>
        </div>

        {error && (
          <div className="p-3 rounded border text-xs font-mono" style={{ backgroundColor: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}>
            [!] {error}
          </div>
        )}
        {notice && (
          <div className="p-3 rounded border text-xs font-mono" style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}>
            [+] {notice}
          </div>
        )}

        {createdCreds && (
          <div
            className="p-4 rounded-lg border space-y-2 font-mono text-xs"
            style={{ backgroundColor: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
          >
            <div className="font-semibold">Save these credentials now:</div>
            <div className="break-all">Username: <strong>{createdCreds.username}</strong></div>
            <div className="break-all">Password: <strong>{createdCreds.password}</strong></div>
          </div>
        )}

        <form
          onSubmit={handleCreate}
          autoComplete="off"
          className="p-4 sm:p-5 rounded-lg border space-y-4"
          style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-mono font-semibold">Create Account</h2>
            <button
              type="button"
              onClick={() => {
                setNewUsername(randomString('usr_', 8));
                setNewPassword(randomPassword(16));
              }}
              className="px-2.5 py-1.5 min-h-[34px] text-xs font-mono rounded border"
              style={{ backgroundColor: 'var(--btn-sec-bg)', borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
            >
              Regenerate
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="space-y-1">
              <label className="block text-[11px] font-mono" style={{ color: 'var(--text-secondary)' }}>Username</label>
              <input
                type="text"
                name="new_account_username"
                autoComplete="off"
                data-lpignore="true"
                data-1p-ignore="true"
                value={newUsername}
                onChange={(e) => setNewUsername(e.target.value)}
                required
                className="w-full px-3 py-2.5 min-h-[44px] text-sm font-mono rounded border outline-none"
                style={{ backgroundColor: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
              />
            </div>

            <div className="space-y-1">
              <label className="block text-[11px] font-mono" style={{ color: 'var(--text-secondary)' }}>Password</label>
              <input
                type="text"
                name="new_account_password"
                autoComplete="new-password"
                data-lpignore="true"
                data-1p-ignore="true"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                required
                className="w-full px-3 py-2.5 min-h-[44px] text-sm font-mono rounded border outline-none"
                style={{ backgroundColor: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
              />
            </div>

            <div className="space-y-1">
              <label className="block text-[11px] font-mono" style={{ color: 'var(--text-secondary)' }}>Role</label>
              <select
                value={newRole}
                onChange={(e) => setNewRole(e.target.value === 'admin' ? 'admin' : 'user')}
                className="w-full px-3 py-2.5 min-h-[44px] text-sm font-mono rounded border outline-none"
                style={{ backgroundColor: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
              >
                <option value="user">Client User (1 VM)</option>
                <option value="admin">Admin</option>
              </select>
            </div>
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full sm:w-auto px-5 py-2.5 min-h-[44px] text-sm font-mono font-medium rounded border disabled:opacity-50"
            style={{ backgroundColor: 'var(--btn-pri-bg)', color: 'var(--btn-pri-text)', borderColor: 'var(--btn-pri-bg)' }}
          >
            {submitting ? 'Creating...' : 'Create User'}
          </button>
        </form>

        <section
          className="rounded-lg border overflow-hidden"
          style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
        >
          <div className="px-4 py-3 border-b font-mono text-xs font-semibold flex items-center justify-between" style={{ borderColor: 'var(--border-subtle)' }}>
            <span>Accounts ({users.length})</span>
            <button type="button" onClick={() => void loadUsers()} className="underline text-[11px]" style={{ color: 'var(--text-secondary)' }}>
              Refresh
            </button>
          </div>

          {loading ? (
            <div className="p-5 text-xs font-mono" style={{ color: 'var(--text-secondary)' }}>Loading...</div>
          ) : users.length === 0 ? (
            <div className="p-5 text-xs font-mono" style={{ color: 'var(--text-secondary)' }}>No accounts found.</div>
          ) : (
            <div className="divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
              {users.map((u) => (
                <div
                  key={u.id}
                  className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  style={{ borderColor: 'var(--border-subtle)' }}
                >
                  <div className="min-w-0 space-y-0.5 font-mono">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold truncate">{u.username}</span>
                      <span
                        className="px-1.5 py-0.5 text-[10px] rounded border uppercase"
                        style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-elevated)', color: 'var(--text-secondary)' }}
                      >
                        {u.role}
                      </span>
                    </div>
                    <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      id: {u.id} · quota: {u.maxVms} VM
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleResetPassword(u)}
                      className="px-3 py-1.5 min-h-[36px] text-xs font-mono rounded border"
                      style={{ backgroundColor: 'var(--btn-sec-bg)', borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                    >
                      Reset PW
                    </button>
                    {u.id !== 'admin' && (
                      <button
                        type="button"
                        onClick={() => void handleDelete(u)}
                        className="px-3 py-1.5 min-h-[36px] text-xs font-mono rounded border"
                        style={{ backgroundColor: 'var(--btn-sec-bg)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                      >
                        Delete
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
