import React, { useEffect, useState } from 'react';
import type {
  AgyAccountProfile,
  Device,
  GitHubAccountPublic,
  IntegrationSettings,
  JobType,
  R2BucketInput,
  R2BucketPublic,
  VmRecord,
} from '@remote-agy/core';
import { StatusDot } from './MonochromeIcons.js';

interface VmsAccountsViewProps {
  vms: VmRecord[];
  accounts: AgyAccountProfile[];
  githubAccounts: GitHubAccountPublic[];
  buckets: R2BucketPublic[];
  devices: Device[];
  onSaveVm: (vm: { slug: string; snapshot?: string; backupIntervalMin?: 30 | 60; primary?: boolean }) => Promise<unknown>;
  onDeleteVm: (id: string) => Promise<unknown>;
  onAddBucket: (input: R2BucketInput) => Promise<unknown>;
  onDeleteBucket: (id: string) => Promise<unknown>;
  onConnectR2: (isPrimary: boolean) => void;
  onApprovePair: (code: string) => Promise<unknown>;
  onRevokeDevice: (id: string) => Promise<unknown>;
  onDispatchJob: (jobType: JobType, targetId?: string, params?: Record<string, unknown>) => void;
  getSettings: () => Promise<IntegrationSettings>;
  saveSettings: (s: IntegrationSettings) => Promise<unknown>;
  getGitHubVault: () => Promise<{ configured: boolean; username?: string; updatedAt?: string }>;
  saveGitHubVault: (v: { username?: string; pat?: string; sshPrivateKey?: string; sshPublicKey?: string }) => Promise<unknown>;
  onStartGitHubOAuth: () => Promise<{
    deviceCode: string;
    userCode: string;
    verificationUri: string;
    expiresIn: number;
    interval: number;
  }>;
  onPollGitHubOAuth: (
    deviceCode: string
  ) => Promise<{ status: 'pending' | 'authorized' | 'error'; username?: string; error?: string; interval?: number }>;
  onSwitchGitHubAccount: (id: string) => Promise<unknown>;
  onRemoveGitHubAccount: (id: string) => Promise<unknown>;
  onDeleteAccount: (name: string) => Promise<unknown>;
  getCloudflareAccounts: () => Promise<{ accounts: Array<{ id: string; accountId: string; accountName?: string; updatedAt: string }> }>;
  onStartCloudflareOAuth: (redirectUri: string) => Promise<{ authUrl: string; state: string; redirectUri: string }>;
  onCompleteCloudflareOAuth: (payload: { code: string; state: string; isPrimary?: boolean; bucketName?: string }) => Promise<{
    ok: boolean;
    accountId: string;
    accountName?: string;
    bucketName: string;
    credentialsRegistered: boolean;
  }>;
}

export function VmsAccountsView({
  vms,
  accounts,
  githubAccounts,
  buckets,
  devices,
  onSaveVm,
  onDeleteVm,
  onAddBucket,
  onDeleteBucket,
  onConnectR2,
  onApprovePair,
  onRevokeDevice,
  onDispatchJob,
  getSettings,
  saveSettings,
  getGitHubVault,
  saveGitHubVault,
  onStartGitHubOAuth,
  onPollGitHubOAuth,
  onSwitchGitHubAccount,
  onRemoveGitHubAccount,
  onDeleteAccount,
  getCloudflareAccounts,
  onStartCloudflareOAuth,
  onCompleteCloudflareOAuth,
}: VmsAccountsViewProps) {
  // VM form
  const [vmSlug, setVmSlug] = useState('');
  const [vmSnapshot, setVmSnapshot] = useState('freestyle/ubuntu');
  const [vmInterval, setVmInterval] = useState<30 | 60>(30);

  // Account form
  const [newAccountName, setNewAccountName] = useState('');
  const [copiedCmd, setCopiedCmd] = useState<'vm' | 'agy' | null>(null);
  const activeVmSlug = (vms.find((v) => v.primary) ?? vms[0])?.slug || 'agy-vm';

  const copyCommand = (kind: 'vm' | 'agy', cmd: string) => {
    void navigator.clipboard?.writeText(cmd);
    setCopiedCmd(kind);
    window.setTimeout(() => {
      setCopiedCmd((prev) => (prev === kind ? null : prev));
    }, 2000);
  };

  // R2 Bucket form
  const [showAddBucket, setShowAddBucket] = useState(false);
  const [bLabel, setBLabel] = useState('');
  const [bAccountId, setBAccountId] = useState('');
  const [bEndpoint, setBEndpoint] = useState('');
  const [bBucketName, setBBucketName] = useState('');
  const [bAccessKey, setBAccessKey] = useState('');
  const [bSecretKey, setBSecretKey] = useState('');
  const [bQuota, setBQuota] = useState(9.5);
  const [cfOAuthUrl, setCfOAuthUrl] = useState<string | null>(null);
  const [cfOAuthBusy, setCfOAuthBusy] = useState(false);
  const [cfOAuthMsg, setCfOAuthMsg] = useState('');

  // Pairing & Settings
  const [pairCode, setPairCode] = useState('');
  const [pairMsg, setPairMsg] = useState('');
  const [settings, setSettings] = useState<IntegrationSettings>({
    largeFileThresholdMB: 100,
    githubConfigured: false,
  });
  const [settingsMsg, setSettingsMsg] = useState('');
  const [ghConfigured, setGhConfigured] = useState(false);
  const [ghUsername, setGhUsername] = useState('');
  const [ghPat, setGhPat] = useState('');
  const [ghSshPriv, setGhSshPriv] = useState('');
  const [ghSshPub, setGhSshPub] = useState('');
  const [ghMsg, setGhMsg] = useState('');
  const [showManualGh, setShowManualGh] = useState(false);
  const [ghOAuth, setGhOAuth] = useState<{
    deviceCode: string;
    userCode: string;
    verificationUri: string;
    interval: number;
  } | null>(null);

  useEffect(() => {
    void getSettings()
      .then(setSettings)
      .catch(() => {});
    void getGitHubVault()
      .then((res) => {
        setGhConfigured(res.configured);
        if (res.username) setGhUsername(res.username);
      })
      .catch(() => {});
  }, [getSettings, getGitHubVault]);

  useEffect(() => {
    if (!ghOAuth) return;
    let cancelled = false;
    let timer: number | undefined;

    const poll = async () => {
      if (cancelled) return;
      try {
        const res = await onPollGitHubOAuth(ghOAuth.deviceCode);
        if (cancelled) return;
        if (res.status === 'authorized') {
          setGhOAuth(null);
          setGhConfigured(true);
          if (res.username) setGhUsername(res.username);
          setGhMsg(`Connected @${res.username ?? 'github-user'}.`);
          return;
        }
        const nextDelayMs = ((res.interval ?? ghOAuth.interval) || 5) * 1000;
        timer = window.setTimeout(() => void poll(), nextDelayMs);
      } catch (err) {
        if (!cancelled) {
          setGhOAuth(null);
          setGhMsg(err instanceof Error ? err.message : 'GitHub OAuth failed');
        }
      }
    };

    timer = window.setTimeout(() => void poll(), (ghOAuth.interval || 5) * 1000);
    const handleConnectR2Click = async (isPrimary: boolean) => {
    setCfOAuthMsg('');
    setCfOAuthBusy(true);
    try {
      const existing = await getCloudflareAccounts().catch(() => ({ accounts: [] }));
      if (existing.accounts.length > 0 && isPrimary) {
        onConnectR2(isPrimary);
        setCfOAuthBusy(false);
        return;
      }
      const { authUrl } = await onStartCloudflareOAuth(`${window.location.origin}/`);
      const popup = window.open(authUrl, 'cf_oauth', 'width=640,height=740');
      if (!popup) {
        setCfOAuthUrl(authUrl);
        setCfOAuthMsg('Popup blocked — click the Cloudflare OAuth link below to authorize.');
      }

      const onMessage = async (ev: MessageEvent) => {
        if (ev.origin !== window.location.origin) return;
        const data = ev.data as { type?: string; code?: string; state?: string } | null;
        if (!data || data.type !== 'cf-oauth-callback' || !data.code || !data.state) return;
        window.removeEventListener('message', onMessage);
        setCfOAuthUrl(null);
        try {
          const res = await onCompleteCloudflareOAuth({
            code: data.code,
            state: data.state,
            isPrimary,
          });
          if (res.credentialsRegistered) {
            setCfOAuthMsg(`Connected Cloudflare Account ${res.accountId} & registered bucket '${res.bucketName}'.`);
          } else {
            setBAccountId(res.accountId);
            setBBucketName(res.bucketName);
            setBLabel(isPrimary ? 'Primary R2' : `Overflow (${res.bucketName})`);
            setShowAddBucket(true);
            setCfOAuthMsg(
              `Bucket '${res.bucketName}' created on account ${res.accountId}. Create an R2 API token in Cloudflare Dashboard and paste keys below.`
            );
          }
        } catch (err) {
          setCfOAuthMsg(err instanceof Error ? err.message : 'Cloudflare OAuth callback failed');
        } finally {
          setCfOAuthBusy(false);
        }
      };
      window.addEventListener('message', onMessage);
    } catch (err) {
      setCfOAuthBusy(false);
      setCfOAuthMsg(err instanceof Error ? err.message : 'Failed to start Cloudflare OAuth');
    }
  };

  return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [ghOAuth, onPollGitHubOAuth]);

  const handleAddVm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!vmSlug.trim()) return;
    await onSaveVm({ slug: vmSlug.trim(), snapshot: vmSnapshot.trim(), backupIntervalMin: vmInterval });
    setVmSlug('');
  };

  const handleAddBucket = async (e: React.FormEvent) => {
    e.preventDefault();
    await onAddBucket({
      label: bLabel.trim(),
      accountId: bAccountId.trim(),
      endpoint: bEndpoint.trim() || undefined,
      bucketName: bBucketName.trim(),
      accessKeyId: bAccessKey.trim(),
      secretAccessKey: bSecretKey.trim(),
      quotaLimitGB: bQuota,
      priority: buckets.length,
      isPrimary: buckets.length === 0,
      softThresholdPct: 85,
      retentionPolicy: { keepLast: 10, keepDaily: 7, keepWeekly: 4 },
    });
    setBLabel('');
    setBAccountId('');
    setBEndpoint('');
    setBBucketName('');
    setBAccessKey('');
    setBSecretKey('');
    setShowAddBucket(false);
  };

  const handlePair = async (e: React.FormEvent) => {
    e.preventDefault();
    setPairMsg('');
    try {
      await onApprovePair(pairCode.trim());
      setPairCode('');
      setPairMsg('Device paired.');
    } catch (err) {
      setPairMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    await saveSettings(settings);
    setSettingsMsg('Saved.');
  };

  const handleConnectR2Click = async (isPrimary: boolean) => {
    setCfOAuthMsg('');
    setCfOAuthBusy(true);
    try {
      const existing = await getCloudflareAccounts().catch(() => ({ accounts: [] }));
      if (existing.accounts.length > 0 && isPrimary) {
        onConnectR2(isPrimary);
        setCfOAuthBusy(false);
        return;
      }
      const { authUrl } = await onStartCloudflareOAuth(`${window.location.origin}/`);
      const popup = window.open(authUrl, 'cf_oauth', 'width=640,height=740');
      if (!popup) {
        setCfOAuthUrl(authUrl);
        setCfOAuthMsg('Popup blocked — click the Cloudflare OAuth link below to authorize.');
      }

      const onMessage = async (ev: MessageEvent) => {
        if (ev.origin !== window.location.origin) return;
        const data = ev.data as { type?: string; code?: string; state?: string } | null;
        if (!data || data.type !== 'cf-oauth-callback' || !data.code || !data.state) return;
        window.removeEventListener('message', onMessage);
        setCfOAuthUrl(null);
        try {
          const res = await onCompleteCloudflareOAuth({
            code: data.code,
            state: data.state,
            isPrimary,
          });
          if (res.credentialsRegistered) {
            setCfOAuthMsg(`Connected Cloudflare Account ${res.accountId} & registered bucket '${res.bucketName}'.`);
          } else {
            setBAccountId(res.accountId);
            setBBucketName(res.bucketName);
            setBLabel(isPrimary ? 'Primary R2' : `Overflow (${res.bucketName})`);
            setShowAddBucket(true);
            setCfOAuthMsg(
              `Bucket '${res.bucketName}' created on account ${res.accountId}. Create an R2 API token in Cloudflare Dashboard and paste keys below.`
            );
          }
        } catch (err) {
          setCfOAuthMsg(err instanceof Error ? err.message : 'Cloudflare OAuth callback failed');
        } finally {
          setCfOAuthBusy(false);
        }
      };
      window.addEventListener('message', onMessage);
    } catch (err) {
      setCfOAuthBusy(false);
      setCfOAuthMsg(err instanceof Error ? err.message : 'Failed to start Cloudflare OAuth');
    }
  };

  return (
    <div className="space-y-6">
      {/* 1. Freestyle VMs */}
      <section
        className="p-5 rounded border space-y-3"
        style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
      >
        <h2 className="text-sm font-mono uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
          Freestyle Cloud VMs
        </h2>

        <form onSubmit={handleAddVm} className="flex flex-wrap items-center gap-2">
          <input
            required
            value={vmSlug}
            onChange={(e) => setVmSlug(e.target.value)}
            placeholder="vm-slug (e.g. agy-prod)"
            className="px-3.5 py-2 text-sm font-mono rounded border"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-primary)',
            }}
          />
          <input
            value={vmSnapshot}
            onChange={(e) => setVmSnapshot(e.target.value)}
            placeholder="freestyle/ubuntu"
            className="px-3.5 py-2 text-sm font-mono rounded border"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-primary)',
            }}
          />
          <select
            value={vmInterval}
            onChange={(e) => setVmInterval(Number(e.target.value) === 60 ? 60 : 30)}
            className="px-3.5 py-2 text-sm font-mono rounded border"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-primary)',
            }}
          >
            <option value={30}>Cron: 30m</option>
            <option value={60}>Cron: 60m</option>
          </select>
          <button
            type="submit"
            className="px-3.5 py-2 text-sm font-medium rounded"
            style={{ backgroundColor: 'var(--cta-bg)', color: 'var(--cta-text)' }}
          >
            + Register VM
          </button>
        </form>

        <div className="space-y-2">
          {vms.map((vm) => {
            const daysLeft = Math.max(0, Math.ceil((Date.parse(vm.expiresAt) - Date.now()) / 86_400_000));
            const pctLeft = Math.min(100, (daysLeft / 30) * 100);
            const handleConnectR2Click = async (isPrimary: boolean) => {
    setCfOAuthMsg('');
    setCfOAuthBusy(true);
    try {
      const existing = await getCloudflareAccounts().catch(() => ({ accounts: [] }));
      if (existing.accounts.length > 0 && isPrimary) {
        onConnectR2(isPrimary);
        setCfOAuthBusy(false);
        return;
      }
      const { authUrl } = await onStartCloudflareOAuth(`${window.location.origin}/`);
      const popup = window.open(authUrl, 'cf_oauth', 'width=640,height=740');
      if (!popup) {
        setCfOAuthUrl(authUrl);
        setCfOAuthMsg('Popup blocked — click the Cloudflare OAuth link below to authorize.');
      }

      const onMessage = async (ev: MessageEvent) => {
        if (ev.origin !== window.location.origin) return;
        const data = ev.data as { type?: string; code?: string; state?: string } | null;
        if (!data || data.type !== 'cf-oauth-callback' || !data.code || !data.state) return;
        window.removeEventListener('message', onMessage);
        setCfOAuthUrl(null);
        try {
          const res = await onCompleteCloudflareOAuth({
            code: data.code,
            state: data.state,
            isPrimary,
          });
          if (res.credentialsRegistered) {
            setCfOAuthMsg(`Connected Cloudflare Account ${res.accountId} & registered bucket '${res.bucketName}'.`);
          } else {
            setBAccountId(res.accountId);
            setBBucketName(res.bucketName);
            setBLabel(isPrimary ? 'Primary R2' : `Overflow (${res.bucketName})`);
            setShowAddBucket(true);
            setCfOAuthMsg(
              `Bucket '${res.bucketName}' created on account ${res.accountId}. Create an R2 API token in Cloudflare Dashboard and paste keys below.`
            );
          }
        } catch (err) {
          setCfOAuthMsg(err instanceof Error ? err.message : 'Cloudflare OAuth callback failed');
        } finally {
          setCfOAuthBusy(false);
        }
      };
      window.addEventListener('message', onMessage);
    } catch (err) {
      setCfOAuthBusy(false);
      setCfOAuthMsg(err instanceof Error ? err.message : 'Failed to start Cloudflare OAuth');
    }
  };

  return (
              <div
                key={vm.id}
                className="p-4 rounded border space-y-2"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  borderColor: daysLeft <= 5 ? 'var(--text-secondary)' : 'var(--border-subtle)',
                  borderStyle: daysLeft <= 5 ? 'dashed' : 'solid',
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <StatusDot state={vm.status === 'online' ? 'online' : daysLeft <= 5 ? 'warning' : 'offline'} />
                    <span className="text-sm font-mono font-semibold">{vm.slug}</span>
                    {vm.primary && (
                      <span className="text-[10px] font-mono px-1.5 py-0.5 border rounded" style={{ borderColor: 'var(--border-active)' }}>
                        PRIMARY
                      </span>
                    )}
                    <span className="text-[11px] font-mono" style={{ color: 'var(--text-muted)' }}>
                      {daysLeft}d left
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onDispatchJob('provision_vm', vm.slug, { slug: vm.slug })}
                      className="px-2.5 py-1.5 text-sm font-mono rounded border"
                      style={{ backgroundColor: 'var(--btn-sec-bg)', borderColor: 'var(--btn-sec-border)', color: 'var(--btn-sec-text)' }}
                    >
                      Provision
                    </button>
                    <button
                      type="button"
                      onClick={() => onDispatchJob('fast_start_vm', vm.slug, { slug: vm.slug })}
                      className="px-2.5 py-1.5 text-sm font-mono rounded border"
                      style={{ backgroundColor: 'var(--btn-sec-bg)', borderColor: 'var(--btn-sec-border)', color: 'var(--btn-sec-text)' }}
                    >
                      Fast Start
                    </button>
                    <button
                      type="button"
                      onClick={() => onDispatchJob('backup_vm', vm.slug, { slug: vm.slug })}
                      className="px-2.5 py-1.5 text-sm font-mono rounded border"
                      style={{ backgroundColor: 'var(--btn-sec-bg)', borderColor: 'var(--btn-sec-border)', color: 'var(--btn-sec-text)' }}
                    >
                      Backup
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const newSlug = window.prompt(`Migrate '${vm.slug}' to new VM slug:`, `${vm.slug}-v2`);
                        if (newSlug && newSlug.trim()) {
                          onDispatchJob('migrate_vm', vm.slug, { oldSlug: vm.slug, newSlug: newSlug.trim() });
                        }
                      }}
                      className="px-2.5 py-1.5 text-sm font-mono rounded border"
                      style={{ backgroundColor: 'var(--btn-sec-bg)', borderColor: 'var(--btn-sec-border)', color: 'var(--btn-sec-text)' }}
                    >
                      Migrate
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        if (window.confirm(`Remove VM '${vm.slug}'?`)) void onDeleteVm(vm.id);
                      }}
                      className="px-2.5 py-1.5 text-sm font-mono rounded border"
                      style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
                    >
                      ×
                    </button>
                  </div>
                </div>

                <div className="w-full h-1 rounded overflow-hidden" style={{ backgroundColor: 'var(--bg-canvas)' }}>
                  <div className="h-full" style={{ width: `${pctLeft}%`, backgroundColor: 'var(--text-primary)' }} />
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* 2. Antigravity Pro Accounts */}
      <section
        className="p-5 rounded border space-y-3"
        style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-mono uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
            Antigravity Pro Accounts
          </h2>
          <div className="flex items-center gap-2">
            <input
              value={newAccountName}
              onChange={(e) => setNewAccountName(e.target.value)}
              placeholder="profile-name (e.g. pro2)"
              className="px-3 py-1.5 text-sm font-mono rounded border"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-primary)',
              }}
            />
            <button
              type="button"
              onClick={() => onDispatchJob('account_save', undefined, { name: newAccountName || 'default' })}
              className="px-3 py-1.5 text-sm font-mono rounded border"
              style={{ backgroundColor: 'var(--btn-sec-bg)', borderColor: 'var(--btn-sec-border)', color: 'var(--btn-sec-text)' }}
            >
              Save Current
            </button>
            <button
              type="button"
              onClick={() =>
                copyCommand(
                  'vm',
                  `npx freestyle vm exec ${activeVmSlug} -- bash -lc "rm -f ~/.gemini/antigravity-cli/antigravity-oauth-token ~/.config/antigravity/credential-user-scope ~/.gemini/oauth_creds.json ~/.gemini/google_accounts.json ~/.gemini/antigravity*/auth.json ~/.gemini/antigravity*/oauth_creds.json ~/.config/antigravity/*.json" && npx freestyle vm ssh ${activeVmSlug}`
                )
              }
              className="px-3 py-1.5 text-sm font-mono rounded border"
              style={{ backgroundColor: 'var(--btn-sec-bg)', borderColor: 'var(--btn-sec-border)', color: 'var(--btn-sec-text)' }}
            >
              {copiedCmd === 'vm' ? 'Copied!' : 'Copy VM Login'}
            </button>
            <button
              type="button"
              onClick={() => copyCommand('agy', '~/.local/bin/agy')}
              className="px-3 py-1.5 text-sm font-mono rounded border"
              style={{ backgroundColor: 'var(--btn-sec-bg)', borderColor: 'var(--btn-sec-border)', color: 'var(--btn-sec-text)' }}
            >
              {copiedCmd === 'agy' ? 'Copied!' : 'Copy agy Login'}
            </button>
          </div>
        </div>

        <div className="divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
          {accounts.length === 0 ? (
            <div className="text-sm py-2" style={{ color: 'var(--text-muted)' }}>
              No saved Antigravity profiles yet.
            </div>
          ) : (
            accounts.map((acc) => (
              <div key={acc.name} className="py-2 flex items-center justify-between text-sm">
                <div className="flex items-center gap-2">
                  <StatusDot state={acc.active ? 'online' : 'offline'} />
                  <span className="font-mono font-medium">{acc.name}</span>
                  {acc.active && (
                    <span className="text-[10px] font-mono px-1 border rounded" style={{ borderColor: 'var(--border-active)' }}>
                      ACTIVE
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onDispatchJob('account_switch', acc.name, { name: acc.name })}
                    className="px-3 py-1.5 text-sm font-mono rounded border"
                    style={{ backgroundColor: 'var(--btn-sec-bg)', borderColor: 'var(--btn-sec-border)', color: 'var(--btn-sec-text)' }}
                  >
                    Switch
                  </button>
                  <button
                    type="button"
                    title={`Delete profile ${acc.name}`}
                    onClick={() => {
                      if (window.confirm(`Delete Antigravity profile '${acc.name}'?`)) {
                        void onDeleteAccount(acc.name);
                      }
                    }}
                    className="px-2.5 py-1.5 text-sm font-mono rounded border"
                    style={{ backgroundColor: 'var(--btn-sec-bg)', borderColor: 'var(--btn-sec-border)', color: 'var(--text-muted)' }}
                  >
                    ×
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </section>

      {/* 3. Multi-Account R2 Storage Pool */}
      <section
        className="p-5 rounded border space-y-3"
        style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-mono uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
            Cloudflare R2 Storage Pool ({buckets.length})
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={cfOAuthBusy}
              onClick={() => void handleConnectR2Click(buckets.length === 0)}
              className="px-3 py-1.5 text-sm font-medium rounded disabled:opacity-50"
              style={{ backgroundColor: 'var(--cta-bg)', color: 'var(--cta-text)' }}
            >
              {cfOAuthBusy
                ? 'Authorizing Cloudflare...'
                : buckets.length === 0
                  ? '+ Connect Primary R2 Account'
                  : '+ Add Overflow R2 Account'}
            </button>
            <button
              type="button"
              onClick={() => setShowAddBucket((v) => !v)}
              className="px-3 py-1.5 text-xs font-mono rounded border"
              style={{
                backgroundColor: 'var(--btn-sec-bg)',
                borderColor: 'var(--btn-sec-border)',
                color: 'var(--btn-sec-text)',
              }}
            >
              {showAddBucket ? 'Hide Manual Form' : 'Manual S3 Credentials'}
            </button>
          </div>
        </div>

        {(cfOAuthMsg || cfOAuthUrl) && (
          <div
            className="p-3 rounded border text-xs font-mono flex flex-wrap items-center justify-between gap-2"
            style={{ backgroundColor: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
          >
            <span>{cfOAuthMsg}</span>
            {cfOAuthUrl && (
              <a
                href={cfOAuthUrl}
                target="_blank"
                rel="noreferrer"
                className="underline"
                style={{ color: 'var(--text-primary)' }}
              >
                Open Cloudflare OAuth -&gt;
              </a>
            )}
          </div>
        )}

        {showAddBucket && (
          <form onSubmit={handleAddBucket} className="p-4 rounded border grid grid-cols-1 sm:grid-cols-2 gap-2.5" style={{ borderColor: 'var(--border-active)', backgroundColor: 'var(--bg-elevated)' }}>
            <input required value={bLabel} onChange={(e) => setBLabel(e.target.value)} placeholder="Label (e.g. Account 2 Overflow)" className="px-3.5 py-2 text-sm font-mono rounded border" style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }} />
            <input required={!bEndpoint.trim()} value={bAccountId} onChange={(e) => setBAccountId(e.target.value)} placeholder={bEndpoint.trim() ? 'Cloudflare Account ID (optional for custom S3)' : 'Cloudflare Account ID'} className="px-3.5 py-2 text-sm font-mono rounded border" style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }} />
            <input type="url" value={bEndpoint} onChange={(e) => setBEndpoint(e.target.value)} placeholder="https://s3.us-west-004.backblazeb2.com (leave empty for R2)" className="px-3.5 py-2 text-sm font-mono rounded border sm:col-span-2" style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }} />
            <input required value={bBucketName} onChange={(e) => setBBucketName(e.target.value)} placeholder="R2 Bucket Name" className="px-3.5 py-2 text-sm font-mono rounded border" style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }} />
            <input required type="number" step="0.5" value={bQuota} onChange={(e) => setBQuota(Number(e.target.value))} placeholder="Quota GB (9.5)" className="px-3.5 py-2 text-sm font-mono rounded border" style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }} />
            <input required value={bAccessKey} onChange={(e) => setBAccessKey(e.target.value)} placeholder="R2 Access Key ID" className="px-3.5 py-2 text-sm font-mono rounded border" style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }} />
            <input required type="password" value={bSecretKey} onChange={(e) => setBSecretKey(e.target.value)} placeholder="R2 Secret Access Key" className="px-3.5 py-2 text-sm font-mono rounded border" style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }} />
            <div className="sm:col-span-2 flex flex-wrap items-center justify-between gap-2">
              <a
                href="https://dash.cloudflare.com/?to=/:account/r2/api-tokens"
                target="_blank"
                rel="noreferrer"
                className="text-xs font-mono underline"
                style={{ color: 'var(--text-secondary)' }}
              >
                Create R2 API Token in Cloudflare Dashboard -&gt;
              </a>
              <button type="submit" className="px-3.5 py-2 text-sm font-medium rounded" style={{ backgroundColor: 'var(--cta-bg)', color: 'var(--cta-text)' }}>
                Save Encrypted Bucket
              </button>
            </div>
          </form>
        )}

        <div className="space-y-2">
          {buckets.map((b) => (
            <div
              key={b.id}
              className="p-2.5 rounded border flex flex-wrap items-center justify-between gap-2 text-sm"
              style={{ backgroundColor: 'var(--bg-elevated)', borderColor: 'var(--border-subtle)' }}
            >
              <div>
                <div className="font-medium">
                  {b.label}{' '}
                  {b.isPrimary && <span className="font-mono text-[10px] px-1 border rounded" style={{ borderColor: 'var(--border-active)' }}>PRIMARY</span>}
                </div>
                <div className="font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  s3:{b.bucketName} • {(b.usedBytes / 1024 ** 3).toFixed(2)}/{b.quotaLimitGB} GB
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onDispatchJob('storage_prune', b.id)}
                  className="px-2.5 py-1.5 text-sm font-mono rounded border"
                  style={{ backgroundColor: 'var(--btn-sec-bg)', borderColor: 'var(--btn-sec-border)', color: 'var(--btn-sec-text)' }}
                >
                  Prune Old Snapshots
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (window.confirm(`Remove bucket '${b.label}'?`)) void onDeleteBucket(b.id);
                  }}
                  className="px-2.5 py-1.5 text-sm font-mono rounded border"
                  style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
                >
                  ×
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* 4. Security, Pairing & Telegram Alerts */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <section
          className="p-5 rounded border space-y-3"
          style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-mono uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
              GitHub Accounts ({githubAccounts.length || (ghConfigured ? 1 : 0)})
            </h2>
            <button
              type="button"
              disabled={Boolean(ghOAuth)}
              onClick={async () => {
                setGhMsg('');
                try {
                  const res = await onStartGitHubOAuth();
                  setGhOAuth({
                    deviceCode: res.deviceCode,
                    userCode: res.userCode,
                    verificationUri: res.verificationUri,
                    interval: res.interval,
                  });
                } catch (err) {
                  const msg = err instanceof Error ? err.message : 'Failed to start GitHub OAuth';
                  const isRateLimited =
                    (typeof err === 'object' && err !== null && 'status' in err && (err as { status?: number }).status === 429) ||
                    msg.includes('429');
                  if (isRateLimited) {
                    setShowManualGh(true);
                    setGhMsg(
                      'GitHub rate-limited Cloudflare Worker shared IP (429). Paste a Fine-Grained PAT or SSH key below.'
                    );
                  } else {
                    setGhMsg(msg);
                  }
                }
              }}
              className="px-3 py-1.5 text-sm font-medium rounded disabled:opacity-50"
              style={{ backgroundColor: 'var(--cta-bg)', color: 'var(--cta-text)' }}
            >
              + Connect GitHub Account
            </button>
          </div>

          {ghOAuth && (
            <div
              className="p-4 rounded border space-y-2.5"
              style={{ backgroundColor: 'var(--bg-elevated)', borderColor: 'var(--border-active)' }}
            >
              <div className="flex items-center justify-between">
                <span className="text-xs font-mono uppercase" style={{ color: 'var(--text-secondary)' }}>
                  Authorize on GitHub
                </span>
                <button
                  type="button"
                  onClick={() => setGhOAuth(null)}
                  className="text-xs font-mono underline"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Cancel
                </button>
              </div>
              <div className="text-xl font-mono font-semibold tracking-widest select-all">
                {ghOAuth.userCode}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <a
                  href={ghOAuth.verificationUri}
                  target="_blank"
                  rel="noreferrer"
                  className="px-3 py-1.5 text-xs font-mono rounded border"
                  style={{
                    backgroundColor: 'var(--btn-pri-bg)',
                    color: 'var(--btn-pri-text)',
                    borderColor: 'var(--btn-pri-bg)',
                  }}
                >
                  Open {ghOAuth.verificationUri} -&gt;
                </a>
                <span className="text-xs font-mono" style={{ color: 'var(--text-muted)' }}>
                  Waiting for authorization...
                </span>
              </div>
            </div>
          )}

          {githubAccounts.length > 0 && (
            <div className="space-y-1.5">
              {githubAccounts.map((acc) => (
                <div
                  key={acc.id}
                  className="p-2.5 rounded border flex items-center justify-between gap-2"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    borderColor: acc.active ? 'var(--border-active)' : 'var(--border-subtle)',
                  }}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <StatusDot state={acc.active ? 'online' : 'offline'} />
                    <span className="text-sm font-mono truncate">@{acc.username}</span>
                    {acc.active && (
                      <span className="text-[11px] font-mono" style={{ color: 'var(--text-secondary)' }}>
                        [ACTIVE]
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {!acc.active && (
                      <button
                        type="button"
                        onClick={() => void onSwitchGitHubAccount(acc.id)}
                        className="px-2.5 py-1 text-xs font-mono rounded border"
                        style={{
                          backgroundColor: 'var(--btn-sec-bg)',
                          borderColor: 'var(--btn-sec-border)',
                          color: 'var(--btn-sec-text)',
                        }}
                      >
                        Switch
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void onRemoveGitHubAccount(acc.id)}
                      className="px-2 py-1 text-xs font-mono rounded border"
                      style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }}
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {ghMsg && (
            <div className="text-xs font-mono" style={{ color: 'var(--text-secondary)' }}>
              {ghMsg}
            </div>
          )}

          <div>
            <button
              type="button"
              onClick={() => setShowManualGh((v) => !v)}
              className="text-xs font-mono underline"
              style={{ color: 'var(--text-muted)' }}
            >
              {showManualGh ? 'Hide Advanced / Manual Token' : 'Advanced / Manual Token'}
            </button>
          </div>

          {showManualGh && (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                await saveGitHubVault({
                  username: ghUsername.trim() || undefined,
                  pat: ghPat.trim() || undefined,
                  sshPrivateKey: ghSshPriv.trim() || undefined,
                  sshPublicKey: ghSshPub.trim() || undefined,
                });
                setGhConfigured(true);
                setGhPat('');
                setGhSshPriv('');
                setGhMsg('Encrypted & saved.');
              }}
              className="space-y-2 pt-1"
            >
              <input
                value={ghUsername}
                onChange={(e) => setGhUsername(e.target.value)}
                placeholder="GitHub Username"
                className="w-full px-3.5 py-2 text-sm font-mono rounded border"
                style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
              />
              <input
                type="password"
                value={ghPat}
                onChange={(e) => setGhPat(e.target.value)}
                placeholder="Fine-Grained PAT (ghp_... / github_pat_...)"
                className="w-full px-3.5 py-2 text-sm font-mono rounded border"
                style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
              />
              <textarea
                rows={2}
                value={ghSshPriv}
                onChange={(e) => setGhSshPriv(e.target.value)}
                placeholder="SSH Private Key (ed25519, optional)"
                className="w-full px-3.5 py-2 text-sm font-mono rounded border resize-none"
                style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
              />
              <input
                value={ghSshPub}
                onChange={(e) => setGhSshPub(e.target.value)}
                placeholder="SSH Public Key (optional)"
                className="w-full px-3.5 py-2 text-sm font-mono rounded border"
                style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
              />
              <div className="flex justify-end">
                <button
                  type="submit"
                  className="px-3.5 py-2 text-sm font-medium rounded"
                  style={{ backgroundColor: 'var(--cta-bg)', color: 'var(--cta-text)' }}
                >
                  Save Manual Credentials
                </button>
              </div>
            </form>
          )}
        </section>

        <section
          className="p-5 rounded border space-y-3"
          style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
        >
          <h2 className="text-sm font-mono uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
            Paired Devices
          </h2>
          <form onSubmit={handlePair} className="flex items-center gap-2">
            <input
              required
              maxLength={6}
              value={pairCode}
              onChange={(e) => setPairCode(e.target.value)}
              placeholder="6-digit code from `ragy pair`"
              className="px-3.5 py-2 text-sm font-mono rounded border flex-1"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
            />
            <button type="submit" className="px-3.5 py-2 text-sm font-medium rounded" style={{ backgroundColor: 'var(--cta-bg)', color: 'var(--cta-text)' }}>
              Pair
            </button>
          </form>
          {pairMsg && <div className="text-sm font-mono">{pairMsg}</div>}
          <div className="divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
            {devices.map((d) => (
              <div key={d.id} className="py-2 flex items-center justify-between text-sm">
                <span className="font-mono truncate">{d.name} ({d.role})</span>
                <button
                  type="button"
                  onClick={() => void onRevokeDevice(d.id)}
                  className="px-2 py-0.5 text-sm font-mono rounded border"
                  style={{ borderColor: 'var(--border-subtle)', color: 'var(--text-secondary)' }}
                >
                  Revoke
                </button>
              </div>
            ))}
          </div>
        </section>

        <section
          className="p-5 rounded border space-y-3 md:col-span-2"
          style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
        >
          <h2 className="text-sm font-mono uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
            Notifications & Guards
          </h2>
          <form onSubmit={handleSaveSettings} className="space-y-2">
            <input
              value={settings.telegramBotToken || ''}
              onChange={(e) => setSettings({ ...settings, telegramBotToken: e.target.value })}
              placeholder="Telegram Bot Token (optional)"
              className="w-full px-3.5 py-2 text-sm font-mono rounded border"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
            />
            <input
              value={settings.telegramChatId || ''}
              onChange={(e) => setSettings({ ...settings, telegramChatId: e.target.value })}
              placeholder="Telegram Chat ID (optional)"
              className="w-full px-3.5 py-2 text-sm font-mono rounded border"
              style={{ backgroundColor: 'var(--bg-canvas)', borderColor: 'var(--border-subtle)', color: 'var(--text-primary)' }}
            />
            <div className="flex items-center justify-between">
              <span className="text-sm font-mono" style={{ color: 'var(--text-secondary)' }}>{settingsMsg}</span>
              <button type="submit" className="px-3.5 py-2 text-sm font-medium rounded" style={{ backgroundColor: 'var(--cta-bg)', color: 'var(--cta-text)' }}>
                Save Settings
              </button>
            </div>
          </form>
        </section>
      </div>
    </div>
  );
}
