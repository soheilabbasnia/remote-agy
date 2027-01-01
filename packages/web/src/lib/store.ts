import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AgyAccountProfile,
  AlertRecord,
  Device,
  EnvFileBlobMetadata,
  GitHubAccountPublic,
  IntegrationSettings,
  JobRecord,
  JobType,
  LogStreamLine,
  Project,
  R2BucketInput,
  R2BucketPublic,
  SnapshotRecord,
  TelegramBotConfigPublic,
  TelegramContentItem,
  UiToWorkerMessage,
  VmRecord,
  WorkerToUiMessage,
} from '@remote-agy/core';
import { apiFetch, getWsUrl } from './api.js';

export interface FsEntry {
  name: string;
  path: string;
  isDir: boolean;
  isGit: boolean;
  envFiles?: string[];
}

export interface ControlPlaneState {
  connected: boolean;
  devices: Device[];
  vms: VmRecord[];
  projects: Project[];
  buckets: R2BucketPublic[];
  accounts: AgyAccountProfile[];
  githubAccounts: GitHubAccountPublic[];
  snapshots: SnapshotRecord[];
  jobs: JobRecord[];
  alerts: AlertRecord[];
  logs: LogStreamLine[];
  telegramConfig: TelegramBotConfigPublic | null;
  telegramItems: TelegramContentItem[];
  oauthBanner: { jobId: string; profileName: string; url: string } | null;
  fsList: { path: string; entries: FsEntry[]; error?: string } | null;
  fsPick: { entries: FsEntry[]; error?: string } | null;
}

export function useControlPlane(enabled = true) {
  const wsRef = useRef<WebSocket | null>(null);
  const [state, setState] = useState<ControlPlaneState>({
    connected: false,
    devices: [],
    vms: [],
    projects: [],
    buckets: [],
    accounts: [],
    githubAccounts: [],
    snapshots: [],
    jobs: [],
    alerts: [],
    logs: [],
    telegramConfig: null,
    telegramItems: [],
    oauthBanner: null,
    fsList: null,
    fsPick: null,
  });

  const sendWs = useCallback((msg: UiToWorkerMessage) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(msg));
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      wsRef.current?.close();
      wsRef.current = null;
      setState((s) => (s.connected ? { ...s, connected: false } : s));
      return;
    }

    let closed = false;
    let timer: number | undefined;

    const connect = () => {
      if (closed) return;
      const ws = new WebSocket(getWsUrl());
      wsRef.current = ws;

      ws.onopen = () => {
        setState((s) => ({ ...s, connected: true }));
        ws.send(JSON.stringify({ type: 'ui:subscribe' } satisfies UiToWorkerMessage));
      };

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as WorkerToUiMessage;
          switch (msg.type) {
            case 'state:snapshot':
              setState((s) => ({
                ...s,
                devices: msg.devices,
                vms: msg.vms,
                projects: msg.projects,
                buckets: msg.buckets,
                accounts: msg.accounts,
                githubAccounts: msg.githubAccounts ?? [],
                snapshots: msg.snapshots,
                jobs: msg.jobs,
                alerts: msg.alerts,
                telegramConfig: msg.telegramConfig ?? s.telegramConfig,
                telegramItems: msg.telegramItems ?? s.telegramItems,
              }));
              break;
            case 'event:job_log':
              setState((s) => ({
                ...s,
                logs: [...s.logs.slice(-499), msg.log],
              }));
              break;
            case 'event:job_update':
              setState((s) => {
                const exists = s.jobs.some((j) => j.id === msg.job.id);
                const jobs = exists
                  ? s.jobs.map((j) => (j.id === msg.job.id ? msg.job : j))
                  : [msg.job, ...s.jobs];
                return { ...s, jobs };
              });
              break;
            case 'event:device_update':
              setState((s) => {
                const exists = s.devices.some((d) => d.id === msg.device.id);
                const devices = exists
                  ? s.devices.map((d) => (d.id === msg.device.id ? msg.device : d))
                  : [msg.device, ...s.devices];
                return { ...s, devices };
              });
              break;
            case 'event:alert':
              setState((s) => ({ ...s, alerts: [msg.alert, ...s.alerts] }));
              break;
            case 'event:oauth_url':
              setState((s) => ({
                ...s,
                oauthBanner: { jobId: msg.jobId, profileName: msg.profileName, url: msg.url },
              }));
              break;
            case 'event:fs_list_result':
              setState((s) => ({
                ...s,
                fsList: { path: msg.path, entries: msg.entries, error: msg.error },
              }));
              break;
            case 'event:fs_pick_result':
              setState((s) => ({
                ...s,
                fsPick: { entries: msg.entries, error: msg.error },
              }));
              break;
          }
        } catch {
          // Ignore malformed frame
        }
      };

      ws.onclose = () => {
        setState((s) => ({ ...s, connected: false }));
        if (!closed) {
          timer = window.setTimeout(connect, 2500);
        }
      };
    };

    connect();
    return () => {
      closed = true;
      if (timer) clearTimeout(timer);
      wsRef.current?.close();
    };
  }, [enabled]);

  const dispatchJob = useCallback(
    async (opts: {
      jobType: JobType;
      targetId?: string;
      deviceId?: string;
      dryRun?: boolean;
      force?: boolean;
      params?: Record<string, unknown>;
    }) => {
      return apiFetch<{ ok: boolean; job?: JobRecord; error?: string }>('/api/jobs', {
        method: 'POST',
        body: JSON.stringify(opts),
      });
    },
    []
  );

  const cancelJob = useCallback(
    (jobId: string) => {
      sendWs({ type: 'ui:cancel_job', jobId });
    },
    [sendWs]
  );

  const clearLogs = useCallback(() => {
    setState((s) => ({ ...s, logs: [] }));
  }, []);

  const browseAgentFs = useCallback(
    (deviceId: string, dirPath: string) => {
      sendWs({
        type: 'ui:fs_list',
        requestId: String(Date.now()),
        deviceId,
        path: dirPath,
      });
    },
    [sendWs]
  );

  const pickAgentFs = useCallback(
    (deviceId: string) => {
      setState((s) => ({ ...s, fsPick: null }));
      sendWs({
        type: 'ui:fs_pick',
        requestId: String(Date.now()),
        deviceId,
      });
    },
    [sendWs]
  );

  const clearFsPick = useCallback(() => {
    setState((s) => ({ ...s, fsPick: null }));
  }, []);

  return {
    state,
    dispatchJob,
    cancelJob,
    clearLogs,
    browseAgentFs,
    pickAgentFs,
    clearFsPick,
    clearOAuthBanner: () => setState((s) => ({ ...s, oauthBanner: null })),
    addBucket: (input: R2BucketInput) =>
      apiFetch<{ ok: boolean; id: string }>('/api/buckets', { method: 'POST', body: JSON.stringify(input) }),
    deleteBucket: (id: string) => apiFetch('/api/buckets/' + id, { method: 'DELETE' }),
    addProject: (input: { localPath: string; vmPath?: string; name?: string; bucketId?: string; type?: 'git' | 'folder'; envFiles?: string[] }) =>
      apiFetch('/api/projects', { method: 'POST', body: JSON.stringify(input) }),
    updateProjectBucket: (id: string, bucketId: string) =>
      apiFetch('/api/projects/' + id, { method: 'PATCH', body: JSON.stringify({ bucketId }) }),
    deleteProject: (id: string) => apiFetch('/api/projects/' + id, { method: 'DELETE' }),
    getEnvBlobs: (projectId: string) => apiFetch<{ blobs: EnvFileBlobMetadata[] }>('/api/env/' + projectId),
    putEnvBlob: (projectId: string, blob: Omit<EnvFileBlobMetadata, 'projectId'>) =>
      apiFetch('/api/env/' + projectId, { method: 'PUT', body: JSON.stringify(blob) }),
    approvePair: (code: string) =>
      apiFetch('/api/pair/approve', { method: 'POST', body: JSON.stringify({ code }) }),
    revokeDevice: (id: string) => apiFetch(`/api/devices/${id}/revoke`, { method: 'POST' }),
    saveVm: (vm: { slug: string; snapshot?: string; backupIntervalMin?: 30 | 60 | 180; primary?: boolean }) =>
      apiFetch('/api/vms', { method: 'POST', body: JSON.stringify(vm) }),
    deleteVm: (id: string) => apiFetch('/api/vms/' + id, { method: 'DELETE' }),
    dismissAlert: (id: string) => apiFetch(`/api/alerts/${id}/dismiss`, { method: 'POST' }),
    getSettings: () => apiFetch<IntegrationSettings>('/api/settings'),
    saveSettings: (settings: IntegrationSettings) =>
      apiFetch('/api/settings', { method: 'PUT', body: JSON.stringify(settings) }),
    getGitHubVault: () =>
      apiFetch<{ configured: boolean; username?: string; updatedAt?: string }>('/api/github-vault'),
    saveGitHubVault: (vault: {
      username?: string;
      pat?: string;
      sshPrivateKey?: string;
      sshPublicKey?: string;
    }) => apiFetch('/api/github-vault', { method: 'PUT', body: JSON.stringify(vault) }),
    startGitHubOAuth: () =>
      apiFetch<{
        deviceCode: string;
        userCode: string;
        verificationUri: string;
        expiresIn: number;
        interval: number;
      }>('/api/github/oauth/start', { method: 'POST' }),
    pollGitHubOAuth: (deviceCode: string) =>
      apiFetch<{ status: 'pending' | 'authorized' | 'error'; username?: string; error?: string; interval?: number }>(
        '/api/github/oauth/poll',
        { method: 'POST', body: JSON.stringify({ deviceCode }) }
      ),
    switchGitHubAccount: (id: string) =>
      apiFetch(`/api/github/accounts/${encodeURIComponent(id)}/switch`, { method: 'POST' }),
    removeGitHubAccount: (id: string) =>
      apiFetch(`/api/github/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    deleteAccount: (name: string) =>
      apiFetch(`/api/accounts/${encodeURIComponent(name)}`, { method: 'DELETE' }),
    getCloudflareAccounts: () =>
      apiFetch<{ accounts: Array<{ id: string; accountId: string; accountName?: string; updatedAt: string }> }>(
        '/api/cloudflare/accounts'
      ),
    startCloudflareOAuth: (redirectUri: string) =>
      apiFetch<{ authUrl: string; state: string; redirectUri: string }>(
        `/api/cloudflare/oauth/start?redirect_uri=${encodeURIComponent(redirectUri)}`
      ),
    completeCloudflareOAuth: (payload: { code: string; state: string; isPrimary?: boolean; bucketName?: string }) =>
      apiFetch<{
        ok: boolean;
        accountId: string;
        accountName?: string;
        bucketName: string;
        credentialsRegistered: boolean;
      }>('/api/cloudflare/oauth/callback', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    saveTelegramConfig: (payload: {
      botToken?: string;
      enabled?: boolean;
      folderName?: string;
      targetDeviceId?: string | null;
    }) =>
      apiFetch<{ ok: boolean; config: TelegramBotConfigPublic }>('/api/telegram/config', {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
    disconnectTelegramBot: () => apiFetch('/api/telegram/config', { method: 'DELETE' }),
    addTelegramAllowedId: (id: string, label?: string) =>
      apiFetch('/api/telegram/allowed-ids', {
        method: 'POST',
        body: JSON.stringify({ id, label }),
      }),
    removeTelegramAllowedId: (id: string) =>
      apiFetch(`/api/telegram/allowed-ids/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    retryTelegramItem: (id: string) =>
      apiFetch<{ ok: boolean; dispatched: boolean }>(`/api/telegram/items/${encodeURIComponent(id)}/retry`, {
        method: 'POST',
      }),
    deleteTelegramItem: (id: string) =>
      apiFetch(`/api/telegram/items/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    clearTelegramItems: () => apiFetch('/api/telegram/items', { method: 'DELETE' }),
  };
}
