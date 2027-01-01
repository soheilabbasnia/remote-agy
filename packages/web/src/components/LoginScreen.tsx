import React, { useState } from 'react';
import { apiFetch, setSessionToken } from '../lib/api.js';

interface LoginScreenProps {
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  onLoginSuccess: (user?: { sub: string; username: string; role: 'admin' | 'user' }) => void;
}

export function LoginScreen({ theme, onToggleTheme, onLoginSuccess }: LoginScreenProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password.trim() || submitting) return;
    setError('');
    setSubmitting(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        token?: string;
        user?: { sub: string; username: string; role: 'admin' | 'user' };
      }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          username: username.trim() || undefined,
          password,
        }),
      });
      if (res.token) {
        setSessionToken(res.token);
      }
      onLoginSuccess(res.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="min-h-screen w-full flex flex-col items-center justify-center p-4 sm:p-6 relative"
      style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
    >
      <div className="absolute top-4 right-4 sm:right-6">
        <button
          type="button"
          onClick={onToggleTheme}
          className="px-3.5 py-2 min-h-[40px] text-xs font-mono rounded border transition-colors"
          style={{
            backgroundColor: 'var(--btn-sec-bg)',
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-secondary)',
          }}
        >
          {theme === 'dark' ? 'Light' : 'Dark'}
        </button>
      </div>

      <form
        onSubmit={handleSubmit}
        className="w-full max-w-sm rounded-lg border p-5 sm:p-6 space-y-5 shadow-sm"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
        }}
      >
        <div className="space-y-1">
          <div className="inline-flex items-center gap-2 font-mono text-lg font-semibold tracking-tight">
            <svg
              className="w-5 h-5 shrink-0"
              viewBox="0 0 32 32"
              fill="none"
              aria-hidden="true"
            >
              <rect
                x="1"
                y="1"
                width="30"
                height="30"
                rx="7"
                stroke="currentColor"
                strokeOpacity="0.25"
                strokeWidth="1.5"
              />
              <path
                d="M9 11.5L14 16L9 20.5"
                stroke="currentColor"
                strokeWidth="2.25"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <path
                d="M16 20.5H23"
                stroke="currentColor"
                strokeWidth="2.25"
                strokeLinecap="round"
              />
              <circle cx="21.5" cy="11.5" r="2.25" fill="currentColor" />
            </svg>
            Remote Antigravity
          </div>
          <p className="text-xs font-mono" style={{ color: 'var(--text-secondary)' }}>
            Sign in with your username and password
          </p>
        </div>

        {error && (
          <div
            className="p-3 rounded border text-xs font-mono break-words"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border-strong)',
              color: 'var(--text-primary)',
            }}
          >
            [!] {error}
          </div>
        )}

        <div className="space-y-2">
          <label
            htmlFor="ragy-username"
            className="block text-xs font-mono uppercase tracking-wider"
            style={{ color: 'var(--text-secondary)' }}
          >
            Username
          </label>
          <input
            id="ragy-username"
            type="text"
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="Enter username"
            autoFocus
            className="w-full px-3.5 py-2.5 min-h-[44px] text-sm font-mono rounded border outline-none transition-colors"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-primary)',
            }}
          />
        </div>

        <div className="space-y-2">
          <label
            htmlFor="ragy-password"
            className="block text-xs font-mono uppercase tracking-wider"
            style={{ color: 'var(--text-secondary)' }}
          >
            Password
          </label>
          <input
            id="ragy-password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Enter password"
            required
            className="w-full px-3.5 py-2.5 min-h-[44px] text-sm font-mono rounded border outline-none transition-colors"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-primary)',
            }}
          />
        </div>

        <button
          type="submit"
          disabled={submitting || !password.trim()}
          className="w-full py-2.5 px-4 min-h-[44px] text-sm font-mono font-medium rounded border transition-opacity disabled:opacity-50"
          style={{
            backgroundColor: 'var(--btn-pri-bg)',
            color: 'var(--btn-pri-text)',
            borderColor: 'var(--btn-pri-bg)',
          }}
        >
          {submitting ? 'Signing in...' : 'Sign In'}
        </button>

        <p className="text-xs font-mono leading-relaxed" style={{ color: 'var(--text-muted)' }}>
          Credentials are printed when you run <span style={{ color: 'var(--text-secondary)' }}>install.sh</span> or <span style={{ color: 'var(--text-secondary)' }}>ragy setup</span>.
        </p>
      </form>
    </div>
  );
}
