import React, { useState } from 'react';
import { apiFetch } from '../lib/api.js';

interface AgyAccountConnectorProps {
  vmSlug: string;
  onConnected?: (label: string) => void;
  defaultLabel?: string;
}

export function AgyAccountConnector({
  vmSlug,
  onConnected,
  defaultLabel = 'primary',
}: AgyAccountConnectorProps) {
  const [phase, setPhase] = useState<'idle' | 'starting' | 'waiting_code' | 'verifying' | 'done'>('idle');
  const [label, setLabel] = useState(defaultLabel);
  const [authUrl, setAuthUrl] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [copiedUrl, setCopiedUrl] = useState(false);

  const handleStart = async () => {
    if (!vmSlug) {
      setError('Create a VM first before connecting an Antigravity account.');
      return;
    }
    setError('');
    setPhase('starting');
    try {
      const res = await apiFetch<{ ok: boolean; authUrl?: string; error?: string }>(
        `/api/vms/managed/${encodeURIComponent(vmSlug)}/agy-login/start`,
        { method: 'POST' }
      );
      if (!res.ok || !res.authUrl) {
        throw new Error(res.error || 'Could not start Antigravity login.');
      }
      setAuthUrl(res.authUrl);
      setPhase('waiting_code');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPhase('idle');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!code.trim()) return;
    setError('');
    setPhase('verifying');
    try {
      const cleanLabel = label.trim() || 'primary';
      const res = await apiFetch<{ ok: boolean; label?: string; error?: string }>(
        `/api/vms/managed/${encodeURIComponent(vmSlug)}/agy-login/submit`,
        {
          method: 'POST',
          body: JSON.stringify({ code: code.trim(), label: cleanLabel }),
        }
      );
      if (!res.ok) {
        throw new Error(res.error || 'Invalid authorization code.');
      }
      setPhase('done');
      setCode('');
      onConnected?.(res.label || cleanLabel);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPhase('waiting_code');
    }
  };

  const copyAuthUrl = async () => {
    try {
      await navigator.clipboard.writeText(authUrl);
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 1800);
    } catch {
      // ignore
    }
  };

  return (
    <div className="space-y-3">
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

      {phase === 'idle' && (
        <div className="space-y-3">
          <div className="space-y-1">
            <label className="block text-xs font-mono" style={{ color: 'var(--text-secondary)' }}>
              Account Label (for switching multiple accounts later)
            </label>
            <input
              type="text"
              name="agy_account_label"
              autoComplete="off"
              data-lpignore="true"
              data-1p-ignore="true"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="e.g. primary, work, personal"
              className="w-full px-3.5 py-2.5 min-h-[44px] text-sm font-mono rounded border outline-none"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-primary)',
              }}
            />
          </div>
          <button
            type="button"
            onClick={() => void handleStart()}
            className="w-full px-5 py-3 min-h-[46px] text-sm font-mono font-medium rounded border"
            style={{
              backgroundColor: 'var(--btn-pri-bg)',
              color: 'var(--btn-pri-text)',
              borderColor: 'var(--btn-pri-bg)',
            }}
          >
            Connect Antigravity Account
          </button>
        </div>
      )}

      {phase === 'starting' && (
        <div
          className="p-4 rounded border text-xs font-mono text-center"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-secondary)',
          }}
        >
          Starting Antigravity CLI on VM and fetching Google login link...
        </div>
      )}

      {(phase === 'waiting_code' || phase === 'verifying') && authUrl && (
        <form onSubmit={handleSubmit} autoComplete="off" className="space-y-3">
          <div className="flex flex-col sm:flex-row gap-2">
            <a
              href={authUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex-1 text-center px-4 py-2.5 min-h-[44px] flex items-center justify-center text-sm font-mono font-medium rounded border"
              style={{
                backgroundColor: 'var(--btn-pri-bg)',
                color: 'var(--btn-pri-text)',
                borderColor: 'var(--btn-pri-bg)',
              }}
            >
              1. Open Google Sign-In
            </a>
            <button
              type="button"
              onClick={() => void copyAuthUrl()}
              className="px-4 py-2.5 min-h-[44px] text-xs font-mono rounded border shrink-0"
              style={{
                backgroundColor: 'var(--btn-sec-bg)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-secondary)',
              }}
            >
              {copiedUrl ? 'Copied!' : 'Copy Link'}
            </button>
          </div>

          <div className="space-y-1">
            <label className="block text-xs font-mono" style={{ color: 'var(--text-secondary)' }}>
              2. Paste the authorization code from Google
            </label>
            <input
              type="text"
              name="agy_oauth_code"
              autoComplete="off"
              spellCheck={false}
              data-lpignore="true"
              data-1p-ignore="true"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="Paste authorization code here..."
              required
              className="w-full px-3.5 py-2.5 min-h-[44px] text-sm font-mono rounded border outline-none"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-primary)',
              }}
            />
          </div>

          <button
            type="submit"
            disabled={phase === 'verifying' || !code.trim()}
            className="w-full px-5 py-2.5 min-h-[44px] text-sm font-mono font-medium rounded border disabled:opacity-50"
            style={{
              backgroundColor: 'var(--btn-pri-bg)',
              color: 'var(--btn-pri-text)',
              borderColor: 'var(--btn-pri-bg)',
            }}
          >
            {phase === 'verifying' ? 'Verifying Code...' : 'Verify & Connect'}
          </button>
        </form>
      )}

      {phase === 'done' && (
        <div className="space-y-2">
          <div
            className="p-4 rounded border text-sm font-mono text-center"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderColor: 'var(--border-strong)',
              color: 'var(--text-primary)',
            }}
          >
            Account <strong>{label.trim() || 'primary'}</strong> connected successfully!
          </div>
          <button
            type="button"
            onClick={() => {
              setPhase('idle');
              setAuthUrl('');
              setCode('');
              setLabel('');
            }}
            className="w-full px-4 py-2 min-h-[38px] text-xs font-mono rounded border"
            style={{
              backgroundColor: 'var(--btn-sec-bg)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            + Add Another Account
          </button>
        </div>
      )}
    </div>
  );
}
