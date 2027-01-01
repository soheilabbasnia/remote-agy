import React, { useEffect, useState } from 'react';
import type { R2BucketInput, R2BucketPublic, VmRecord } from '@remote-agy/core';
import { apiFetch } from '../lib/api.js';

interface OnboardingWizardProps {
  open: boolean;
  onClose: () => void;
  existingVms: VmRecord[];
  existingBuckets: R2BucketPublic[];
  onAddBucket: (input: R2BucketInput) => Promise<unknown>;
  onSaveVm: (vm: { slug: string; snapshot?: string; backupIntervalMin?: 30 | 60 | 180; primary?: boolean }) => Promise<unknown>;
  onApprovePair?: (code: string) => Promise<unknown>;
  onProvisionVm?: (slug: string) => void;
}

export function OnboardingWizard({
  open,
  onClose,
  existingVms,
  existingBuckets,
  onAddBucket,
  onSaveVm,
  onApprovePair,
  onProvisionVm,
}: OnboardingWizardProps) {
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [vmSlug, setVmSlug] = useState('my-vm');
  const [createdVmSlug, setCreatedVmSlug] = useState('');
  const [migrateMode, setMigrateMode] = useState(false);

  const [label, setLabel] = useState('Backblaze B2');
  const [bucketName, setBucketName] = useState('');
  const [endpoint, setEndpoint] = useState('');
  const [accessKeyId, setAccessKeyId] = useState('');
  const [secretAccessKey, setSecretAccessKey] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [agyPhase, setAgyPhase] = useState<'idle' | 'starting' | 'waiting_code' | 'verifying' | 'done'>('idle');
  const [agyAuthUrl, setAgyAuthUrl] = useState('');
  const [agyCode, setAgyCode] = useState('');
  const [agyLabel, setAgyLabel] = useState('primary');
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [pairCode, setPairCode] = useState('');
  const [pairStatus, setPairStatus] = useState('');

  useEffect(() => {
    if (!open) return;
    setError('');
    if (existingVms.length > 0) {
      setCreatedVmSlug(existingVms[0]!.slug);
      setStep(existingBuckets.length > 0 ? 3 : 2);
    } else {
      setStep(1);
    }
  }, [open, existingVms.length, existingBuckets.length]);

  if (!open) return null;

  const activeVmSlug = createdVmSlug || existingVms[0]?.slug || vmSlug;

  const handleStartAgyLogin = async () => {
    setError('');
    setAgyPhase('starting');
    try {
      const res = await apiFetch<{ ok: boolean; authUrl?: string; error?: string }>(
        `/api/vms/managed/${encodeURIComponent(activeVmSlug)}/agy-login/start`,
        { method: 'POST' }
      );
      if (!res.ok || !res.authUrl) {
        throw new Error(res.error || 'Could not start Antigravity login.');
      }
      setAgyAuthUrl(res.authUrl);
      setAgyPhase('waiting_code');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setAgyPhase('idle');
    }
  };

  const handleSubmitAgyCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!agyCode.trim()) return;
    setError('');
    setAgyPhase('verifying');
    try {
      const res = await apiFetch<{ ok: boolean; error?: string }>(
        `/api/vms/managed/${encodeURIComponent(activeVmSlug)}/agy-login/submit`,
        {
          method: 'POST',
          body: JSON.stringify({
            code: agyCode.trim(),
            label: agyLabel.trim() || 'primary',
          }),
        }
      );
      if (!res.ok) {
        throw new Error(res.error || 'Invalid authorization code.');
      }
      setAgyPhase('done');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setAgyPhase('waiting_code');
    }
  };

  const copyAuthUrl = async () => {
    try {
      await navigator.clipboard.writeText(agyAuthUrl);
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 1800);
    } catch {
      // ignore
    }
  };

  const handleStep1CreateVm = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const res = await apiFetch<{ ok: boolean; vm?: VmRecord; error?: string }>('/api/vms/managed/create', {
        method: 'POST',
        body: JSON.stringify({
          slug: vmSlug.trim() || 'vm',
          snapshot: 'freestyle/ubuntu',
          migrate: migrateMode,
        }),
      });
      if (!res.ok || !res.vm?.slug) {
        throw new Error(res.error || 'VM was not created on Freestyle.');
      }
      setCreatedVmSlug(res.vm.slug);
      setStep(2);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStep2Backblaze = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const normalizedEndpoint = endpoint.trim().startsWith('http')
        ? endpoint.trim()
        : `https://${endpoint.trim()}`;

      // Verify credentials against Backblaze B2 before saving
      const verifyRes = await apiFetch<{ ok: boolean; error?: string }>('/api/storage/verify', {
        method: 'POST',
        body: JSON.stringify({
          endpoint: normalizedEndpoint,
          bucketName: bucketName.trim(),
          accessKeyId: accessKeyId.trim(),
          secretAccessKey: secretAccessKey.trim(),
        }),
      });
      if (!verifyRes.ok) {
        throw new Error(verifyRes.error || 'Backblaze credentials verification failed.');
      }

      await onAddBucket({
        label: label.trim() || 'Backblaze B2',
        accountId: '',
        endpoint: normalizedEndpoint,
        bucketName: bucketName.trim(),
        accessKeyId: accessKeyId.trim(),
        secretAccessKey: secretAccessKey.trim(),
        quotaLimitGB: 10,
        priority: 0,
        isPrimary: true,
        softThresholdPct: 85,
        retentionPolicy: { keepLast: 10, keepDaily: 7, keepWeekly: 4 },
      });
      setStep(3);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const steps = [
    { num: 1, title: '1. VM' },
    { num: 2, title: '2. Backblaze' },
    { num: 3, title: '3. Account' },
    { num: 4, title: '4. Client' },
  ] as const;

  const pairCmd = `ragy pair --worker ${typeof window !== 'undefined' ? window.location.origin : ''}`;

  const handleStep4Pair = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onApprovePair || !pairCode.trim()) return;
    setError('');
    setBusy(true);
    try {
      await onApprovePair(pairCode.trim());
      setPairStatus('Client paired successfully!');
      setPairCode('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4"
      style={{ backgroundColor: 'rgba(0,0,0,0.82)' }}
    >
      <div
        className="w-full sm:max-w-lg max-h-[92vh] overflow-y-auto rounded-t-xl sm:rounded-lg border p-5 sm:p-6 space-y-5"
        style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-strong)' }}
      >
        <div className="flex items-center justify-between gap-3">
          <div className="font-mono text-sm font-semibold">
            Setup Wizard — Step {step} of 4
          </div>
          <button
            type="button"
            onClick={onClose}
            className="px-2.5 py-1.5 min-h-[36px] text-xs font-mono rounded border"
            style={{
              color: 'var(--text-secondary)',
              borderColor: 'var(--border-subtle)',
              backgroundColor: 'var(--bg-elevated)',
            }}
          >
            Close
          </button>
        </div>

        <div className="grid grid-cols-4 gap-2">
          {steps.map((s) => (
            <div key={s.num} className="space-y-1.5">
              <div
                className="h-1.5 rounded-full"
                style={{
                  backgroundColor: s.num <= step ? 'var(--text-primary)' : 'var(--border-subtle)',
                }}
              />
              <div
                className="text-[11px] font-mono truncate"
                style={{
                  color: s.num === step ? 'var(--text-primary)' : 'var(--text-muted)',
                }}
              >
                {s.title}
              </div>
            </div>
          ))}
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

        {step === 1 && (
          <form onSubmit={handleStep1CreateVm} autoComplete="off" className="space-y-4">
            <div className="space-y-1">
              <h3 className="text-sm font-semibold">Step 1: Create your cloud VM</h3>
              <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                Each account includes 1 active VM provisioned securely through the server (no Freestyle key needed on your device).
              </p>
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-mono" style={{ color: 'var(--text-secondary)' }}>
                VM Name
              </label>
              <input
                type="text"
                name="vm_slug_custom"
                autoComplete="off"
                data-lpignore="true"
                data-1p-ignore="true"
                value={vmSlug}
                onChange={(e) => setVmSlug(e.target.value)}
                placeholder="my-vm"
                required
                className="w-full px-3.5 py-2.5 min-h-[44px] text-sm font-mono rounded border outline-none"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
              />
            </div>

            {existingVms.length >= 1 && (
              <label className="flex items-start gap-2.5 text-xs p-3 rounded border cursor-pointer" style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-elevated)' }}>
                <input
                  type="checkbox"
                  checked={migrateMode}
                  onChange={(e) => setMigrateMode(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  Migration mode: temporarily allow a 2nd VM. Your previous VM will be automatically deleted after 24 hours.
                </span>
              </label>
            )}

            <div className="flex flex-col-reverse sm:flex-row gap-2 sm:justify-between pt-1">
              <button
                type="button"
                onClick={() => setStep(2)}
                className="px-4 py-2.5 min-h-[44px] text-xs font-mono rounded border"
                style={{
                  backgroundColor: 'var(--btn-sec-bg)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                Skip for now
              </button>
              <button
                type="submit"
                disabled={busy}
                className="px-5 py-2.5 min-h-[44px] text-sm font-mono font-medium rounded border disabled:opacity-50"
                style={{
                  backgroundColor: 'var(--btn-pri-bg)',
                  color: 'var(--btn-pri-text)',
                  borderColor: 'var(--btn-pri-bg)',
                }}
              >
                {busy ? 'Creating VM...' : 'Create VM & Continue'}
              </button>
            </div>
          </form>
        )}

        {step === 2 && (
          <form onSubmit={handleStep2Backblaze} autoComplete="off" className="space-y-4">
            <div className="space-y-1">
              <h3 className="text-sm font-semibold">Step 2: Connect your Backblaze B2 bucket</h3>
              <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                Your backups stay private in your own Backblaze B2 bucket. Credentials are encrypted inside your isolated storage.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="block text-xs font-mono" style={{ color: 'var(--text-secondary)' }}>
                  Label
                </label>
                <input
                  type="text"
                  name="b2_label"
                  autoComplete="off"
                  data-lpignore="true"
                  data-1p-ignore="true"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="Backblaze B2"
                  className="w-full px-3 py-2.5 min-h-[44px] text-sm font-mono rounded border outline-none"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    borderColor: 'var(--border-subtle)',
                    color: 'var(--text-primary)',
                  }}
                />
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-mono" style={{ color: 'var(--text-secondary)' }}>
                  Bucket Name
                </label>
                <input
                  type="text"
                  name="b2_bucket_name"
                  autoComplete="off"
                  data-lpignore="true"
                  data-1p-ignore="true"
                  value={bucketName}
                  onChange={(e) => setBucketName(e.target.value)}
                  placeholder="my-ragy-backup"
                  required
                  className="w-full px-3 py-2.5 min-h-[44px] text-sm font-mono rounded border outline-none"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    borderColor: 'var(--border-subtle)',
                    color: 'var(--text-primary)',
                  }}
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="block text-xs font-mono" style={{ color: 'var(--text-secondary)' }}>
                S3 Endpoint
              </label>
              <input
                type="text"
                name="b2_endpoint"
                autoComplete="off"
                data-lpignore="true"
                data-1p-ignore="true"
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                placeholder="s3.us-east-005.backblazeb2.com"
                required
                className="w-full px-3 py-2.5 min-h-[44px] text-sm font-mono rounded border outline-none"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="block text-xs font-mono" style={{ color: 'var(--text-secondary)' }}>
                  Access Key ID (keyID)
                </label>
                <input
                  type="text"
                  name="b2_access_key_id"
                  autoComplete="off"
                  spellCheck={false}
                  data-lpignore="true"
                  data-1p-ignore="true"
                  value={accessKeyId}
                  onChange={(e) => setAccessKeyId(e.target.value)}
                  required
                  className="w-full px-3 py-2.5 min-h-[44px] text-sm font-mono rounded border outline-none"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    borderColor: 'var(--border-subtle)',
                    color: 'var(--text-primary)',
                  }}
                />
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-mono" style={{ color: 'var(--text-secondary)' }}>
                  Secret Key (applicationKey)
                </label>
                <input
                  type="password"
                  name="b2_secret_application_key"
                  autoComplete="new-password"
                  spellCheck={false}
                  data-lpignore="true"
                  data-1p-ignore="true"
                  value={secretAccessKey}
                  onChange={(e) => setSecretAccessKey(e.target.value)}
                  required
                  className="w-full px-3 py-2.5 min-h-[44px] text-sm font-mono rounded border outline-none"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    borderColor: 'var(--border-subtle)',
                    color: 'var(--text-primary)',
                  }}
                />
              </div>
            </div>

            <div className="flex flex-col-reverse sm:flex-row gap-2 sm:justify-between pt-1">
              <button
                type="button"
                onClick={() => setStep(1)}
                className="px-4 py-2.5 min-h-[44px] text-xs font-mono rounded border"
                style={{
                  backgroundColor: 'var(--btn-sec-bg)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                Back
              </button>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setStep(3)}
                  className="px-4 py-2.5 min-h-[44px] text-xs font-mono rounded border"
                  style={{
                    backgroundColor: 'var(--btn-sec-bg)',
                    borderColor: 'var(--border-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  Skip
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="flex-1 sm:flex-none px-5 py-2.5 min-h-[44px] text-sm font-mono font-medium rounded border disabled:opacity-50"
                  style={{
                    backgroundColor: 'var(--btn-pri-bg)',
                    color: 'var(--btn-pri-text)',
                    borderColor: 'var(--btn-pri-bg)',
                  }}
                >
                  {busy ? 'Verifying & Saving...' : 'Verify & Continue'}
                </button>
              </div>
            </div>
          </form>
        )}

        {step === 3 && (
          <div className="space-y-4">
            <div className="space-y-1">
              <h3 className="text-sm font-semibold">Step 3: Connect your Antigravity account</h3>
              <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                No terminal or SSH required. Click below to start Google sign-in directly on VM <span className="font-mono" style={{ color: 'var(--text-primary)' }}>{activeVmSlug}</span>.
              </p>
            </div>

            {agyPhase === 'idle' && (
              <div className="space-y-3">
                <div className="space-y-1">
                  <label className="block text-xs font-mono" style={{ color: 'var(--text-secondary)' }}>
                    Account Label (optional, for switching multiple accounts later)
                  </label>
                  <input
                    type="text"
                    name="agy_account_label"
                    autoComplete="off"
                    data-lpignore="true"
                    data-1p-ignore="true"
                    value={agyLabel}
                    onChange={(e) => setAgyLabel(e.target.value)}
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
                  onClick={() => void handleStartAgyLogin()}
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

            {agyPhase === 'starting' && (
              <div
                className="p-4 rounded border text-xs font-mono text-center"
                style={{ backgroundColor: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
              >
                Starting Antigravity CLI on VM and fetching Google login link...
              </div>
            )}

            {(agyPhase === 'waiting_code' || agyPhase === 'verifying') && agyAuthUrl && (
              <form onSubmit={handleSubmitAgyCode} autoComplete="off" className="space-y-3">
                <div className="flex flex-col sm:flex-row gap-2">
                  <a
                    href={agyAuthUrl}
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
                    value={agyCode}
                    onChange={(e) => setAgyCode(e.target.value)}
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
                  disabled={agyPhase === 'verifying' || !agyCode.trim()}
                  className="w-full px-5 py-2.5 min-h-[44px] text-sm font-mono font-medium rounded border disabled:opacity-50"
                  style={{
                    backgroundColor: 'var(--btn-pri-bg)',
                    color: 'var(--btn-pri-text)',
                    borderColor: 'var(--btn-pri-bg)',
                  }}
                >
                  {agyPhase === 'verifying' ? 'Verifying Code...' : 'Verify & Connect'}
                </button>
              </form>
            )}

            {agyPhase === 'done' && (
              <div
                className="p-4 rounded border text-sm font-mono text-center"
                style={{ backgroundColor: 'var(--bg-elevated)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
              >
                Antigravity account connected successfully!
              </div>
            )}

            <div className="flex flex-col-reverse sm:flex-row gap-2 sm:justify-between pt-1">
              <button
                type="button"
                onClick={() => setStep(2)}
                className="px-4 py-2.5 min-h-[44px] text-xs font-mono rounded border"
                style={{
                  backgroundColor: 'var(--btn-sec-bg)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                Back
              </button>
              <div className="flex flex-col sm:flex-row gap-2">
                <button
                  type="button"
                  onClick={() => setStep(4)}
                  className="px-5 py-2.5 min-h-[44px] text-sm font-mono font-medium rounded border"
                  style={{
                    backgroundColor: 'var(--btn-pri-bg)',
                    color: 'var(--btn-pri-text)',
                    borderColor: 'var(--btn-pri-bg)',
                  }}
                >
                  Next: Connect Client
                </button>
              </div>
            </div>
          </div>
        )}

        {step === 4 && (
          <div className="space-y-4">
            <div className="space-y-1">
              <h3 className="text-sm font-semibold">Step 4: Connect your client device (optional)</h3>
              <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                Pair your laptop/desktop so <code className="font-mono">ragy daemon start</code> connects to this panel instead of an old Worker.
              </p>
            </div>

            <div
              className="p-3 rounded border font-mono text-xs break-all"
              style={{ backgroundColor: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
            >
              Run in terminal: <code style={{ color: 'var(--text-primary)' }}>{pairCmd}</code>
            </div>

            <form onSubmit={handleStep4Pair} autoComplete="off" className="flex gap-2">
              <input
                type="text"
                maxLength={6}
                name="wizard_pair_code"
                autoComplete="off"
                value={pairCode}
                onChange={(e) => setPairCode(e.target.value)}
                placeholder="6-digit code"
                className="flex-1 px-3.5 py-2.5 min-h-[44px] text-sm font-mono rounded border outline-none"
                style={{ backgroundColor: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
              />
              <button
                type="submit"
                disabled={busy || !pairCode.trim()}
                className="px-4 py-2.5 min-h-[44px] text-sm font-mono font-medium rounded border disabled:opacity-50"
                style={{ backgroundColor: 'var(--btn-sec-bg)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
              >
                Pair
              </button>
            </form>

            {pairStatus && (
              <div className="text-xs font-mono" style={{ color: 'var(--text-primary)' }}>
                [+] {pairStatus}
              </div>
            )}

            <div className="flex flex-col-reverse sm:flex-row gap-2 sm:justify-between pt-1">
              <button
                type="button"
                onClick={() => setStep(3)}
                className="px-4 py-2.5 min-h-[44px] text-xs font-mono rounded border"
                style={{
                  backgroundColor: 'var(--btn-sec-bg)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                Back
              </button>
              <div className="flex flex-col sm:flex-row gap-2">
                {onProvisionVm && activeVmSlug && (
                  <button
                    type="button"
                    onClick={() => {
                      onProvisionVm(activeVmSlug);
                      onClose();
                    }}
                    className="px-4 py-2.5 min-h-[44px] text-xs sm:text-sm font-mono font-medium rounded border"
                    style={{
                      backgroundColor: 'var(--btn-sec-bg)',
                      borderColor: 'var(--border-strong)',
                      color: 'var(--text-primary)',
                    }}
                  >
                    Provision VM & Finish
                  </button>
                )}
                <button
                  type="button"
                  onClick={onClose}
                  className="px-5 py-2.5 min-h-[44px] text-sm font-mono font-medium rounded border"
                  style={{
                    backgroundColor: 'var(--btn-pri-bg)',
                    color: 'var(--btn-pri-text)',
                    borderColor: 'var(--btn-pri-bg)',
                  }}
                >
                  Finish Setup
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
