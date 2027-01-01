import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  AgentToWorkerMessage,
  formatErrorMessage,
  JobType,
  Project,
  R2BucketCredentials,
  RagyError,
  SlugSchema,
  WorkerToAgentMessageSchema,
} from '@remote-agy/core';
import WebSocket from 'ws';
import {
  addAgyAccountInteractive,
  deleteAgyProfile,
  getActiveProfileName,
  listAgyProfiles,
  restoreAgyProfileFromBundle,
  saveAgyProfile,
  switchAgyProfile,
  restartAgyTmux,
} from './auth-vault.js';
import {
  ensureRagyDirs,
  getSocketPath,
  readDeviceIdentity,
  readLocalConfig,
  withFileLock,
  writeLocalConfig,
} from './config.js';
import { discoverEnvFiles, sealEnvFile, syncProjectEnvFiles, unsealEnvBlob, writeRestoredEnvFile } from './env-vault.js';
import { commandExists, execCmd } from './exec.js';
import { pullGeminiState, pushGeminiState, syncGeminiWithVm } from './gemini-sync.js';
import { syncFolderProject, syncGitProject } from './git-sync.js';
import { buildExpandedPath, resolveFreestyleBinary } from './prereqs.js';
import { resolveBucket } from './r2-router.js';
import { resticBucketRawStats, resticForgetPrune, resticListSnapshots } from './restic.js';
import { connectR2Account } from './setup.js';
import { createTelSubdir, listTelSubdirs, saveTelegramItemToDisk } from './telegram-receiver.js';
import { pullVmPackages, pushVmPackages } from './vm-packages.js';
import { provisionFreestyleVm, resolvePrimaryVmSlug } from './vm-provisioner.js';

export interface DaemonOptions {
  onLog?: (line: string) => void;
}

export class RagyDaemon {
  private ws: WebSocket | null = null;
  private ipcServer: net.Server | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private backoffMs = 1000;
  private stopped = false;
  private activeJobs = new Map<string, AbortController>();

  constructor(private readonly opts: DaemonOptions = {}) {}

  private log(msg: string) {
    this.opts.onLog?.(msg);
  }

  async start(): Promise<void> {
    await ensureRagyDirs();
    await this.startIpcServer();
    await this.connectWorker();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    for (const ctrl of this.activeJobs.values()) {
      ctrl.abort();
    }
    this.activeJobs.clear();
    this.ws?.close();
    this.ipcServer?.close();
    await fs.rm(getSocketPath(), { force: true }).catch(() => {});
  }

  private sendWs(msg: AgentToWorkerMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private async startIpcServer(): Promise<void> {
    const sockPath = getSocketPath();
    await fs.rm(sockPath, { force: true }).catch(() => {});

    this.ipcServer = net.createServer((socket) => {
      let buf = '';
      socket.on('data', async (chunk) => {
        buf += chunk.toString('utf8');
        const idx = buf.indexOf('\n');
        if (idx === -1) return;
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        try {
          const req = JSON.parse(line) as { cmd: string; params?: Record<string, unknown> };
          if (req.cmd === 'status') {
            socket.write(
              JSON.stringify({
                ok: true,
                wsConnected: this.ws?.readyState === WebSocket.OPEN,
                activeJobs: Array.from(this.activeJobs.keys()),
              }) + '\n'
            );
          } else if (req.cmd === 'dispatch' && req.params) {
            const jobId = `cli_${Date.now()}`;
            const p = req.params as {
              jobType: JobType;
              targetId?: string;
              dryRun?: boolean;
              force?: boolean;
              params?: Record<string, unknown>;
            };
            const cfg = await readLocalConfig();
            socket.write(JSON.stringify({ ok: true, jobId }) + '\n');
            void this.runJob({
              jobId,
              jobType: p.jobType,
              targetId: p.targetId,
              dryRun: Boolean(p.dryRun),
              force: Boolean(p.force),
              params: p.params ?? {},
              buckets: cfg.cachedBuckets,
            });
          } else if (req.cmd === 'stop') {
            socket.write(JSON.stringify({ ok: true }) + '\n');
            await this.stop();
            process.exit(0);
          } else {
            socket.write(JSON.stringify({ ok: false, error: 'Unknown IPC command' }) + '\n');
          }
        } catch (err) {
          socket.write(JSON.stringify({ ok: false, error: String(err) }) + '\n');
        }
      });
    });

    await new Promise<void>((resolve) => {
      this.ipcServer!.listen(sockPath, () => resolve());
    });
    await fs.chmod(sockPath, 0o600).catch(() => {});
    this.log(`IPC listening on ${sockPath}`);
  }

  private async connectWorker(): Promise<void> {
    if (this.stopped) return;
    const identity = await readDeviceIdentity();
    if (!identity) {
      this.log('Device not paired yet. Waiting for `ragy pair`...');
      this.scheduleReconnect();
      return;
    }

    const wsUrl = identity.workerUrl.replace(/^http/, 'ws').replace(/\/$/, '') + '/ws?role=agent';
    this.log(`Connecting to Control Plane: ${wsUrl}`);

    const ws = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${identity.deviceToken}` },
      handshakeTimeout: 10_000,
    });
    this.ws = ws;

    let opened = false;
    const connectTimer = setTimeout(() => {
      if (!opened && ws.readyState === WebSocket.CONNECTING) {
        this.log('WebSocket connection timed out after 10s; terminating and backing off.');
        ws.terminate();
      }
    }, 10_000);

    ws.on('open', async () => {
      opened = true;
      clearTimeout(connectTimer);
      this.backoffMs = 1000;
      this.log('Connected to Control Plane.');
      const activeAccount = await getActiveProfileName();
      this.sendWs({
        type: 'agent:hello',
        deviceId: identity.deviceId,
        hostname: os.hostname(),
        os: os.platform(),
        arch: os.arch(),
        activeAccount,
        version: '0.14.0',
      });

      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(async () => {
        this.sendWs({
          type: 'agent:heartbeat',
          ts: new Date().toISOString(),
          activeAccount: await getActiveProfileName(),
        });
      }, 25_000);
    });

    ws.on('message', async (raw) => {
      try {
        const parsed = WorkerToAgentMessageSchema.safeParse(JSON.parse(raw.toString('utf8')));
        if (!parsed.success) return;
        const msg = parsed.data;

        if (msg.type === 'job:cancel') {
          this.activeJobs.get(msg.jobId)?.abort();
          return;
        }

        if (msg.type === 'fs:list') {
          await this.handleFsList(msg.requestId, msg.path);
          return;
        }

        if (msg.type === 'fs:pick') {
          await this.handleFsPick(msg.requestId);
          return;
        }

        if (msg.type === 'account:delete') {
          await deleteAgyProfile(msg.name).catch(() => {});
          this.sendWs({ type: 'state:report', accounts: await listAgyProfiles() });
          return;
        }

        if (msg.type === 'telegram:deliver') {
          try {
            const { savedPath } = await saveTelegramItemToDisk(msg.item, {
              workerUrl: identity.workerUrl,
              deviceToken: identity.deviceToken,
            });
            this.log(`Saved Telegram item ${msg.item.id} -> ${savedPath}`);
            this.sendWs({
              type: 'telegram:deliver_result',
              itemId: msg.item.id,
              status: 'delivered',
              savedPath,
              deliveredAt: new Date().toISOString(),
            });
          } catch (err) {
            const errMsg = formatErrorMessage(err).message;
            this.log(`Failed to save Telegram item ${msg.item.id}: ${errMsg}`);
            this.sendWs({
              type: 'telegram:deliver_result',
              itemId: msg.item.id,
              status: 'failed',
              error: errMsg,
              deliveredAt: new Date().toISOString(),
            });
          }
          return;
        }

        if (msg.type === 'telegram:list_dirs') {
          try {
            const dirs = await listTelSubdirs(msg.folderName, msg.subpath);
            this.sendWs({
              type: 'telegram:dirs_result',
              requestId: msg.requestId,
              subpath: msg.subpath,
              dirs,
            });
          } catch (err) {
            this.sendWs({
              type: 'telegram:dirs_result',
              requestId: msg.requestId,
              subpath: msg.subpath,
              dirs: [],
              error: formatErrorMessage(err).message,
            });
          }
          return;
        }

        if (msg.type === 'telegram:mkdir') {
          try {
            const createdSubpath = await createTelSubdir(msg.folderName, msg.subpath);
            this.sendWs({
              type: 'telegram:mkdir_result',
              requestId: msg.requestId,
              subpath: createdSubpath,
              ok: true,
            });
          } catch (err) {
            this.sendWs({
              type: 'telegram:mkdir_result',
              requestId: msg.requestId,
              subpath: msg.subpath,
              ok: false,
              error: formatErrorMessage(err).message,
            });
          }
          return;
        }

        if (msg.type === 'job:start') {
          void this.runJob(msg);
        }
      } catch {
        // Ignore malformed frame
      }
    });

    ws.on('close', (code, reason) => {
      clearTimeout(connectTimer);
      const reasonStr = reason ? reason.toString('utf8') : '';
      this.log(`WebSocket closed (code=${code}${reasonStr ? `, reason=${reasonStr}` : ''})`);
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.scheduleReconnect();
    });

    ws.on('error', (err) => {
      clearTimeout(connectTimer);
      this.log(`WebSocket error: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const delay = this.backoffMs;
    this.backoffMs = Math.min(30_000, this.backoffMs * 2);
    this.reconnectTimer = setTimeout(() => {
      void this.connectWorker();
    }, delay);
  }

  private async handleFsList(requestId: string, dirPath: string): Promise<void> {
    const target = dirPath === '~' ? os.homedir() : dirPath.replace(/^~\//, `${os.homedir()}/`);
    try {
      const dirents = await fs.readdir(target, { withFileTypes: true });
      const entries = await Promise.all(
        dirents
          .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
          .sort((a, b) => a.name.localeCompare(b.name))
          .slice(0, 100)
          .map(async (d) => {
            const full = path.join(target, d.name);
            let isGit = false;
            try {
              await fs.access(path.join(full, '.git'));
              isGit = true;
            } catch {
              // not git
            }
            const envFiles = await discoverEnvFiles(full).catch(() => []);
            return { name: d.name, path: full, isDir: true, isGit, envFiles };
          })
      );
      this.sendWs({ type: 'fs:list_result', requestId, path: target, entries });
    } catch (err) {
      this.sendWs({
        type: 'fs:list_result',
        requestId,
        path: target,
        entries: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleFsPick(requestId: string): Promise<void> {
    try {
      const platform = process.platform;
      let pickedPaths: string[] = [];

      if (platform === 'linux') {
        if (await commandExists('zenity')) {
          const res = await execCmd('zenity', [
            '--file-selection',
            '--directory',
            '--multiple',
            '--separator=|',
            '--title=Select Project Folders',
          ]);
          if (res.exitCode === 0 && res.stdout.trim()) {
            pickedPaths = res.stdout.trim().split('|').map((p) => p.trim()).filter(Boolean);
          }
        } else if (await commandExists('kdialog')) {
          const res = await execCmd('kdialog', ['--getexistingdirectory', os.homedir(), '--title', 'Select Project Folder']);
          if (res.exitCode === 0 && res.stdout.trim()) {
            pickedPaths = [res.stdout.trim()];
          }
        } else {
          throw new Error('No native folder picker found (install zenity or kdialog), use the folder browser below.');
        }
      } else if (platform === 'darwin') {
        const res = await execCmd('osascript', [
          '-e',
          'set chosen to choose folder with prompt "Select Project Folders" with multiple selections allowed\nset out to ""\nrepeat with f in chosen\nset out to out & POSIX path of f & "\\n"\nend repeat\nreturn out',
        ]);
        if (res.exitCode === 0 && res.stdout.trim()) {
          pickedPaths = res.stdout.trim().split('\n').map((p) => p.replace(/\/$/, '').trim()).filter(Boolean);
        }
      } else if (platform === 'win32') {
        const psScript = [
          'Add-Type -AssemblyName System.Windows.Forms',
          '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
          '$d.Description = "Select Project Folder"',
          'if ($d.ShowDialog() -eq "OK") { Write-Output $d.SelectedPath }',
        ].join('; ');
        const res = await execCmd('powershell', ['-NoProfile', '-Command', psScript]);
        if (res.exitCode === 0 && res.stdout.trim()) {
          pickedPaths = [res.stdout.trim()];
        }
      }

      const entries = await Promise.all(
        pickedPaths.map(async (full) => {
          let isGit = false;
          try {
            await fs.access(path.join(full, '.git'));
            isGit = true;
          } catch {
            // not git
          }
          const envFiles = await discoverEnvFiles(full).catch(() => []);
          return {
            name: path.basename(full) || full,
            path: full,
            isDir: true,
            isGit,
            envFiles,
          };
        })
      );
      this.sendWs({ type: 'fs:pick_result', requestId, entries });
    } catch (err) {
      this.sendWs({
        type: 'fs:pick_result',
        requestId,
        entries: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async runJob(msg: {
    jobId: string;
    jobType: JobType;
    targetId?: string;
    dryRun: boolean;
    force: boolean;
    params: Record<string, unknown>;
    buckets: R2BucketCredentials[];
  }): Promise<void> {
    const controller = new AbortController();
    const jobStartedAt = Date.now();
    this.activeJobs.set(msg.jobId, controller);

    const onLine = (stream: 'stdout' | 'stderr' | 'system', line: string) => {
      this.sendWs({
        type: 'job:log',
        jobId: msg.jobId,
        stream,
        line,
        ts: new Date().toISOString(),
      });
    };

    try {
      await withFileLock(`job-${msg.targetId || msg.jobType}`, async () => {
        const cfg = await readLocalConfig();
        const identity = await readDeviceIdentity();
        const resticPass = cfg.resticPassword || cfg.vaultMasterKey || 'remote-agy-default';

        if (msg.buckets.length > 0) {
          cfg.cachedBuckets = msg.buckets;
          await writeLocalConfig(cfg);
        }

        const buckets = msg.buckets.length > 0 ? msg.buckets : cfg.cachedBuckets;
        const getPrimaryBucket = () => resolveBucket(buckets);

        // Fetch latest projects from Worker if online
        let projects: Project[] = cfg.cachedProjects;
        if (identity) {
          try {
            const res = await fetch(`${identity.workerUrl.replace(/\/$/, '')}/api/state`, {
              headers: { Authorization: `Bearer ${identity.deviceToken}` },
            });
            if (res.ok) {
              const state = (await res.json()) as { projects?: Project[] };
              if (state.projects) {
                projects = state.projects;
                cfg.cachedProjects = projects;
                await writeLocalConfig(cfg);
              }
            }
          } catch {
            // Use cached projects offline
          }
        }

        if (
          identity?.role === 'client' &&
          (msg.jobType === 'pull' || msg.jobType === 'env_pull' || msg.jobType === 'snapshot_restore')
        ) {
          throw new RagyError({
            code: 'ERR_INVALID_INPUT',
            message: `Job '${msg.jobType}' to client is disabled. Everything lives on the server and backup; client is push-only.`,
            remediation: 'Use `push` to send changes from client to server, or run pull/restore on the server VM.',
          });
        }

        switch (msg.jobType) {
          case 'sync_all':
          case 'push':
          case 'pull': {
            let direction: 'sync' | 'push' | 'pull' = msg.jobType === 'sync_all' ? 'sync' : msg.jobType;
            if (identity?.role === 'client' && direction === 'sync') {
              onLine('system', '[sync] Client is push-only; pushing client changes to server/backup.');
              direction = 'push';
            }
            const targetProjects = msg.targetId
              ? projects.filter((p) => p.id === msg.targetId)
              : projects;

            let cachedVmSlug: string | undefined;
            const getClientVmSlug = async () => {
              if (!cachedVmSlug) {
                cachedVmSlug = await resolvePrimaryVmSlug(undefined, cfg, identity);
              }
              return cachedVmSlug;
            };

            const protectedSet = new Set((cfg.preserveWorkspaces ?? []).map((w) => w.toLowerCase()));
            for (const p of targetProjects) {
              const projectDir = identity?.role === 'vm' ? (p.vmPath || p.localPath) : p.localPath;
              if (
                protectedSet.has(p.name.toLowerCase()) ||
                protectedSet.has(path.basename(projectDir).toLowerCase())
              ) {
                onLine('system', `[protect] Skipping protected local workspace '${p.name}' (${projectDir}).`);
                continue;
              }
              const effectiveProject = projectDir === p.localPath ? p : { ...p, localPath: projectDir };
              try {
              if (p.type === 'git') {
                if (!p.originUrl && (direction === 'push' || direction === 'sync') && identity && !msg.dryRun) {
                  const remoteRes = await execCmd('git', ['-C', projectDir, 'remote', 'get-url', 'origin']).catch(() => null);
                  const detectedUrl = remoteRes?.exitCode === 0 ? remoteRes.stdout.trim() : '';
                  if (detectedUrl) {
                    p.originUrl = detectedUrl;
                    await fetch(`${identity.workerUrl.replace(/\/$/, '')}/api/projects/${encodeURIComponent(p.id)}`, {
                      method: 'PATCH',
                      headers: {
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${identity.deviceToken}`,
                      },
                      body: JSON.stringify({ originUrl: detectedUrl }),
                    }).catch(() => {});
                    onLine('system', `[git] Auto-populated originUrl for '${p.name}': ${detectedUrl}`);
                  }
                }
                await syncGitProject({ project: effectiveProject, direction, dryRun: msg.dryRun, onLine, signal: controller.signal });
              } else if (identity?.role === 'client') {
                const vmSlug = await getClientVmSlug();
                await syncFolderProject({
                  project: effectiveProject,
                  role: 'client',
                  vmSlug,
                  freestyleApiKey: cfg.freestyleApiKey,
                  direction,
                  largeFileThresholdMB: cfg.largeFileThresholdMB,
                  dryRun: msg.dryRun,
                  force: msg.force,
                  onLine,
                  signal: controller.signal,
                });
              } else {
                const b = resolveBucket(buckets, p.bucketId);
                await syncFolderProject({
                  project: effectiveProject,
                  role: identity?.role,
                  bucket: b,
                  resticPassword: resticPass,
                  direction: direction === 'pull' ? 'pull' : 'push',
                  largeFileThresholdMB: cfg.largeFileThresholdMB,
                  dryRun: msg.dryRun,
                  force: msg.force,
                  onLine,
                  signal: controller.signal,
                });
              }

              if (identity && cfg.vaultMasterKey && !msg.dryRun) {
                await syncProjectEnvFiles({
                  project: p,
                  projectDir,
                  direction,
                  role: identity.role,
                  workerUrl: identity.workerUrl,
                  deviceToken: identity.deviceToken,
                  deviceId: identity.deviceId,
                  vaultMasterKey: cfg.vaultMasterKey,
                  onLine,
                });
              }
              } catch (err) {
                const errMsg = err instanceof Error ? err.message : String(err);
                onLine('stderr', `[!] Failed to ${direction} project '${p.name}': ${errMsg}`);
                continue;
              }
            }

            if (!msg.targetId) {
              const includeGemini = msg.params?.includeGemini;
              const pathMappings = projects
                .filter((p) => p.vmPath && p.localPath && p.vmPath !== p.localPath)
                .map((p) =>
                  identity?.role === 'vm'
                    ? { from: p.localPath, to: p.vmPath! }
                    : { from: p.vmPath!, to: p.localPath }
                );
              if (identity?.role === 'client') {
                const vmSlug = await getClientVmSlug();
                await syncGeminiWithVm({
                  vmSlug,
                  direction,
                  freestyleApiKey: cfg.freestyleApiKey,
                  preserveWorkspaces: cfg.preserveWorkspaces,
                  pathMappings,
                  dryRun: msg.dryRun,
                  onLine,
                  signal: controller.signal,
                });
              } else if (buckets.length === 0) {
                onLine('system', '[gemini] Skipping ~/.gemini Restic snapshot (no storage bucket configured yet).');
              } else if (direction === 'pull') {
                if (includeGemini === false) {
                  onLine('system', '[gemini] Keeping VM ~/.gemini intact (Server is source of truth).');
                } else {
                  await pullGeminiState({
                    bucket: getPrimaryBucket(),
                    resticPassword: resticPass,
                    dryRun: msg.dryRun,
                    preserveWorkspaces: cfg.preserveWorkspaces,
                    pathMappings,
                    onLine,
                    signal: controller.signal,
                  });
                  if (!msg.dryRun && identity?.role === 'vm') {
                    await restartAgyTmux(onLine);
                  }
                }
                if (identity?.role === 'vm') {
                  await pullVmPackages({
                    bucket: getPrimaryBucket(),
                    resticPassword: resticPass,
                    dryRun: msg.dryRun,
                    onLine,
                    signal: controller.signal,
                  });
                }
              } else {
                await pushGeminiState({
                  bucket: getPrimaryBucket(),
                  resticPassword: resticPass,
                  dryRun: msg.dryRun,
                  onLine,
                  signal: controller.signal,
                });
                if (identity?.role === 'vm') {
                  await pushVmPackages({
                    bucket: getPrimaryBucket(),
                    resticPassword: resticPass,
                    dryRun: msg.dryRun,
                    onLine,
                    signal: controller.signal,
                  });
                }
              }
            }
            break;
          }

          case 'env_push':
          case 'env_pull': {
            if (!identity || !cfg.vaultMasterKey) {
              throw new RagyError({
                code: 'ERR_CRYPTO_FAILED',
                message: 'Device must be paired and Vault Master Key configured for Env Vault sync.',
                remediation: 'Run `ragy init` and `ragy pair` first.',
              });
            }
            const targetProjects = msg.targetId
              ? projects.filter((p) => p.id === msg.targetId || p.name === msg.targetId)
              : projects;
            const protectedSet = new Set((cfg.preserveWorkspaces ?? []).map((w) => w.toLowerCase()));
            for (const p of targetProjects) {
              const projectDir = identity?.role === 'vm' ? (p.vmPath || p.localPath) : p.localPath;
              if (
                protectedSet.has(p.name.toLowerCase()) ||
                protectedSet.has(path.basename(projectDir).toLowerCase())
              ) {
                onLine('system', `[protect] Skipping Env Vault sync for protected local workspace '${p.name}'.`);
                continue;
              }
              if (msg.jobType === 'env_push') {
                const files = await discoverEnvFiles(projectDir, p.envFiles);
                for (const fn of files) {
                  onLine('system', `[env] Encrypting & pushing ${p.name}/${fn}...`);
                  if (msg.dryRun) continue;
                  const blob = await sealEnvFile({
                    projectId: p.id,
                    projectDir,
                    filename: fn,
                    vaultMasterKey: cfg.vaultMasterKey,
                    deviceId: identity.deviceId,
                  });
                  await fetch(`${identity.workerUrl.replace(/\/$/, '')}/api/env/${p.id}`, {
                    method: 'PUT',
                    headers: {
                      'Content-Type': 'application/json',
                      Authorization: `Bearer ${identity.deviceToken}`,
                    },
                    body: JSON.stringify(blob),
                  });
                }
              } else {
                const envRes = await fetch(`${identity.workerUrl.replace(/\/$/, '')}/api/env/${p.id}`, {
                  headers: { Authorization: `Bearer ${identity.deviceToken}` },
                });
                if (envRes.ok) {
                  const { blobs } = (await envRes.json()) as { blobs: Array<Parameters<typeof unsealEnvBlob>[0]> };
                  for (const b of blobs) {
                    onLine('system', `[env] Pulling & decrypting ${p.name}/${b.filename}...`);
                    if (msg.dryRun) continue;
                    const plain = await unsealEnvBlob(b, cfg.vaultMasterKey);
                    await writeRestoredEnvFile(projectDir, b.filename, plain);
                  }
                }
              }
            }
            break;
          }

          case 'storage_stats': {
            const usage: Array<{ bucketId: string; usedBytes: number }> = [];
            for (const b of buckets) {
              const usedBytes = await resticBucketRawStats(b, resticPass);
              usage.push({ bucketId: b.id, usedBytes });
              onLine('system', `[r2] ${b.label}: ${(usedBytes / 1024 ** 3).toFixed(2)} GB / ${b.quotaLimitGB} GB`);
            }
            const snaps = await resticListSnapshots(getPrimaryBucket(), resticPass);
            this.sendWs({ type: 'state:report', bucketUsage: usage, snapshots: snaps });
            break;
          }

          case 'storage_prune': {
            const targetBucket = resolveBucket(buckets, msg.targetId);
            await resticForgetPrune(targetBucket, resticPass, '', onLine);
            const usedBytes = await resticBucketRawStats(targetBucket, resticPass);
            this.sendWs({ type: 'state:report', bucketUsage: [{ bucketId: targetBucket.id, usedBytes }] });
            break;
          }

          case 'snapshot_restore': {
            const pathMappings = projects
              .filter((p) => p.vmPath && p.localPath && p.vmPath !== p.localPath)
              .map((p) =>
                identity?.role === 'vm'
                  ? { from: p.localPath, to: p.vmPath! }
                  : { from: p.vmPath!, to: p.localPath }
              );
            await pullGeminiState({
              bucket: getPrimaryBucket(),
              resticPassword: resticPass,
              snapshotId: msg.targetId,
              dryRun: msg.dryRun,
              preserveWorkspaces: cfg.preserveWorkspaces,
              pathMappings,
              onLine,
              signal: controller.signal,
            });
            break;
          }

          case 'r2_connect': {
            if (!identity) {
              throw new RagyError({
                code: 'ERR_AUTH_UNAUTHORIZED',
                message: 'Device must be paired before connecting an R2 account.',
                remediation: 'Run `ragy setup` or `ragy pair` first.',
              });
            }
            const isPrimary = buckets.length === 0 || Boolean(msg.params.isPrimary);
            const bucketName = typeof msg.params.bucketName === 'string' && msg.params.bucketName
              ? msg.params.bucketName
              : isPrimary
                ? 'ragy-primary'
                : `ragy-overflow-${buckets.length + 1}`;
            const result = await connectR2Account({
              bucketName,
              label: typeof msg.params.label === 'string' ? msg.params.label : undefined,
              isPrimary,
              priority: buckets.length,
              workerUrl: identity.workerUrl,
              deviceToken: identity.deviceToken,
              onLog: (m) => onLine('system', m),
            });
            if (!result.credentialsRegistered) {
              throw new Error(
                `R2 bucket '${result.bucketName}' created, but automatic S3 token creation was blocked by OAuth scope. Create an R2 API token at https://dash.cloudflare.com/${result.accountId}/r2/api-tokens and save it under Manual S3 Credentials.`
              );
            }
            const credsRes = await fetch(`${identity.workerUrl.replace(/\/$/, '')}/api/buckets/credentials`, {
              headers: { Authorization: `Bearer ${identity.deviceToken}` },
            });
            if (credsRes.ok) {
              const credsData = (await credsRes.json()) as { buckets?: R2BucketCredentials[] };
              if (credsData.buckets) {
                cfg.cachedBuckets = credsData.buckets;
                await writeLocalConfig(cfg);
              }
            }
            break;
          }

          case 'restart_agy': {
            onLine('system', 'Restarting agy remote-control tmux session...');
            await restartAgyTmux(onLine);
            break;
          }

          case 'account_save': {
            const name = String(msg.params.name || 'default');
            const saved = await saveAgyProfile(name, cfg.vaultMasterKey);
            await restartAgyTmux(onLine);
            if (identity) {
              await fetch(`${identity.workerUrl.replace(/\/$/, '')}/api/accounts/${encodeURIComponent(name)}`, {
                method: 'PUT',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${identity.deviceToken}`,
                },
                body: JSON.stringify({
                  active: true,
                  fileCount: saved.profile.fileCount,
                  encryptedBundle: saved.encryptedBundle,
                }),
              }).catch(() => {});
            }
            this.sendWs({ type: 'agent:heartbeat', ts: new Date().toISOString(), activeAccount: name });
            this.sendWs({ type: 'state:report', accounts: await listAgyProfiles() });
            break;
          }

          case 'account_switch': {
            if (identity?.role === 'client') {
              throw new RagyError({
                code: 'ERR_INVALID_INPUT',
                message: 'Account switching is only supported on the server VM.',
                remediation: 'Dispatch account_switch to the VM instead of the client.',
              });
            }
            const name = String(msg.params.name || msg.targetId || 'default');
            // If missing locally, attempt to restore encrypted bundle from Worker
            const localProfiles = await listAgyProfiles();
            if (!localProfiles.some((p) => p.name === name) && identity && cfg.vaultMasterKey) {
              const res = await fetch(
                `${identity.workerUrl.replace(/\/$/, '')}/api/accounts/${encodeURIComponent(name)}`,
                { headers: { Authorization: `Bearer ${identity.deviceToken}` } }
              );
              if (res.ok) {
                const data = (await res.json()) as { encryptedBundle?: string };
                if (data.encryptedBundle) {
                  await restoreAgyProfileFromBundle(name, data.encryptedBundle, cfg.vaultMasterKey);
                }
              }
            }
            await switchAgyProfile(name, onLine);
            this.sendWs({ type: 'state:report', accounts: await listAgyProfiles() });
            break;
          }

          case 'account_add': {
            const name = String(msg.params.name || 'pro2');
            await addAgyAccountInteractive({
              name,
              onOAuthUrl: (url) => {
                this.sendWs({ type: 'oauth:url', jobId: msg.jobId, profileName: name, url });
              },
              onLine,
              signal: controller.signal,
            });
            const saved = await saveAgyProfile(name, cfg.vaultMasterKey);
            if (identity) {
              await fetch(`${identity.workerUrl.replace(/\/$/, '')}/api/accounts/${encodeURIComponent(name)}`, {
                method: 'PUT',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${identity.deviceToken}`,
                },
                body: JSON.stringify({
                  active: true,
                  fileCount: saved.profile.fileCount,
                  encryptedBundle: saved.encryptedBundle,
                }),
              }).catch(() => {});
            }
            this.sendWs({ type: 'state:report', accounts: await listAgyProfiles() });
            break;
          }

          case 'backup_vm': {
            if (identity?.role === 'vm') {
              const protectedSet = new Set((cfg.preserveWorkspaces ?? []).map((w) => w.toLowerCase()));
              for (const p of projects) {
                if (p.type !== 'folder') continue;
                const projectDir = p.vmPath || p.localPath;
                if (
                  protectedSet.has(p.name.toLowerCase()) ||
                  protectedSet.has(path.basename(projectDir).toLowerCase())
                ) {
                  onLine('system', `[protect] Skipping protected workspace '${p.name}' (${projectDir}).`);
                  continue;
                }
                const effectiveProject = projectDir === p.localPath ? p : { ...p, localPath: projectDir };
                const b = resolveBucket(buckets, p.bucketId);
                await syncFolderProject({
                  project: effectiveProject,
                  role: 'vm',
                  bucket: b,
                  resticPassword: resticPass,
                  direction: 'push',
                  largeFileThresholdMB: cfg.largeFileThresholdMB,
                  dryRun: msg.dryRun,
                  force: msg.force,
                  onLine,
                  signal: controller.signal,
                });
              }
              await pushGeminiState({
                bucket: getPrimaryBucket(),
                resticPassword: resticPass,
                dryRun: msg.dryRun,
                onLine,
                signal: controller.signal,
              });
            } else {
              const slug = await resolvePrimaryVmSlug(
                String(msg.params.slug || msg.targetId || '') || undefined,
                cfg,
                identity
              );
              const freestyleBin = await resolveFreestyleBinary({
                onLog: (m) => onLine('system', m),
              });
              const expandedPath = await buildExpandedPath();
              onLine('system', `[vm] Triggering backup on '${slug}'...`);
              const res = await execCmd(
                freestyleBin,
                ['vm', 'exec', slug, '--', 'bash', '-lc', '$HOME/.local/bin/ragy push --non-interactive'],
                {
                  env: {
                    PATH: expandedPath,
                    ...(cfg.freestyleApiKey ? { FREESTYLE_API_KEY: cfg.freestyleApiKey } : {}),
                  },
                  onLine,
                  signal: controller.signal,
                }
              );
              if (res.exitCode !== 0) {
                throw new RagyError({
                  code: 'ERR_FREESTYLE_FAILED',
                  message: `Backup failed on VM '${slug}' (exit ${res.exitCode}).`,
                  remediation: 'Verify VM is running and `ragy` is installed in ~/.local/bin/ragy.',
                });
              }
            }
            // Automatically refresh storage usage & snapshot list after every backup
            if (buckets.length > 0) {
              try {
                onLine('system', '[storage] Updating bucket usage & snapshot list after backup...');
                const usage: Array<{ bucketId: string; usedBytes: number }> = [];
                for (const b of buckets) {
                  const usedBytes = await resticBucketRawStats(b, resticPass);
                  usage.push({ bucketId: b.id, usedBytes });
                  onLine('system', `[storage] ${b.label}: ${(usedBytes / 1024 ** 3).toFixed(2)} GB / ${b.quotaLimitGB} GB`);
                }
                const snaps = await resticListSnapshots(getPrimaryBucket(), resticPass);
                this.sendWs({ type: 'state:report', bucketUsage: usage, snapshots: snaps });
              } catch (err) {
                onLine('stderr', `[storage] Post-backup stats update skipped: ${err instanceof Error ? err.message : String(err)}`);
              }
            }
            break;
          }

          case 'migrate_vm': {
            const newSlug = SlugSchema.parse(String(msg.params.newSlug || msg.params.slug || ''));
            const oldSlug = String(msg.params.oldSlug || msg.targetId || cfg.defaultVmSlug || '');
            if (oldSlug && oldSlug !== newSlug) {
              onLine('system', `[migrate] Running final backup on expiring VM '${oldSlug}'...`);
              await execCmd(
                'freestyle',
                ['vm', 'exec', oldSlug, '--', 'bash', '-lc', '$HOME/.local/bin/ragy push --non-interactive'],
                {
                  env: cfg.freestyleApiKey ? { FREESTYLE_API_KEY: cfg.freestyleApiKey } : {},
                  onLine,
                  signal: controller.signal,
                }
              ).catch(() => {});
            }
            await provisionFreestyleVm({
              slug: newSlug,
              freestyleApiKey: cfg.freestyleApiKey,
              force: true,
              originalHome: os.homedir(),
              onLine,
              signal: controller.signal,
            });
            cfg.defaultVmSlug = newSlug;
            await writeLocalConfig(cfg);
            if (identity) {
              await fetch(`${identity.workerUrl.replace(/\/$/, '')}/api/vms`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${identity.deviceToken}`,
                },
                body: JSON.stringify({ slug: newSlug, primary: true, status: 'online' }),
              }).catch(() => {});
            }
            break;
          }

          case 'provision_vm':
          case 'fast_start_vm': {
            const slug = await resolvePrimaryVmSlug(
              String(msg.params.slug || msg.targetId || '') || undefined,
              cfg,
              identity
            );
            await provisionFreestyleVm({
              slug,
              freestyleApiKey: cfg.freestyleApiKey,
              force: msg.force && msg.jobType === 'provision_vm',
              originalHome: os.homedir(),
              onLine,
              signal: controller.signal,
            });
            break;
          }

          case 'delete_vm': {
            const slug = SlugSchema.parse(String(msg.params.slug || msg.targetId || ''));
            onLine('system', `[vm] Deleting Freestyle VM '${slug}'...`);
            const res = await execCmd('freestyle', ['vm', 'delete', slug], {
              env: cfg.freestyleApiKey ? { FREESTYLE_API_KEY: cfg.freestyleApiKey } : {},
              onLine,
              signal: controller.signal,
            });
            if (res.exitCode !== 0) {
              throw new RagyError({
                code: 'ERR_FREESTYLE_FAILED',
                message: `Failed to delete Freestyle VM '${slug}' (exit ${res.exitCode}).`,
                remediation: res.stderr.trim() || 'Check freestyle CLI authentication.',
              });
            }
            onLine('system', `[vm] Deleted Freestyle VM '${slug}'.`);
            break;
          }

          default: {
            throw new RagyError({
              code: 'ERR_INVALID_INPUT',
              message: `Unsupported job type '${String(msg.jobType)}'.`,
              remediation: 'Update @remote-agy/agent to match the Control Plane protocol version.',
            });
          }
        }
      });

      const elapsedSec = ((Date.now() - jobStartedAt) / 1000).toFixed(1);
      onLine('system', `[✓] Job '${msg.jobType}' completed successfully in ${elapsedSec}s.`);

      this.sendWs({
        type: 'job:complete',
        jobId: msg.jobId,
        status: 'succeeded',
        exitCode: 0,
        finishedAt: new Date().toISOString(),
      });
    } catch (err) {
      const formatted = formatErrorMessage(err);
      onLine('stderr', `${formatted.message}${formatted.remediation ? ` — ${formatted.remediation}` : ''}`);
      this.sendWs({
        type: 'job:complete',
        jobId: msg.jobId,
        status: controller.signal.aborted ? 'cancelled' : 'failed',
        exitCode: 1,
        error: formatted.message,
        finishedAt: new Date().toISOString(),
      });
    } finally {
      this.activeJobs.delete(msg.jobId);
    }
  }
}
