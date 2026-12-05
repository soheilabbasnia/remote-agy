import React, { useState } from 'react';
import type { R2BucketInput } from '@remote-agy/core';

interface OnboardingWizardProps {
  open: boolean;
  onClose: () => void;
  onAddBucket: (input: R2BucketInput) => Promise<unknown>;
  onApprovePair: (code: string) => Promise<unknown>;
  onSaveVm: (vm: { slug: string; snapshot?: string; backupIntervalMin?: 30 | 60; primary?: boolean }) => Promise<unknown>;
}

export function OnboardingWizard({
  open,
  onClose,
  onAddBucket,
  onApprovePair,
  onSaveVm,
}: OnboardingWizardProps) {
  const [step, setStep] = useState(1);
  const [label, setLabel] = useState('Primary R2');
  const [accountId, setAccountId] = useState('');
  const [bucketName, setBucketName] = useState('');
  const [accessKeyId, setAccessKeyId] = useState('');
  const [secretAccessKey, setSecretAccessKey] = useState('');
  const [vaultKey, setVaultKey] = useState('');
  const [pairCode, setPairCode] = useState('');
  const [vmSlug, setVmSlug] = useState('agy-vm');
  const [error, setError] = useState('');

  if (!open) return null;

  const handleStep1 = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      await onAddBucket({
        label,
        accountId,
        bucketName,
        accessKeyId,
        secretAccessKey,
        quotaLimitGB: 9.5,
        priority: 0,
        isPrimary: true,
        softThresholdPct: 85,
        retentionPolicy: { keepLast: 10, keepDaily: 7, keepWeekly: 4 },
      });
      setStep(2);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleStep2 = (e: React.FormEvent) => {
    e.preventDefault();
    if (vaultKey.trim()) {
      sessionStorage.setItem('ragy_vault_key', vaultKey.trim());
    }
    setStep(3);
  };

  const handleStep3 = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      if (pairCode.trim()) {
        await onApprovePair(pairCode.trim());
      }
      setStep(4);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleStep4 = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      if (vmSlug.trim()) {
        await onSaveVm({ slug: vmSlug.trim(), primary: true, backupIntervalMin: 30 });
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ backgroundColor: 'rgba(0,0,0,0.82)' }}>
      <div
        className="w-full max-w-xl rounded border p-6 space-y-5"
        style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-strong)' }}
      >
        <div className="flex items-center justify-between">
          <div className="font-mono text-sm font-semibold">
            SETUP WIZARD — STEP {step} OF 4
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-sm font-mono"
            style={{ color: 'var(--text-secondary)' }}
          >
            Skip
          </button>
        </div>

        <div className="grid grid-cols-4 gap-1.5">
          {[1, 2, 3, 4].map((n) => (
            <div
              key={n}
              className="h-1.5 rounded"
              style={{
                backgroundColor: n <= step ? 'var(--text-primary)' : 'var(--border-subtle)',
              }}
            />
          ))}
        </div>

        {error && (
          <div className="p-3 text-sm font-mono border rounded" style={{ borderColor: 'var(--border-strong)' }}>
            [!] {error}
          </div>
        )}

        {step === 1 && (
          <form onSubmit={handleStep1} className="space-y-3">
            <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
              1. Connect your Primary Cloudflare R2 Bucket (free tier 10 GB). Credentials are encrypted at rest.
            </p>
            <input required value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Bucket Label" className="w-full px-3.5 py-2 text-sm font-mono rounded border" style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }} />
            <input required value={accountId} onChange={(e) => setAccountId(e.target.value)} placeholder="Cloudflare Account ID" className="w-full px-3.5 py-2 text-sm font-mono rounded border" style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }} />
            <input required value={bucketName} onChange={(e) => setBucketName(e.target.value)} placeholder="R2 Bucket Name" className="w-full px-3.5 py-2 text-sm font-mono rounded border" style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }} />
            <input required value={accessKeyId} onChange={(e) => setAccessKeyId(e.target.value)} placeholder="R2 Access Key ID" className="w-full px-3.5 py-2 text-sm font-mono rounded border" style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }} />
            <input required type="password" value={secretAccessKey} onChange={(e) => setSecretAccessKey(e.target.value)} placeholder="R2 Secret Access Key" className="w-full px-3.5 py-2 text-sm font-mono rounded border" style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }} />
            <div className="flex justify-end pt-2">
              <button type="submit" className="px-4 py-2 text-sm font-medium rounded" style={{ backgroundColor: 'var(--cta-bg)', color: 'var(--cta-text)' }}>
                Next
              </button>
            </div>
          </form>
        )}

        {step === 2 && (
          <form onSubmit={handleStep2} className="space-y-4">
            <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
              2. Set your client-side Vault Master Key (used for AES-256-GCM `.env` encryption).
            </p>
            <input
              type="password"
              value={vaultKey}
              onChange={(e) => setVaultKey(e.target.value)}
              placeholder="Vault Master Key"
              className="w-full px-3.5 py-2 text-sm font-mono rounded border"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
            />
            <div className="flex justify-end gap-2">
              <button type="submit" className="px-4 py-2 text-sm font-medium rounded" style={{ backgroundColor: 'var(--cta-bg)', color: 'var(--cta-text)' }}>
                Next
              </button>
            </div>
          </form>
        )}

        {step === 3 && (
          <form onSubmit={handleStep3} className="space-y-4">
            <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
              3. Run <code className="font-mono">ragy pair</code> on your local machine and enter the 6-digit code below (or skip for now).
            </p>
            <input
              maxLength={6}
              value={pairCode}
              onChange={(e) => setPairCode(e.target.value)}
              placeholder="6-digit pairing code"
              className="w-full px-3.5 py-2 text-sm font-mono rounded border"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
            />
            <div className="flex justify-end gap-2">
              <button type="submit" className="px-4 py-2 text-sm font-medium rounded" style={{ backgroundColor: 'var(--cta-bg)', color: 'var(--cta-text)' }}>
                {pairCode.trim() ? 'Pair & Continue' : 'Skip'}
              </button>
            </div>
          </form>
        )}

        {step === 4 && (
          <form onSubmit={handleStep4} className="space-y-4">
            <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
              4. Register your primary Freestyle Cloud VM slug.
            </p>
            <input
              value={vmSlug}
              onChange={(e) => setVmSlug(e.target.value)}
              placeholder="agy-vm"
              className="w-full px-3.5 py-2 text-sm font-mono rounded border"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
            />
            <div className="flex justify-end">
              <button type="submit" className="px-4 py-2 text-sm font-medium rounded" style={{ backgroundColor: 'var(--cta-bg)', color: 'var(--cta-text)' }}>
                Finish Setup
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
