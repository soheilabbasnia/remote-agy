import { DurableObject } from 'cloudflare:workers';
import {
  AgentToWorkerMessageSchema,
  AlertRecord,
  AgyAccountProfile,
  Device,
  EnvFileBlobMetadata,
  GitHubAccountPublic,
  IntegrationSettings,
  JobRecord,
  JobType,
  PairingCode,
  Project,
  ProjectCreateInputSchema,
  R2BucketCredentials,
  R2BucketInputSchema,
  R2BucketPublic,
  SnapshotRecord,
  UiToWorkerMessageSchema,
  VmRecord,
  VmRecordSchema,
  WorkerToAgentMessage,
  WorkerToUiMessage,
  randomBytes,
  sha256Hex,
  toHex,
} from '@remote-agy/core';
import type { WorkerEnv } from './env.js';
import { sendTelegramAlert } from './notify.js';
import { bucketUsagePct, resolveR2Endpoint, selectBucketForNewProject } from './routing.js';
import { requireEncryptionKey, sealSecret, unsealSecret } from './vault.js';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const FIVE_DAYS_MS = 5 * 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

export class ControlPlaneDO extends DurableObject<WorkerEnv> {
  private sql: SqlStorage;
  private pendingMigrations = new Map<string, { oldSlug: string; newSlug: string }>();
  private pendingSyncAll = new Set<string>();

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.initSchema();
    });
  }

  private initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        hostname TEXT NOT NULL,
        os TEXT NOT NULL,
        arch TEXT NOT NULL,
        status TEXT NOT NULL,
        vm_slug TEXT,
        active_account TEXT,
        last_seen_at TEXT NOT NULL,
        paired_at TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        token_hash TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pairing_codes (
        code TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        role TEXT NOT NULL,
        hostname TEXT NOT NULL,
        os TEXT NOT NULL,
        arch TEXT NOT NULL,
        vm_slug TEXT,
        expires_at TEXT NOT NULL,
        approved_token TEXT
      );

      CREATE TABLE IF NOT EXISTS vms (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        snapshot TEXT NOT NULL,
        team TEXT,
        status TEXT NOT NULL,
        is_primary INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        backup_interval_min INTEGER NOT NULL DEFAULT 30,
        active_account TEXT,
        agy_patched INTEGER NOT NULL DEFAULT 0,
        tmux_running INTEGER NOT NULL DEFAULT 0,
        last_backup_at TEXT,
        device_id TEXT
      );

      CREATE TABLE IF NOT EXISTS r2_buckets (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        account_id TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        bucket_name TEXT NOT NULL,
        encrypted_creds TEXT NOT NULL,
        quota_limit_gb REAL NOT NULL DEFAULT 9.5,
        used_bytes INTEGER NOT NULL DEFAULT 0,
        priority INTEGER NOT NULL DEFAULT 0,
        is_primary INTEGER NOT NULL DEFAULT 0,
        soft_threshold_pct REAL NOT NULL DEFAULT 85,
        retention_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_checked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        local_path TEXT NOT NULL,
        vm_path TEXT NOT NULL,
        origin_url TEXT,
        branch TEXT,
        bucket_id TEXT NOT NULL,
        sync_status TEXT NOT NULL DEFAULT 'uninitialized',
        env_files_json TEXT NOT NULL DEFAULT '[".env"]',
        last_synced_at TEXT
      );

      CREATE TABLE IF NOT EXISTS env_blobs (
        project_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by_device_id TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        PRIMARY KEY (project_id, filename)
      );

      CREATE TABLE IF NOT EXISTS agy_accounts (
        name TEXT PRIMARY KEY,
        label TEXT,
        active INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        file_count INTEGER NOT NULL DEFAULT 0,
        encrypted_bundle TEXT
      );

      CREATE TABLE IF NOT EXISTS deleted_agy_accounts (
        name TEXT PRIMARY KEY,
        deleted_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS github_vault (
        id TEXT PRIMARY KEY,
        encrypted_json TEXT NOT NULL,
        username TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS github_accounts (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 0,
        encrypted_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cloudflare_oauth_states (
        state TEXT PRIMARY KEY,
        code_verifier TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cloudflare_accounts (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        account_name TEXT,
        encrypted_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS snapshots (
        id TEXT PRIMARY KEY,
        short_id TEXT NOT NULL,
        time TEXT NOT NULL,
        hostname TEXT NOT NULL,
        paths_json TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        bucket_id TEXT NOT NULL,
        size_bytes INTEGER
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        target_id TEXT,
        device_id TEXT,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        exit_code INTEGER,
        error TEXT,
        dry_run INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS alerts (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        detail TEXT NOT NULL,
        action_url TEXT,
        created_at TEXT NOT NULL,
        dismissed INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  private nowIso(): string {
    return new Date().toISOString();
  }

  private newId(prefix: string): string {
    return `${prefix}_${toHex(randomBytes(8))}`;
  }

  private broadcastUi(msg: WorkerToUiMessage): void {
    const payload = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets('ui')) {
      try {
        ws.send(payload);
      } catch {
        // Closed socket will be cleaned up by DO runtime
      }
    }
  }

  private sendToAgent(deviceId: string, msg: WorkerToAgentMessage): boolean {
    const sockets = this.ctx.getWebSockets(`device:${deviceId}`);
    if (sockets.length === 0) return false;
    const payload = JSON.stringify(msg);
    let sent = false;
    for (const ws of sockets) {
      try {
        ws.send(payload);
        sent = true;
      } catch {
        // Ignore stale socket
      }
    }
    return sent;
  }

  private listDevices(): Device[] {
    const rows = this.sql.exec('SELECT * FROM devices WHERE revoked = 0 ORDER BY paired_at DESC').toArray();
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      role: r.role as 'client' | 'vm',
      hostname: String(r.hostname),
      os: String(r.os),
      arch: String(r.arch),
      status: r.status as 'online' | 'offline' | 'syncing',
      vmSlug: r.vm_slug ? String(r.vm_slug) : undefined,
      activeAccount: r.active_account ? String(r.active_account) : undefined,
      lastSeenAt: String(r.last_seen_at),
      pairedAt: String(r.paired_at),
      revoked: Boolean(r.revoked),
    }));
  }

  private listVms(): VmRecord[] {
    const now = Date.now();
    const onlineVmSlugs = new Set(
      this.sql
        .exec("SELECT vm_slug FROM devices WHERE role = 'vm' AND status != 'offline' AND revoked = 0 AND vm_slug IS NOT NULL")
        .toArray()
        .map((d) => String(d.vm_slug))
    );
    const rows = this.sql.exec('SELECT * FROM vms ORDER BY is_primary DESC, created_at DESC').toArray();
    return rows.map((r) => {
      const slug = String(r.slug);
      const expiresAt = String(r.expires_at);
      let status = String(r.status) as VmRecord['status'];
      if (onlineVmSlugs.has(slug) && status === 'offline') {
        status = 'online';
      } else if (!onlineVmSlugs.has(slug) && status === 'online') {
        status = 'offline';
      }
      if (status !== 'provisioning' && Date.parse(expiresAt) - now <= FIVE_DAYS_MS) {
        status = 'expiring';
      }
      return {
        id: String(r.id),
        slug,
        snapshot: String(r.snapshot),
        team: r.team ? String(r.team) : undefined,
        status,
        primary: Boolean(r.is_primary),
        createdAt: String(r.created_at),
        expiresAt,
        backupIntervalMin: (Number(r.backup_interval_min) === 60 ? 60 : 30) as 30 | 60,
        activeAccount: r.active_account ? String(r.active_account) : undefined,
        agyPatched: Boolean(r.agy_patched),
        tmuxRunning: Boolean(r.tmux_running),
        lastBackupAt: r.last_backup_at ? String(r.last_backup_at) : undefined,
        deviceId: r.device_id ? String(r.device_id) : undefined,
      };
    });
  }

  private listBucketsPublic(): R2BucketPublic[] {
    const rows = this.sql.exec('SELECT * FROM r2_buckets ORDER BY is_primary DESC, priority ASC').toArray();
    return rows.map((r) => ({
      id: String(r.id),
      label: String(r.label),
      accountId: String(r.account_id),
      endpoint: String(r.endpoint),
      bucketName: String(r.bucket_name),
      quotaLimitGB: Number(r.quota_limit_gb),
      usedBytes: Number(r.used_bytes),
      priority: Number(r.priority),
      isPrimary: Boolean(r.is_primary),
      softThresholdPct: Number(r.soft_threshold_pct),
      retentionPolicy: JSON.parse(String(r.retention_json)),
      createdAt: String(r.created_at),
      lastCheckedAt: r.last_checked_at ? String(r.last_checked_at) : undefined,
    }));
  }

  private async listBucketsWithCreds(): Promise<R2BucketCredentials[]> {
    const key = requireEncryptionKey(this.env.ENCRYPTION_KEY);
    const rows = this.sql.exec('SELECT * FROM r2_buckets ORDER BY is_primary DESC, priority ASC').toArray();
    const out: R2BucketCredentials[] = [];
    for (const r of rows) {
      const creds = await unsealSecret<{ accessKeyId: string; secretAccessKey: string }>(
        String(r.encrypted_creds),
        key
      );
      out.push({
        id: String(r.id),
        label: String(r.label),
        accountId: String(r.account_id),
        endpoint: String(r.endpoint),
        bucketName: String(r.bucket_name),
        quotaLimitGB: Number(r.quota_limit_gb),
        usedBytes: Number(r.used_bytes),
        priority: Number(r.priority),
        isPrimary: Boolean(r.is_primary),
        softThresholdPct: Number(r.soft_threshold_pct),
        retentionPolicy: JSON.parse(String(r.retention_json)),
        createdAt: String(r.created_at),
        lastCheckedAt: r.last_checked_at ? String(r.last_checked_at) : undefined,
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
      });
    }
    return out;
  }

  private listProjects(): Project[] {
    const rows = this.sql.exec('SELECT * FROM projects ORDER BY name ASC').toArray();
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      type: r.type as 'git' | 'folder',
      localPath: String(r.local_path),
      vmPath: String(r.vm_path),
      originUrl: r.origin_url ? String(r.origin_url) : undefined,
      branch: r.branch ? String(r.branch) : undefined,
      bucketId: String(r.bucket_id),
      syncStatus: r.sync_status as Project['syncStatus'],
      envFiles: JSON.parse(String(r.env_files_json)),
      lastSyncedAt: r.last_synced_at ? String(r.last_synced_at) : undefined,
    }));
  }

  private listAccounts(): AgyAccountProfile[] {
    const rows = this.sql.exec('SELECT name, label, active, updated_at, file_count FROM agy_accounts ORDER BY name ASC').toArray();
    return rows.map((r) => ({
      name: String(r.name),
      label: r.label ? String(r.label) : undefined,
      active: Boolean(r.active),
      updatedAt: String(r.updated_at),
      fileCount: Number(r.file_count),
    }));
  }

  private listSnapshots(): SnapshotRecord[] {
    const rows = this.sql.exec('SELECT * FROM snapshots ORDER BY time DESC LIMIT 50').toArray();
    return rows.map((r) => ({
      id: String(r.id),
      shortId: String(r.short_id),
      time: String(r.time),
      hostname: String(r.hostname),
      paths: JSON.parse(String(r.paths_json)),
      tags: JSON.parse(String(r.tags_json)),
      bucketId: String(r.bucket_id),
      sizeBytes: r.size_bytes != null ? Number(r.size_bytes) : undefined,
    }));
  }

  private listJobs(): JobRecord[] {
    const rows = this.sql.exec('SELECT * FROM jobs ORDER BY started_at DESC LIMIT 30').toArray();
    return rows.map((r) => ({
      id: String(r.id),
      type: r.type as JobType,
      targetId: r.target_id ? String(r.target_id) : undefined,
      deviceId: r.device_id ? String(r.device_id) : undefined,
      status: r.status as JobRecord['status'],
      startedAt: String(r.started_at),
      finishedAt: r.finished_at ? String(r.finished_at) : undefined,
      exitCode: r.exit_code != null ? Number(r.exit_code) : undefined,
      error: r.error ? String(r.error) : undefined,
      dryRun: Boolean(r.dry_run),
    }));
  }

  private listAlerts(): AlertRecord[] {
    const rows = this.sql.exec('SELECT * FROM alerts WHERE dismissed = 0 ORDER BY created_at DESC LIMIT 20').toArray();
    return rows.map((r) => ({
      id: String(r.id),
      kind: r.kind as AlertRecord['kind'],
      title: String(r.title),
      detail: String(r.detail),
      actionUrl: r.action_url ? String(r.action_url) : undefined,
      createdAt: String(r.created_at),
      dismissed: Boolean(r.dismissed),
    }));
  }

  private listGitHubAccounts(): GitHubAccountPublic[] {
    const rows = this.sql
      .exec('SELECT id, username, active, updated_at FROM github_accounts ORDER BY active DESC, updated_at DESC')
      .toArray();
    return rows.map((r) => ({
      id: String(r.id),
      username: String(r.username),
      active: Boolean(r.active),
      updatedAt: String(r.updated_at),
    }));
  }

  private buildStateSnapshot(): WorkerToUiMessage {
    return {
      type: 'state:snapshot',
      devices: this.listDevices(),
      vms: this.listVms(),
      projects: this.listProjects(),
      buckets: this.listBucketsPublic(),
      accounts: this.listAccounts(),
      githubAccounts: this.listGitHubAccounts(),
      snapshots: this.listSnapshots(),
      jobs: this.listJobs(),
      alerts: this.listAlerts(),
    };
  }

  private async emitAlert(
    kind: AlertRecord['kind'],
    title: string,
    detail: string,
    actionUrl?: string
  ): Promise<void> {
    const alert: AlertRecord = {
      id: this.newId('alrt'),
      kind,
      title,
      detail,
      actionUrl,
      createdAt: this.nowIso(),
      dismissed: false,
    };
    this.sql.exec(
      'INSERT INTO alerts (id, kind, title, detail, action_url, created_at, dismissed) VALUES (?, ?, ?, ?, ?, ?, 0)',
      alert.id,
      alert.kind,
      alert.title,
      alert.detail,
      alert.actionUrl ?? null,
      alert.createdAt
    );
    this.broadcastUi({ type: 'event:alert', alert });

    const settings = this.getSettings();
    if (settings.telegramBotToken && settings.telegramChatId) {
      await sendTelegramAlert(settings.telegramBotToken, settings.telegramChatId, title, detail);
    }
  }

  private getSettings(): IntegrationSettings {
    const row = this.sql.exec("SELECT value FROM settings WHERE key = 'integrations'").toArray()[0];
    const activeGh = this.sql.exec('SELECT username FROM github_accounts WHERE active = 1 LIMIT 1').toArray()[0];
    const ghRow = activeGh ?? this.sql.exec("SELECT username FROM github_vault WHERE id = 'default'").toArray()[0];
    const base: IntegrationSettings = row
      ? (JSON.parse(String(row.value)) as IntegrationSettings)
      : { largeFileThresholdMB: 100, githubConfigured: false };
    return {
      ...base,
      githubConfigured: Boolean(ghRow),
      githubUsername: ghRow?.username ? String(ghRow.username) : base.githubUsername,
    };
  }

  private async dispatchJob(params: {
    jobType: JobType;
    targetId?: string;
    deviceId?: string;
    dryRun?: boolean;
    force?: boolean;
    extraParams?: Record<string, unknown>;
  }): Promise<{ ok: boolean; job?: JobRecord; error?: string }> {
    const activeLock = this.sql
      .exec(
        "SELECT id FROM jobs WHERE status IN ('queued', 'running') AND (target_id IS ? OR (type = 'sync_all' AND device_id IS ?)) LIMIT 1",
        params.targetId ?? null,
        params.deviceId ?? null
      )
      .toArray();

    if (activeLock.length > 0) {
      return {
        ok: false,
        error: `Job lock active (${String(activeLock[0]!.id)}). Wait for it to finish or cancel it first.`,
      };
    }

    const devices = this.listDevices();
    const vmTargeted = new Set<JobType>(['account_save', 'account_switch', 'account_add', 'backup_vm', 'pull']);
    const clientTargeted = new Set<JobType>(['provision_vm', 'migrate_vm', 'fast_start_vm', 'delete_vm']);

    let effectiveJobType = params.jobType;
    let targetDevice: Device | undefined;
    if (params.deviceId) {
      targetDevice = devices.find((d) => d.id === params.deviceId && d.status !== 'offline');
    } else if (params.jobType === 'sync_all') {
      const onlineVm = devices.find((d) => d.role === 'vm' && d.status !== 'offline');
      if (onlineVm) {
        targetDevice = onlineVm;
        effectiveJobType = 'push';
      } else {
        targetDevice = devices.find((d) => d.role === 'client' && d.status !== 'offline');
        effectiveJobType = 'pull';
      }
    } else if (vmTargeted.has(params.jobType)) {
      targetDevice =
        devices.find((d) => d.role === 'vm' && d.status !== 'offline' && (!params.targetId || d.vmSlug === params.targetId)) ??
        devices.find((d) => d.role === 'vm' && d.status !== 'offline');
      if (!targetDevice && (params.jobType === 'backup_vm' || params.jobType === 'pull')) {
        targetDevice = devices.find((d) => d.role === 'client' && d.status !== 'offline');
      }
    } else if (clientTargeted.has(params.jobType)) {
      targetDevice =
        devices.find((d) => d.role === 'client' && d.status !== 'offline') ??
        devices.find((d) => d.status !== 'offline');
    } else {
      targetDevice =
        devices.find((d) => d.role === 'client' && d.status !== 'offline') ??
        devices.find((d) => d.status !== 'offline');
    }

    if (!targetDevice) {
      const hint = vmTargeted.has(params.jobType)
        ? 'No online VM agent connected for this VM-targeted operation.'
        : 'No online agent connected. Start `ragy daemon start` on your laptop or VM.';
      return {
        ok: false,
        error: hint,
      };
    }

    const buckets = await this.listBucketsWithCreds();
    const job: JobRecord = {
      id: this.newId('job'),
      type: effectiveJobType,
      targetId: params.targetId,
      deviceId: targetDevice.id,
      status: 'running',
      startedAt: this.nowIso(),
      dryRun: Boolean(params.dryRun),
    };

    this.sql.exec(
      'INSERT INTO jobs (id, type, target_id, device_id, status, started_at, dry_run) VALUES (?, ?, ?, ?, ?, ?, ?)',
      job.id,
      job.type,
      job.targetId ?? null,
      job.deviceId ?? null,
      job.status,
      job.startedAt,
      job.dryRun ? 1 : 0
    );

    if (params.jobType === 'sync_all' && effectiveJobType === 'push') {
      this.pendingSyncAll.add(job.id);
    }

    if (job.type === 'migrate_vm') {
      const oldSlug = String(params.extraParams?.oldSlug ?? job.targetId ?? '');
      const newSlug = String(params.extraParams?.newSlug ?? params.extraParams?.slug ?? '');
      if (oldSlug && newSlug) {
        this.pendingMigrations.set(job.id, { oldSlug, newSlug });
      }
    }

    const sent = this.sendToAgent(targetDevice.id, {
      type: 'job:start',
      jobId: job.id,
      jobType: job.type,
      targetId: job.targetId,
      dryRun: job.dryRun,
      force: Boolean(params.force),
      params: params.extraParams ?? {},
      buckets,
    });

    if (!sent) {
      this.sql.exec(
        "UPDATE jobs SET status = 'failed', finished_at = ?, error = 'Failed to deliver job over WebSocket' WHERE id = ?",
        this.nowIso(),
        job.id
      );
      return { ok: false, error: 'Target agent WebSocket is not reachable.' };
    }

    this.broadcastUi({ type: 'event:job_update', job });
    return { ok: true, job };
  }

  async verifyDeviceToken(token: string): Promise<Device | null> {
    const hash = await sha256Hex(token);
    const rows = this.sql
      .exec('SELECT * FROM devices WHERE token_hash = ? AND revoked = 0 LIMIT 1', hash)
      .toArray();
    if (rows.length === 0) return null;
    const r = rows[0]!;
    return {
      id: String(r.id),
      name: String(r.name),
      role: r.role as 'client' | 'vm',
      hostname: String(r.hostname),
      os: String(r.os),
      arch: String(r.arch),
      status: r.status as 'online' | 'offline' | 'syncing',
      vmSlug: r.vm_slug ? String(r.vm_slug) : undefined,
      activeAccount: r.active_account ? String(r.active_account) : undefined,
      lastSeenAt: String(r.last_seen_at),
      pairedAt: String(r.paired_at),
      revoked: false,
    };
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text);
    } catch {
      return;
    }

    const tags = this.ctx.getTags(ws);
    if (tags.includes('ui')) {
      const uiMsg = UiToWorkerMessageSchema.safeParse(parsedJson);
      if (!uiMsg.success) return;
      switch (uiMsg.data.type) {
        case 'ping':
          ws.send(JSON.stringify({ type: 'pong' } satisfies WorkerToUiMessage));
          break;
        case 'ui:subscribe':
          ws.send(JSON.stringify(this.buildStateSnapshot()));
          break;
        case 'ui:dispatch_job': {
          await this.dispatchJob({
            jobType: uiMsg.data.jobType,
            targetId: uiMsg.data.targetId,
            deviceId: uiMsg.data.deviceId,
            dryRun: uiMsg.data.dryRun,
            force: uiMsg.data.force,
            extraParams: uiMsg.data.params,
          });
          break;
        }
        case 'ui:cancel_job': {
          const rows = this.sql.exec('SELECT device_id FROM jobs WHERE id = ?', uiMsg.data.jobId).toArray();
          const deviceId = rows[0]?.device_id ? String(rows[0].device_id) : undefined;
          if (deviceId) {
            this.sendToAgent(deviceId, { type: 'job:cancel', jobId: uiMsg.data.jobId });
          }
          const jobId = uiMsg.data.jobId;
          const now = this.nowIso();
          this.sql.exec(
            "UPDATE jobs SET status = 'cancelled', finished_at = ?, error = 'Cancelled by user' WHERE id = ? AND status IN ('queued', 'running')",
            now,
            jobId
          );
          const updatedJob = this.listJobs().find((j) => j.id === jobId);
          if (updatedJob) {
            this.broadcastUi({ type: 'event:job_update', job: updatedJob });
          }
          break;
        }
        case 'ui:fs_list': {
          this.sendToAgent(uiMsg.data.deviceId, {
            type: 'fs:list',
            requestId: uiMsg.data.requestId,
            path: uiMsg.data.path,
          });
          break;
        }
        case 'ui:fs_pick': {
          this.sendToAgent(uiMsg.data.deviceId, {
            type: 'fs:pick',
            requestId: uiMsg.data.requestId,
          });
          break;
        }
      }
      return;
    }

    if (tags.includes('agent')) {
      const deviceTag = tags.find((t) => t.startsWith('device:'));
      const deviceId = deviceTag ? deviceTag.slice('device:'.length) : '';
      const agentMsg = AgentToWorkerMessageSchema.safeParse(parsedJson);
      if (!agentMsg.success) return;

      switch (agentMsg.data.type) {
        case 'agent:hello':
        case 'agent:heartbeat': {
          const now = this.nowIso();
          this.sql.exec(
            "UPDATE devices SET status = 'online', last_seen_at = ?, active_account = COALESCE(?, active_account) WHERE id = ?",
            now,
            agentMsg.data.activeAccount ?? null,
            deviceId
          );
          const updated = this.listDevices().find((d) => d.id === deviceId);
          if (updated) {
            if (updated.role === 'vm' && updated.vmSlug) {
              this.sql.exec("UPDATE vms SET status = 'online' WHERE slug = ? AND status != 'provisioning'", updated.vmSlug);
            }
            this.broadcastUi({ type: 'event:device_update', device: updated });
          }
          if (agentMsg.data.type === 'agent:hello') {
            const deletedRows = this.sql.exec('SELECT name FROM deleted_agy_accounts').toArray();
            for (const dr of deletedRows) {
              this.sendToAgent(deviceId, { type: 'account:delete', name: String(dr.name) });
            }
            await this.broadcastSnapshot();
          }
          await this.checkExpiringVmsAndAutoMigrate();
          break;
        }
        case 'job:log': {
          this.broadcastUi({
            type: 'event:job_log',
            log: {
              jobId: agentMsg.data.jobId,
              ts: agentMsg.data.ts,
              stream: agentMsg.data.stream,
              line: agentMsg.data.line,
            },
          });
          break;
        }
        case 'job:complete': {
          const completedJobId = agentMsg.data.jobId;
          this.sql.exec(
            'UPDATE jobs SET status = ?, exit_code = ?, error = ?, finished_at = ? WHERE id = ?',
            agentMsg.data.status,
            agentMsg.data.exitCode,
            agentMsg.data.error ?? null,
            agentMsg.data.finishedAt,
            completedJobId
          );
          const job = this.listJobs().find((j) => j.id === completedJobId);
          if (job) {
            this.broadcastUi({ type: 'event:job_update', job });
            if (job.status === 'failed' && job.type === 'backup_vm') {
              await this.emitAlert('backup_failed', 'Scheduled VM Backup Failed', job.error ?? 'Check console logs.');
            }
            if (job.status === 'succeeded' && job.type === 'migrate_vm') {
              const mig = this.pendingMigrations.get(completedJobId);
              this.pendingMigrations.delete(completedJobId);
              if (mig && mig.oldSlug && mig.newSlug && mig.oldSlug !== mig.newSlug) {
                await this.emitAlert(
                  'vm_migration_confirm',
                  `Migrate OK: ${mig.oldSlug} -> ${mig.newSlug}`,
                  `Migration to '${mig.newSlug}' finished. Verify everything transferred properly before deleting old VM '${mig.oldSlug}'.`
                );
              }
            }
            if (this.pendingSyncAll.has(completedJobId)) {
              this.pendingSyncAll.delete(completedJobId);
              if (job.status === 'succeeded') {
                const onlineClient = this.listDevices().find((d) => d.role === 'client' && d.status !== 'offline');
                if (onlineClient) {
                  await this.dispatchJob({
                    jobType: 'pull',
                    targetId: job.targetId,
                    deviceId: onlineClient.id,
                    dryRun: job.dryRun,
                  });
                }
              }
            } else if (job.status === 'succeeded' && job.type === 'push') {
              const sourceDev = this.listDevices().find((d) => d.id === job.deviceId);
              if (sourceDev?.role === 'client') {
                const onlineVm = this.listDevices().find((d) => d.role === 'vm' && d.status !== 'offline');
                if (onlineVm) {
                  await this.dispatchJob({
                    jobType: 'pull',
                    targetId: job.targetId,
                    deviceId: onlineVm.id,
                    dryRun: job.dryRun,
                  });
                }
              }
            }
            if (job.status === 'succeeded' && job.type === 'delete_vm' && job.targetId) {
              this.sql.exec('DELETE FROM vms WHERE slug = ?', job.targetId);
              this.sql.exec(
                "UPDATE alerts SET dismissed = 1 WHERE kind = 'vm_migration_confirm' AND title LIKE ?",
                `Migrate OK: ${job.targetId} -> %`
              );
              await this.broadcastSnapshot();
            }
          }
          break;
        }
        case 'oauth:url': {
          this.broadcastUi({
            type: 'event:oauth_url',
            jobId: agentMsg.data.jobId,
            profileName: agentMsg.data.profileName,
            url: agentMsg.data.url,
          });
          await this.emitAlert(
            'oauth_login_required',
            `Antigravity OAuth Login (${agentMsg.data.profileName})`,
            'Click the authorization link to complete account login on the VM.',
            agentMsg.data.url
          );
          break;
        }
        case 'fs:list_result': {
          this.broadcastUi({
            type: 'event:fs_list_result',
            requestId: agentMsg.data.requestId,
            path: agentMsg.data.path,
            entries: agentMsg.data.entries,
            error: agentMsg.data.error,
          });
          break;
        }
        case 'fs:pick_result': {
          this.broadcastUi({
            type: 'event:fs_pick_result',
            requestId: agentMsg.data.requestId,
            entries: agentMsg.data.entries,
            error: agentMsg.data.error,
          });
          break;
        }
        case 'state:report': {
          if (agentMsg.data.bucketUsage) {
            const now = this.nowIso();
            for (const bu of agentMsg.data.bucketUsage) {
              this.sql.exec(
                'UPDATE r2_buckets SET used_bytes = ?, last_checked_at = ? WHERE id = ?',
                bu.usedBytes,
                now,
                bu.bucketId
              );
            }
            for (const b of this.listBucketsPublic()) {
              const pct = bucketUsagePct(b);
              if (pct >= b.softThresholdPct) {
                await this.emitAlert(
                  'r2_quota_warning',
                  `R2 Bucket '${b.label}' at ${pct.toFixed(1)}%`,
                  `Used ${(b.usedBytes / 1024 ** 3).toFixed(2)} GB of ${b.quotaLimitGB} GB. New projects will auto-overflow.`
                );
              }
            }
          }
          if (agentMsg.data.accounts) {
            const deletedNames = new Set(
              this.sql.exec('SELECT name FROM deleted_agy_accounts').toArray().map((r) => String(r.name))
            );
            this.sql.exec('UPDATE agy_accounts SET active = 0');
            for (const acc of agentMsg.data.accounts) {
              if (deletedNames.has(acc.name)) continue;
              this.sql.exec(
                `INSERT INTO agy_accounts (name, label, active, updated_at, file_count)
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(name) DO UPDATE SET
                   label = COALESCE(excluded.label, agy_accounts.label),
                   active = excluded.active,
                   updated_at = excluded.updated_at,
                   file_count = excluded.file_count`,
                acc.name,
                acc.label ?? null,
                acc.active ? 1 : 0,
                acc.updatedAt,
                acc.fileCount
              );
            }
          }
          if (agentMsg.data.projects) {
            for (const p of agentMsg.data.projects) {
              this.sql.exec(
                `INSERT INTO projects (id, name, type, local_path, vm_path, origin_url, branch, bucket_id, sync_status, env_files_json, last_synced_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                   sync_status = excluded.sync_status,
                   last_synced_at = COALESCE(excluded.last_synced_at, projects.last_synced_at),
                   origin_url = COALESCE(excluded.origin_url, projects.origin_url),
                   branch = COALESCE(excluded.branch, projects.branch)`,
                p.id,
                p.name,
                p.type,
                p.localPath,
                p.vmPath,
                p.originUrl ?? null,
                p.branch ?? null,
                p.bucketId,
                p.syncStatus,
                JSON.stringify(p.envFiles),
                p.lastSyncedAt ?? null
              );
            }
          }
          if (agentMsg.data.vms) {
            for (const v of agentMsg.data.vms) {
              if (v.primary) this.sql.exec('UPDATE vms SET is_primary = 0');
              this.sql.exec(
                `INSERT INTO vms (id, slug, snapshot, team, status, is_primary, created_at, expires_at, backup_interval_min, active_account, agy_patched, tmux_running, last_backup_at, device_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(slug) DO UPDATE SET
                   status = excluded.status,
                   is_primary = excluded.is_primary,
                   active_account = COALESCE(excluded.active_account, vms.active_account),
                   agy_patched = excluded.agy_patched,
                   tmux_running = excluded.tmux_running,
                   last_backup_at = COALESCE(excluded.last_backup_at, vms.last_backup_at),
                   device_id = COALESCE(excluded.device_id, vms.device_id)`,
                v.id,
                v.slug,
                v.snapshot,
                v.team ?? null,
                v.status,
                v.primary ? 1 : 0,
                v.createdAt,
                v.expiresAt,
                v.backupIntervalMin,
                v.activeAccount ?? null,
                v.agyPatched ? 1 : 0,
                v.tmuxRunning ? 1 : 0,
                v.lastBackupAt ?? null,
                v.deviceId ?? null
              );
            }
          }
          if (agentMsg.data.snapshots) {
            for (const s of agentMsg.data.snapshots) {
              this.sql.exec(
                'INSERT OR REPLACE INTO snapshots (id, short_id, time, hostname, paths_json, tags_json, bucket_id, size_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                s.id,
                s.shortId,
                s.time,
                s.hostname,
                JSON.stringify(s.paths),
                JSON.stringify(s.tags),
                s.bucketId,
                s.sizeBytes ?? null
              );
            }
          }
          this.broadcastUi(this.buildStateSnapshot());
          break;
        }
      }
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    const tags = this.ctx.getTags(ws);
    if (tags.includes('agent')) {
      const deviceTag = tags.find((t) => t.startsWith('device:'));
      const deviceId = deviceTag ? deviceTag.slice('device:'.length) : '';
      if (deviceId && this.ctx.getWebSockets(deviceTag!).length === 0) {
        this.sql.exec("UPDATE devices SET status = 'offline' WHERE id = ?", deviceId);
        const updated = this.listDevices().find((d) => d.id === deviceId);
        if (updated) {
          if (updated.role === 'vm' && updated.vmSlug) {
            this.sql.exec("UPDATE vms SET status = 'offline' WHERE slug = ? AND status = 'online'", updated.vmSlug);
            await this.broadcastSnapshot();
          }
          this.broadcastUi({ type: 'event:device_update', device: updated });
        }
      }
    }
  }

  private async broadcastSnapshot(): Promise<void> {
    this.broadcastUi(this.buildStateSnapshot());
  }

  private async checkExpiringVmsAndAutoMigrate(): Promise<void> {
    const now = Date.now();
    const vms = this.listVms();
    const primaryVm = vms.find((v) => v.primary) ?? vms[0];
    if (!primaryVm) return;

    const msLeft = Date.parse(primaryVm.expiresAt) - now;
    if (msLeft <= 0 || msLeft > ONE_DAY_MS) return;

    const settingKey = `auto_migrated_${primaryVm.slug}`;
    const already = this.sql.exec('SELECT value FROM settings WHERE key = ?', settingKey).toArray()[0];
    if (already) return;

    const clientDevice = this.listDevices().find((d) => d.role === 'client' && d.status !== 'offline');
    if (!clientDevice) return;

    const existingSlugs = new Set(vms.map((v) => v.slug));
    let newSlug = `${primaryVm.slug}-v2`;
    if (existingSlugs.has(newSlug)) {
      const dateTag = new Date(now).toISOString().slice(0, 10).replace(/-/g, '');
      newSlug = `${primaryVm.slug}-${dateTag}`;
    }

    this.sql.exec('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', settingKey, newSlug);
    const res = await this.dispatchJob({
      jobType: 'migrate_vm',
      targetId: primaryVm.slug,
      deviceId: clientDevice.id,
      extraParams: { oldSlug: primaryVm.slug, newSlug },
    });
    if (res.ok) {
      await this.emitAlert(
        'vm_expiring',
        `Auto-Migration Started: ${primaryVm.slug} -> ${newSlug}`,
        `VM '${primaryVm.slug}' has <= 1 day left before 30-day expiry. Migrating automatically to '${newSlug}'.`
      );
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // WebSocket Upgrade
    if (path === '/ws') {
      const role = url.searchParams.get('role');
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];

      if (role === 'ui') {
        this.ctx.acceptWebSocket(server, ['ui']);
        server.send(JSON.stringify(this.buildStateSnapshot()));
        return new Response(null, { status: 101, webSocket: client });
      }

      if (role === 'agent') {
        const deviceId = url.searchParams.get('deviceId') ?? '';
        if (!deviceId) return new Response('Missing deviceId', { status: 400 });
        this.ctx.acceptWebSocket(server, ['agent', `device:${deviceId}`]);
        this.sql.exec("UPDATE devices SET status = 'online', last_seen_at = ? WHERE id = ?", this.nowIso(), deviceId);
        server.send(
          JSON.stringify({
            type: 'worker:welcome',
            deviceId,
            serverTime: this.nowIso(),
          } satisfies WorkerToAgentMessage)
        );
        const updated = this.listDevices().find((d) => d.id === deviceId);
        if (updated) this.broadcastUi({ type: 'event:device_update', device: updated });
        return new Response(null, { status: 101, webSocket: client });
      }

      return new Response('Invalid WS role', { status: 400 });
    }

    // Internal HTTP RPC from Hono Worker
    if (path === '/internal/verify-device' && request.method === 'POST') {
      const { token } = (await request.json()) as { token: string };
      const device = await this.verifyDeviceToken(token);
      return Response.json({ device });
    }

    if (path === '/internal/state' && request.method === 'GET') {
      return Response.json(this.buildStateSnapshot());
    }

    if (path === '/internal/pair/request' && request.method === 'POST') {
      const body = (await request.json()) as Omit<PairingCode, 'code' | 'expiresAt'>;
      const code = String(Math.floor(100000 + (crypto.getRandomValues(new Uint32Array(1))[0]! % 900000)));
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      this.sql.exec(
        'INSERT OR REPLACE INTO pairing_codes (code, device_id, device_name, role, hostname, os, arch, vm_slug, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        code,
        body.deviceId,
        body.deviceName,
        body.role,
        body.hostname,
        body.os,
        body.arch,
        body.vmSlug ?? null,
        expiresAt
      );
      return Response.json({ code, expiresAt });
    }

    if (path === '/internal/pair/poll' && request.method === 'GET') {
      const code = url.searchParams.get('code') ?? '';
      const row = this.sql.exec('SELECT * FROM pairing_codes WHERE code = ?', code).toArray()[0];
      if (!row) return Response.json({ status: 'not_found' }, { status: 404 });
      if (Date.parse(String(row.expires_at)) < Date.now()) {
        return Response.json({ status: 'expired' }, { status: 410 });
      }
      if (!row.approved_token) {
        return Response.json({ status: 'pending' });
      }
      const token = String(row.approved_token);
      this.sql.exec('DELETE FROM pairing_codes WHERE code = ?', code);
      return Response.json({ status: 'approved', deviceToken: token, deviceId: String(row.device_id) });
    }

    if (path === '/internal/pair/approve' && request.method === 'POST') {
      const { code } = (await request.json()) as { code: string };
      const row = this.sql.exec('SELECT * FROM pairing_codes WHERE code = ?', code).toArray()[0];
      if (!row) return Response.json({ error: 'Pairing code not found' }, { status: 404 });
      if (Date.parse(String(row.expires_at)) < Date.now()) {
        return Response.json({ error: 'Pairing code expired' }, { status: 410 });
      }
      const plainToken = `ragy_${toHex(randomBytes(24))}`;
      const tokenHash = await sha256Hex(plainToken);
      const now = this.nowIso();
      this.sql.exec(
        'INSERT OR REPLACE INTO devices (id, name, role, hostname, os, arch, status, vm_slug, last_seen_at, paired_at, revoked, token_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)',
        String(row.device_id),
        String(row.device_name),
        String(row.role),
        String(row.hostname),
        String(row.os),
        String(row.arch),
        'offline',
        row.vm_slug ? String(row.vm_slug) : null,
        now,
        now,
        tokenHash
      );
      this.sql.exec('UPDATE pairing_codes SET approved_token = ? WHERE code = ?', plainToken, code);
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true, deviceId: String(row.device_id) });
    }

    if (path.startsWith('/internal/devices/') && path.endsWith('/revoke') && request.method === 'POST') {
      const deviceId = path.split('/')[3]!;
      this.sql.exec('UPDATE devices SET revoked = 1, status = ? WHERE id = ?', 'offline', deviceId);
      for (const ws of this.ctx.getWebSockets(`device:${deviceId}`)) {
        ws.close(4001, 'Device revoked');
      }
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true });
    }

    if (path === '/internal/buckets' && request.method === 'POST') {
      const input = R2BucketInputSchema.parse(await request.json());
      const encKey = requireEncryptionKey(this.env.ENCRYPTION_KEY);
      const id = this.newId('r2');
      const endpoint = resolveR2Endpoint(input.accountId, input.endpoint);
      const encryptedCreds = await sealSecret(
        { accessKeyId: input.accessKeyId, secretAccessKey: input.secretAccessKey },
        encKey
      );
      const existing = this.listBucketsPublic();
      const isPrimary = input.isPrimary || existing.length === 0;
      if (isPrimary) {
        this.sql.exec('UPDATE r2_buckets SET is_primary = 0');
      }
      this.sql.exec(
        'INSERT INTO r2_buckets (id, label, account_id, endpoint, bucket_name, encrypted_creds, quota_limit_gb, used_bytes, priority, is_primary, soft_threshold_pct, retention_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)',
        id,
        input.label,
        input.accountId ?? '',
        endpoint,
        input.bucketName,
        encryptedCreds,
        input.quotaLimitGB,
        input.priority,
        isPrimary ? 1 : 0,
        input.softThresholdPct,
        JSON.stringify(input.retentionPolicy),
        this.nowIso()
      );
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true, id });
    }

    if (path.startsWith('/internal/buckets/') && request.method === 'DELETE') {
      const id = path.split('/')[3]!;
      this.sql.exec('DELETE FROM r2_buckets WHERE id = ?', id);
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true });
    }

    if (path === '/internal/buckets/credentials' && request.method === 'GET') {
      const buckets = await this.listBucketsWithCreds();
      return Response.json({ buckets });
    }

    if (path === '/internal/projects' && request.method === 'POST') {
      const input = ProjectCreateInputSchema.parse(await request.json());
      const buckets = this.listBucketsPublic();
      const type = input.type ?? (input.originUrl ? 'git' : 'folder');
      let bucketId = input.bucketId;
      let overflowReason: string | undefined;
      if (!bucketId) {
        const selected = selectBucketForNewProject(buckets);
        if (selected) {
          bucketId = selected.bucket.id;
          if (selected.overflowed) {
            overflowReason = selected.reason;
            await this.emitAlert('r2_quota_warning', 'Auto-Overflow Routing Active', selected.reason);
          }
        } else if (type === 'folder') {
          return Response.json(
            { error: 'No R2 buckets configured. Add a primary R2 bucket first.' },
            { status: 400 }
          );
        } else {
          bucketId = 'git-only';
        }
      }
      const id = this.newId('prj');
      const name = input.name ?? (input.localPath.split('/').filter(Boolean).pop() || 'project');
      const vmPath = input.vmPath ?? `/home/ubuntu/projects/${name}`;
      this.sql.exec(
        'INSERT INTO projects (id, name, type, local_path, vm_path, origin_url, branch, bucket_id, sync_status, env_files_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        id,
        name,
        type,
        input.localPath,
        vmPath,
        input.originUrl ?? null,
        input.branch ?? null,
        bucketId,
        'uninitialized',
        JSON.stringify(input.envFiles ?? ['.env'])
      );
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true, id, bucketId, overflowReason });
    }

    if (path.startsWith('/internal/projects/') && request.method === 'PATCH') {
      const id = path.split('/')[3]!;
      const body = (await request.json()) as {
        bucketId?: string;
        syncStatus?: string;
        lastSyncedAt?: string;
        originUrl?: string;
        branch?: string;
      };
      if (body.bucketId) {
        this.sql.exec('UPDATE projects SET bucket_id = ? WHERE id = ?', body.bucketId, id);
      }
      if (body.syncStatus) {
        this.sql.exec('UPDATE projects SET sync_status = ? WHERE id = ?', body.syncStatus, id);
      }
      if (body.lastSyncedAt) {
        this.sql.exec('UPDATE projects SET last_synced_at = ? WHERE id = ?', body.lastSyncedAt, id);
      }
      if (body.originUrl !== undefined) {
        this.sql.exec('UPDATE projects SET origin_url = ? WHERE id = ?', body.originUrl, id);
      }
      if (body.branch !== undefined) {
        this.sql.exec('UPDATE projects SET branch = ? WHERE id = ?', body.branch, id);
      }
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true });
    }

    if (path.startsWith('/internal/projects/') && request.method === 'DELETE') {
      const id = path.split('/')[3]!;
      this.sql.exec('DELETE FROM projects WHERE id = ?', id);
      this.sql.exec('DELETE FROM env_blobs WHERE project_id = ?', id);
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true });
    }

    if (path.startsWith('/internal/env/') && request.method === 'GET') {
      const projectId = path.split('/')[3]!;
      const rows = this.sql.exec('SELECT * FROM env_blobs WHERE project_id = ?', projectId).toArray();
      const blobs: EnvFileBlobMetadata[] = rows.map((r) => ({
        projectId: String(r.project_id),
        filename: String(r.filename),
        sha256: String(r.sha256),
        updatedAt: String(r.updated_at),
        updatedByDeviceId: String(r.updated_by_device_id),
        ciphertext: String(r.ciphertext),
      }));
      return Response.json({ blobs });
    }

    if (path.startsWith('/internal/env/') && request.method === 'PUT') {
      const projectId = path.split('/')[3]!;
      const body = (await request.json()) as Omit<EnvFileBlobMetadata, 'projectId'>;
      this.sql.exec(
        'INSERT OR REPLACE INTO env_blobs (project_id, filename, sha256, updated_at, updated_by_device_id, ciphertext) VALUES (?, ?, ?, ?, ?, ?)',
        projectId,
        body.filename,
        body.sha256,
        body.updatedAt ?? this.nowIso(),
        body.updatedByDeviceId,
        body.ciphertext
      );
      return Response.json({ ok: true });
    }

    if (path === '/internal/vms' && request.method === 'POST') {
      const body = (await request.json()) as Partial<VmRecord> & { slug: string };
      const now = Date.now();
      const existing = this.listVms();
      const isPrimary = body.primary ?? existing.length === 0;
      if (isPrimary) this.sql.exec('UPDATE vms SET is_primary = 0');
      const vm = VmRecordSchema.parse({
        id: body.id ?? this.newId('vm'),
        slug: body.slug,
        snapshot: body.snapshot ?? 'freestyle/ubuntu',
        team: body.team,
        status: body.status ?? 'offline',
        primary: isPrimary,
        createdAt: body.createdAt ?? new Date(now).toISOString(),
        expiresAt: body.expiresAt ?? new Date(now + THIRTY_DAYS_MS).toISOString(),
        backupIntervalMin: body.backupIntervalMin ?? 30,
        activeAccount: body.activeAccount,
        agyPatched: body.agyPatched ?? false,
        tmuxRunning: body.tmuxRunning ?? false,
        lastBackupAt: body.lastBackupAt,
        deviceId: body.deviceId,
      });
      this.sql.exec(
        'INSERT OR REPLACE INTO vms (id, slug, snapshot, team, status, is_primary, created_at, expires_at, backup_interval_min, active_account, agy_patched, tmux_running, last_backup_at, device_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        vm.id,
        vm.slug,
        vm.snapshot,
        vm.team ?? null,
        vm.status,
        vm.primary ? 1 : 0,
        vm.createdAt,
        vm.expiresAt,
        vm.backupIntervalMin,
        vm.activeAccount ?? null,
        vm.agyPatched ? 1 : 0,
        vm.tmuxRunning ? 1 : 0,
        vm.lastBackupAt ?? null,
        vm.deviceId ?? null
      );
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true, vm });
    }

    if (path.startsWith('/internal/vms/') && request.method === 'DELETE') {
      const id = path.split('/')[3]!;
      this.sql.exec('DELETE FROM vms WHERE id = ? OR slug = ?', id, id);
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true });
    }

    if (path === '/internal/settings' && request.method === 'GET') {
      return Response.json(this.getSettings());
    }

    if (path === '/internal/settings' && request.method === 'PUT') {
      const body = (await request.json()) as IntegrationSettings;
      this.sql.exec(
        "INSERT OR REPLACE INTO settings (key, value) VALUES ('integrations', ?)",
        JSON.stringify(body)
      );
      return Response.json({ ok: true });
    }

    if (path === '/internal/jobs' && request.method === 'POST') {
      const body = (await request.json()) as {
        jobType: JobType;
        targetId?: string;
        deviceId?: string;
        dryRun?: boolean;
        force?: boolean;
        params?: Record<string, unknown>;
      };
      const result = await this.dispatchJob({
        jobType: body.jobType,
        targetId: body.targetId,
        deviceId: body.deviceId,
        dryRun: body.dryRun,
        force: body.force,
        extraParams: body.params,
      });
      return Response.json(result, { status: result.ok ? 200 : 409 });
    }

    if (path === '/internal/pair/bootstrap' && request.method === 'POST') {
      const body = (await request.json()) as {
        deviceId: string;
        deviceName: string;
        role: 'client' | 'vm';
        hostname: string;
        os: string;
        arch: string;
        vmSlug?: string;
      };
      const plainToken = `ragy_${toHex(randomBytes(24))}`;
      const tokenHash = await sha256Hex(plainToken);
      const now = this.nowIso();
      let effectiveDeviceId = body.deviceId;
      if (body.role === 'vm') {
        const existing = this.sql
          .exec('SELECT id FROM devices WHERE role = ? AND name = ? LIMIT 1', 'vm', body.deviceName)
          .toArray()[0];
        if (existing?.id) {
          effectiveDeviceId = String(existing.id);
        }
      }
      this.sql.exec(
        'INSERT OR REPLACE INTO devices (id, name, role, hostname, os, arch, status, vm_slug, last_seen_at, paired_at, revoked, token_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)',
        effectiveDeviceId,
        body.deviceName,
        body.role,
        body.hostname,
        body.os,
        body.arch,
        'offline',
        body.vmSlug ?? null,
        now,
        now,
        tokenHash
      );
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true, deviceToken: plainToken, deviceId: effectiveDeviceId });
    }

    if (path.startsWith('/internal/accounts/') && request.method === 'GET') {
      const name = decodeURIComponent(path.split('/')[3]!);
      const row = this.sql.exec('SELECT * FROM agy_accounts WHERE name = ?', name).toArray()[0];
      if (!row) return Response.json({ error: 'Account not found' }, { status: 404 });
      return Response.json({
        name: String(row.name),
        label: row.label ? String(row.label) : undefined,
        active: Boolean(row.active),
        updatedAt: String(row.updated_at),
        fileCount: Number(row.file_count),
        encryptedBundle: row.encrypted_bundle ? String(row.encrypted_bundle) : undefined,
      });
    }

    if (path.startsWith('/internal/accounts/') && request.method === 'PUT') {
      const name = decodeURIComponent(path.split('/')[3]!);
      const body = (await request.json()) as {
        label?: string;
        active?: boolean;
        fileCount?: number;
        encryptedBundle?: string;
      };
      if (body.active) this.sql.exec('UPDATE agy_accounts SET active = 0');
      this.sql.exec('DELETE FROM deleted_agy_accounts WHERE name = ?', name);
      this.sql.exec(
        `INSERT INTO agy_accounts (name, label, active, updated_at, file_count, encrypted_bundle)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           label = COALESCE(excluded.label, agy_accounts.label),
           active = excluded.active,
           updated_at = excluded.updated_at,
           file_count = excluded.file_count,
           encrypted_bundle = COALESCE(excluded.encrypted_bundle, agy_accounts.encrypted_bundle)`,
        name,
        body.label ?? null,
        body.active ? 1 : 0,
        this.nowIso(),
        body.fileCount ?? 0,
        body.encryptedBundle ?? null
      );
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true });
    }

    if (path.startsWith('/internal/accounts/') && request.method === 'DELETE') {
      const name = decodeURIComponent(path.split('/')[3]!);
      this.sql.exec('DELETE FROM agy_accounts WHERE name = ?', name);
      this.sql.exec('INSERT OR REPLACE INTO deleted_agy_accounts (name, deleted_at) VALUES (?, ?)', name, this.nowIso());
      for (const dev of this.listDevices()) {
        if (dev.status !== 'offline') {
          this.sendToAgent(dev.id, { type: 'account:delete', name });
        }
      }
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true });
    }

    if (path === '/internal/github-vault' && request.method === 'GET') {
      const includeSecrets = url.searchParams.get('includeSecrets') === '1';
      const activeAccountRow = this.sql.exec('SELECT * FROM github_accounts WHERE active = 1 LIMIT 1').toArray()[0];
      const row = activeAccountRow ?? this.sql.exec("SELECT * FROM github_vault WHERE id = 'default'").toArray()[0];
      if (!row) {
        return Response.json({ configured: false });
      }
      if (!includeSecrets) {
        return Response.json({
          configured: true,
          username: row.username ? String(row.username) : undefined,
          updatedAt: String(row.updated_at),
        });
      }
      const encKey = requireEncryptionKey(this.env.ENCRYPTION_KEY);
      const secrets = await unsealSecret<{
        username?: string;
        pat?: string;
        sshPrivateKey?: string;
        sshPublicKey?: string;
        gitconfig?: string;
      }>(String(row.encrypted_json), encKey);
      return Response.json({
        configured: true,
        updatedAt: String(row.updated_at),
        ...secrets,
      });
    }

    if (path === '/internal/github-vault' && request.method === 'PUT') {
      const body = (await request.json()) as {
        username?: string;
        pat?: string;
        sshPrivateKey?: string;
        sshPublicKey?: string;
        gitconfig?: string;
      };
      const encKey = requireEncryptionKey(this.env.ENCRYPTION_KEY);
      const sealed = await sealSecret(body, encKey);
      const now = this.nowIso();
      this.sql.exec(
        "INSERT OR REPLACE INTO github_vault (id, encrypted_json, username, updated_at) VALUES ('default', ?, ?, ?)",
        sealed,
        body.username ?? null,
        now
      );
      if (body.username) {
        const id = `gh_${body.username}`;
        this.sql.exec('UPDATE github_accounts SET active = 0');
        this.sql.exec(
          'INSERT OR REPLACE INTO github_accounts (id, username, active, encrypted_json, updated_at) VALUES (?, ?, 1, ?, ?)',
          id,
          body.username,
          sealed,
          now
        );
      }
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true });
    }

    if (path === '/internal/github/accounts' && request.method === 'POST') {
      const body = (await request.json()) as {
        username: string;
        pat?: string;
        sshPrivateKey?: string;
        sshPublicKey?: string;
        gitconfig?: string;
        active?: boolean;
      };
      const encKey = requireEncryptionKey(this.env.ENCRYPTION_KEY);
      const sealed = await sealSecret(body, encKey);
      const now = this.nowIso();
      const id = `gh_${body.username}`;
      const makeActive = body.active ?? true;
      if (makeActive) {
        this.sql.exec('UPDATE github_accounts SET active = 0');
        this.sql.exec(
          "INSERT OR REPLACE INTO github_vault (id, encrypted_json, username, updated_at) VALUES ('default', ?, ?, ?)",
          sealed,
          body.username,
          now
        );
      }
      this.sql.exec(
        'INSERT OR REPLACE INTO github_accounts (id, username, active, encrypted_json, updated_at) VALUES (?, ?, ?, ?, ?)',
        id,
        body.username,
        makeActive ? 1 : 0,
        sealed,
        now
      );
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true, id, username: body.username });
    }

    if (path.startsWith('/internal/github/accounts/') && path.endsWith('/switch') && request.method === 'POST') {
      const id = decodeURIComponent(path.split('/')[4]!);
      const row = this.sql.exec('SELECT * FROM github_accounts WHERE id = ?', id).toArray()[0];
      if (!row) return Response.json({ error: 'GitHub account not found' }, { status: 404 });
      this.sql.exec('UPDATE github_accounts SET active = 0');
      this.sql.exec('UPDATE github_accounts SET active = 1 WHERE id = ?', id);
      this.sql.exec(
        "INSERT OR REPLACE INTO github_vault (id, encrypted_json, username, updated_at) VALUES ('default', ?, ?, ?)",
        String(row.encrypted_json),
        String(row.username),
        this.nowIso()
      );
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true, id, username: String(row.username) });
    }

    if (path.startsWith('/internal/github/accounts/') && request.method === 'DELETE') {
      const id = decodeURIComponent(path.split('/')[4]!);
      const row = this.sql.exec('SELECT active FROM github_accounts WHERE id = ?', id).toArray()[0];
      this.sql.exec('DELETE FROM github_accounts WHERE id = ?', id);
      if (row && Boolean(row.active)) {
        const nextRow = this.sql.exec('SELECT * FROM github_accounts ORDER BY updated_at DESC LIMIT 1').toArray()[0];
        if (nextRow) {
          this.sql.exec('UPDATE github_accounts SET active = 1 WHERE id = ?', String(nextRow.id));
          this.sql.exec(
            "INSERT OR REPLACE INTO github_vault (id, encrypted_json, username, updated_at) VALUES ('default', ?, ?, ?)",
            String(nextRow.encrypted_json),
            String(nextRow.username),
            this.nowIso()
          );
        } else {
          this.sql.exec("DELETE FROM github_vault WHERE id = 'default'");
        }
      }
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true });
    }

    if (path.startsWith('/internal/alerts/') && path.endsWith('/dismiss') && request.method === 'POST') {
      const id = path.split('/')[3]!;
      this.sql.exec('UPDATE alerts SET dismissed = 1 WHERE id = ?', id);
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true });
    }

    if (path === '/internal/cloudflare/oauth/state' && request.method === 'POST') {
      const body = (await request.json()) as {
        state: string;
        codeVerifier: string;
        redirectUri: string;
      };
      this.sql.exec(
        'INSERT OR REPLACE INTO cloudflare_oauth_states (state, code_verifier, redirect_uri, created_at) VALUES (?, ?, ?, ?)',
        body.state,
        body.codeVerifier,
        body.redirectUri,
        this.nowIso()
      );
      return Response.json({ ok: true });
    }

    if (path === '/internal/cloudflare/oauth/consume' && request.method === 'POST') {
      const { state } = (await request.json()) as { state: string };
      const row = this.sql
        .exec('SELECT code_verifier, redirect_uri FROM cloudflare_oauth_states WHERE state = ?', state)
        .toArray()[0];
      if (!row) {
        return Response.json({ error: 'Invalid or expired OAuth state' }, { status: 400 });
      }
      this.sql.exec('DELETE FROM cloudflare_oauth_states WHERE state = ?', state);
      return Response.json({
        codeVerifier: String(row.code_verifier),
        redirectUri: String(row.redirect_uri),
      });
    }

    if (path === '/internal/cloudflare/accounts' && request.method === 'POST') {
      const body = (await request.json()) as {
        accountId: string;
        accountName?: string;
        accessToken: string;
        refreshToken?: string;
        expiresAt?: string;
      };
      const encKey = requireEncryptionKey(this.env.ENCRYPTION_KEY);
      const sealed = await sealSecret(
        {
          accessToken: body.accessToken,
          refreshToken: body.refreshToken,
          expiresAt: body.expiresAt,
        },
        encKey
      );
      const id = `cf_${body.accountId}`;
      this.sql.exec(
        'INSERT OR REPLACE INTO cloudflare_accounts (id, account_id, account_name, encrypted_json, updated_at) VALUES (?, ?, ?, ?, ?)',
        id,
        body.accountId,
        body.accountName ?? null,
        sealed,
        this.nowIso()
      );
      return Response.json({ ok: true, id, accountId: body.accountId });
    }

    if (path === '/internal/cloudflare/accounts' && request.method === 'GET') {
      const rows = this.sql
        .exec('SELECT id, account_id, account_name, updated_at FROM cloudflare_accounts ORDER BY updated_at DESC')
        .toArray();
      return Response.json({
        accounts: rows.map((r) => ({
          id: String(r.id),
          accountId: String(r.account_id),
          accountName: r.account_name ? String(r.account_name) : undefined,
          updatedAt: String(r.updated_at),
        })),
      });
    }

    return new Response('Not Found', { status: 404 });
  }
}
