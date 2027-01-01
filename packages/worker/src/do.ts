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
  TelegramAllowedId,
  TelegramBotConfigPublic,
  TelegramContentItem,
  TelegramIdSchema,
  FolderNameSchema,
  UiToWorkerMessageSchema,
  UserPublic,
  UserRole,
  VmRecord,
  VmRecordSchema,
  WorkerToAgentMessage,
  WorkerToUiMessage,
  randomBytes,
  sha256Hex,
  toHex,
} from '@remote-agy/core';
import { hashPassword, verifyPasswordHash } from './auth.js';
import type { WorkerEnv } from './env.js';
import { freestyleDeleteVm } from './freestyle.js';
import { sendTelegramAlert } from './notify.js';
import { bucketUsagePct, resolveR2Endpoint, selectBucketForNewProject } from './routing.js';
import {
  answerTelegramCallback,
  buildFolderMenuPayload,
  editTelegramMessage,
  extractTelegramContent,
  sanitizeTelegramSubpath,
  sendTelegramReply,
  TELEGRAM_PERSISTENT_KEYBOARD,
  telegramApi,
  type TelegramUpdate,
} from './telegram.js';
import { requireEncryptionKey, sealSecret, unsealSecret } from './vault.js';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const FIVE_DAYS_MS = 5 * 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

export class ControlPlaneDO extends DurableObject<WorkerEnv> {
  private sql: SqlStorage;
  private pendingMigrations = new Map<string, { oldSlug: string; newSlug: string }>();
  private pendingSyncAll = new Set<string>();
  private pendingTelegramRpc = new Map<string, (payload: unknown) => void>();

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
        device_id TEXT,
        owner_user_id TEXT,
        managed INTEGER NOT NULL DEFAULT 0,
        is_migration_temp INTEGER NOT NULL DEFAULT 0,
        delete_after TEXT
      );

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        password_salt TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user',
        max_vms INTEGER NOT NULL DEFAULT 1,
        disabled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS device_token_routes (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        device_id TEXT,
        created_at TEXT NOT NULL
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

      CREATE TABLE IF NOT EXISTS telegram_config (
        id TEXT PRIMARY KEY,
        bot_token_enc TEXT,
        webhook_secret TEXT NOT NULL,
        bot_username TEXT,
        bot_name TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        folder_name TEXT NOT NULL DEFAULT 'TelContent',
        target_device_id TEXT,
        webhook_url TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS telegram_allowed_ids (
        id TEXT PRIMARY KEY,
        label TEXT,
        added_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS telegram_items (
        id TEXT PRIMARY KEY,
        telegram_message_id INTEGER NOT NULL,
        sender_id TEXT NOT NULL,
        sender_username TEXT,
        sender_name TEXT,
        chat_id TEXT NOT NULL,
        content_type TEXT NOT NULL,
        text TEXT,
        caption TEXT,
        file_id TEXT,
        file_name TEXT,
        mime_type TEXT,
        file_size INTEGER,
        folder_name TEXT NOT NULL,
        subpath TEXT NOT NULL DEFAULT '',
        target_device_id TEXT,
        saved_path TEXT,
        status TEXT NOT NULL,
        error TEXT,
        created_at TEXT NOT NULL,
        delivered_at TEXT
      );

      CREATE TABLE IF NOT EXISTS telegram_user_state (
        chat_id TEXT PRIMARY KEY,
        current_subpath TEXT NOT NULL DEFAULT '',
        awaiting_action TEXT,
        last_dirs_json TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS telegram_reply_batches (
        chat_id TEXT PRIMARY KEY,
        display_path TEXT NOT NULL,
        sent_count INTEGER NOT NULL DEFAULT 0,
        queued_count INTEGER NOT NULL DEFAULT 0,
        flush_at INTEGER NOT NULL
      );
    `);

    for (const colDef of [
      "subpath TEXT NOT NULL DEFAULT ''",
      'media_group_id TEXT',
      'forwarded_from TEXT',
      'reply_to_message_id INTEGER',
      'reply_to_file TEXT',
      'reply_to_media_group_id TEXT',
    ]) {
      try {
        this.sql.exec(`ALTER TABLE telegram_items ADD COLUMN ${colDef}`);
      } catch {
        // Column already exists
      }
    }
    for (const colDef of [
      'owner_user_id TEXT',
      'managed INTEGER NOT NULL DEFAULT 0',
      'is_migration_temp INTEGER NOT NULL DEFAULT 0',
      'delete_after TEXT',
    ]) {
      try {
        this.sql.exec(`ALTER TABLE vms ADD COLUMN ${colDef}`);
      } catch {
        // Column already exists
      }
    }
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

  private resolveDeviceVmSlug(device: { role: string; vmSlug?: string; name: string }): string | undefined {
    if (device.role !== 'vm') return undefined;
    if (device.vmSlug) return device.vmSlug;
    return device.name.startsWith('vm:') ? device.name.slice(3) : device.name;
  }

  private listVms(): VmRecord[] {
    const now = Date.now();
    const onlineVmSlugs = new Set(
      this.sql
        .exec("SELECT name, vm_slug FROM devices WHERE role = 'vm' AND status != 'offline' AND revoked = 0")
        .toArray()
        .map((d) => {
          if (d.vm_slug) return String(d.vm_slug);
          const name = String(d.name ?? '');
          return name.startsWith('vm:') ? name.slice(3) : name;
        })
        .filter(Boolean)
    );
    const rows = this.sql.exec('SELECT * FROM vms ORDER BY is_primary DESC, created_at DESC').toArray();
    return rows.map((r) => {
      const slug = String(r.slug);
      const expiresAt = String(r.expires_at);
      let status = String(r.status) as VmRecord['status'];
      if (onlineVmSlugs.has(slug) && (status === 'offline' || status === 'provisioning')) {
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
        backupIntervalMin: 360 as unknown as 30 | 60 | 180,
        activeAccount: r.active_account ? String(r.active_account) : undefined,
        agyPatched: Boolean(r.agy_patched),
        tmuxRunning: Boolean(r.tmux_running),
        lastBackupAt: r.last_backup_at ? String(r.last_backup_at) : undefined,
        deviceId: r.device_id ? String(r.device_id) : undefined,
        ownerUserId: r.owner_user_id ? String(r.owner_user_id) : undefined,
        managed: Boolean(r.managed),
        isMigrationTemp: Boolean(r.is_migration_temp),
        deleteAfter: r.delete_after ? String(r.delete_after) : undefined,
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

  private listTelegramAllowedIds(): TelegramAllowedId[] {
    const rows = this.sql
      .exec('SELECT id, label, added_at FROM telegram_allowed_ids ORDER BY added_at DESC')
      .toArray();
    return rows.map((r) => ({
      id: String(r.id),
      label: r.label ? String(r.label) : undefined,
      addedAt: String(r.added_at),
    }));
  }

  private getTelegramConfigRow(): {
    botTokenEnc?: string;
    webhookSecret: string;
    botUsername?: string;
    botName?: string;
    enabled: boolean;
    folderName: string;
    targetDeviceId?: string;
    webhookUrl?: string;
    updatedAt?: string;
  } | null {
    const row = this.sql.exec("SELECT * FROM telegram_config WHERE id = 'default'").toArray()[0];
    if (!row) return null;
    return {
      botTokenEnc: row.bot_token_enc ? String(row.bot_token_enc) : undefined,
      webhookSecret: String(row.webhook_secret),
      botUsername: row.bot_username ? String(row.bot_username) : undefined,
      botName: row.bot_name ? String(row.bot_name) : undefined,
      enabled: Boolean(row.enabled),
      folderName: row.folder_name ? String(row.folder_name) : 'TelContent',
      targetDeviceId: row.target_device_id ? String(row.target_device_id) : undefined,
      webhookUrl: row.webhook_url ? String(row.webhook_url) : undefined,
      updatedAt: row.updated_at ? String(row.updated_at) : undefined,
    };
  }

  private async getTelegramBotToken(): Promise<string | null> {
    const row = this.getTelegramConfigRow();
    if (!row?.botTokenEnc) return null;
    const key = requireEncryptionKey(this.env.ENCRYPTION_KEY);
    const data = await unsealSecret<{ botToken: string }>(row.botTokenEnc, key);
    return data.botToken || null;
  }

  private getTelegramConfigPublic(): TelegramBotConfigPublic {
    const row = this.getTelegramConfigRow();
    return {
      configured: Boolean(row?.botTokenEnc),
      enabled: row ? row.enabled : true,
      botUsername: row?.botUsername,
      botName: row?.botName,
      folderName: row?.folderName ?? 'TelContent',
      targetDeviceId: row?.targetDeviceId,
      webhookUrl: row?.webhookUrl,
      allowedIds: this.listTelegramAllowedIds(),
      updatedAt: row?.updatedAt,
    };
  }

  private listTelegramItems(limit = 100): TelegramContentItem[] {
    const rows = this.sql
      .exec('SELECT * FROM telegram_items ORDER BY created_at DESC LIMIT ?', limit)
      .toArray();
    return rows.map((r) => ({
      id: String(r.id),
      telegramMessageId: Number(r.telegram_message_id),
      senderId: String(r.sender_id),
      senderUsername: r.sender_username ? String(r.sender_username) : undefined,
      senderName: r.sender_name ? String(r.sender_name) : undefined,
      chatId: String(r.chat_id),
      contentType: String(r.content_type) as TelegramContentItem['contentType'],
      text: r.text ? String(r.text) : undefined,
      caption: r.caption ? String(r.caption) : undefined,
      fileId: r.file_id ? String(r.file_id) : undefined,
      fileName: r.file_name ? String(r.file_name) : undefined,
      mimeType: r.mime_type ? String(r.mime_type) : undefined,
      fileSize: r.file_size !== null && r.file_size !== undefined ? Number(r.file_size) : undefined,
      mediaGroupId: r.media_group_id ? String(r.media_group_id) : undefined,
      forwardedFrom: r.forwarded_from ? String(r.forwarded_from) : undefined,
      replyToMessageId:
        r.reply_to_message_id !== null && r.reply_to_message_id !== undefined
          ? Number(r.reply_to_message_id)
          : undefined,
      replyToFile: r.reply_to_file ? String(r.reply_to_file) : undefined,
      replyToMediaGroupId: r.reply_to_media_group_id ? String(r.reply_to_media_group_id) : undefined,
      folderName: String(r.folder_name),
      subpath: r.subpath ? String(r.subpath) : '',
      targetDeviceId: r.target_device_id ? String(r.target_device_id) : undefined,
      savedPath: r.saved_path ? String(r.saved_path) : undefined,
      status: String(r.status) as TelegramContentItem['status'],
      error: r.error ? String(r.error) : undefined,
      createdAt: String(r.created_at),
      deliveredAt: r.delivered_at ? String(r.delivered_at) : undefined,
    }));
  }

  private getTelegramUserState(chatId: string): {
    chatId: string;
    currentSubpath: string;
    awaitingAction: string | null;
    lastDirs: string[];
  } {
    const row = this.sql
      .exec('SELECT * FROM telegram_user_state WHERE chat_id = ?', chatId)
      .toArray()[0];
    if (!row) {
      return { chatId, currentSubpath: '', awaitingAction: null, lastDirs: [] };
    }
    let lastDirs: string[] = [];
    if (row.last_dirs_json) {
      try {
        const parsed = JSON.parse(String(row.last_dirs_json));
        if (Array.isArray(parsed)) lastDirs = parsed.map(String);
      } catch {
        // ignore
      }
    }
    return {
      chatId,
      currentSubpath: row.current_subpath ? String(row.current_subpath) : '',
      awaitingAction: row.awaiting_action ? String(row.awaiting_action) : null,
      lastDirs,
    };
  }

  private saveTelegramUserState(
    chatId: string,
    patch: { currentSubpath?: string; awaitingAction?: string | null; lastDirs?: string[] }
  ): void {
    const cur = this.getTelegramUserState(chatId);
    const nextSubpath = patch.currentSubpath !== undefined ? patch.currentSubpath : cur.currentSubpath;
    const nextAction = patch.awaitingAction !== undefined ? patch.awaitingAction : cur.awaitingAction;
    const nextDirs = patch.lastDirs !== undefined ? patch.lastDirs : cur.lastDirs;
    this.sql.exec(
      `INSERT OR REPLACE INTO telegram_user_state (chat_id, current_subpath, awaiting_action, last_dirs_json, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
      chatId,
      nextSubpath,
      nextAction ?? null,
      JSON.stringify(nextDirs),
      this.nowIso()
    );
  }

  private async callAgentTelegramRpc<T>(
    deviceId: string,
    msg: WorkerToAgentMessage,
    requestId: string,
    timeoutMs = 8000
  ): Promise<T | null> {
    return new Promise<T | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingTelegramRpc.delete(requestId);
        resolve(null);
      }, timeoutMs);

      this.pendingTelegramRpc.set(requestId, (payload) => {
        clearTimeout(timer);
        resolve(payload as T);
      });

      const sent = this.sendToAgent(deviceId, msg);
      if (!sent) {
        clearTimeout(timer);
        this.pendingTelegramRpc.delete(requestId);
        resolve(null);
      }
    });
  }

  private async loadTelegramMenuForChat(
    chatId: string,
    folderName: string,
    preferredDeviceId?: string
  ): Promise<{ text: string; reply_markup: Record<string, unknown> }> {
    const state = this.getTelegramUserState(chatId);
    const target = this.resolveTelegramTargetDevice(preferredDeviceId);
    if (!target) {
      return buildFolderMenuPayload({
        folderName,
        currentSubpath: state.currentSubpath,
        dirs: state.lastDirs,
        serverOnline: false,
      });
    }

    const requestId = this.newId('tgrpc');
    const res = await this.callAgentTelegramRpc<{ dirs: string[]; error?: string }>(
      target.id,
      {
        type: 'telegram:list_dirs',
        requestId,
        folderName,
        subpath: state.currentSubpath,
      },
      requestId
    );

    if (!res) {
      return buildFolderMenuPayload({
        folderName,
        currentSubpath: state.currentSubpath,
        dirs: state.lastDirs,
        serverOnline: true,
        error: 'پاسخی از سرور دریافت نشد (Timeout).',
      });
    }

    this.saveTelegramUserState(chatId, { lastDirs: res.dirs });
    return buildFolderMenuPayload({
      folderName,
      currentSubpath: state.currentSubpath,
      dirs: res.dirs,
      serverOnline: true,
      error: res.error,
    });
  }

  private resolveTelegramTargetDevice(preferredDeviceId?: string): Device | undefined {
    const devices = this.listDevices();
    if (preferredDeviceId) {
      return devices.find((d) => d.id === preferredDeviceId && d.status !== 'offline');
    }
    return devices.find((d) => d.role === 'vm' && d.status !== 'offline');
  }

  private deliverTelegramItem(item: TelegramContentItem): boolean {
    const target = this.resolveTelegramTargetDevice(item.targetDeviceId);
    if (!target) return false;
    const sent = this.sendToAgent(target.id, {
      type: 'telegram:deliver',
      item: {
        ...item,
        targetDeviceId: target.id,
      },
    });
    if (sent) {
      this.sql.exec(
        "UPDATE telegram_items SET status = 'delivering', target_device_id = ? WHERE id = ?",
        target.id,
        item.id
      );
    }
    return sent;
  }

  private flushQueuedTelegramItems(deviceId: string): void {
    const device = this.listDevices().find((d) => d.id === deviceId && d.status !== 'offline');
    if (!device) return;
    const cfg = this.getTelegramConfigRow();
    const defaultTargetId = cfg?.targetDeviceId;
    const queued = this.listTelegramItems(100).filter((item) => item.status === 'queued');
    let changed = false;
    for (const item of queued) {
      const effectiveTarget = item.targetDeviceId ?? defaultTargetId;
      const matches = effectiveTarget ? effectiveTarget === device.id : device.role === 'vm';
      if (!matches) continue;
      if (
        this.sendToAgent(device.id, {
          type: 'telegram:deliver',
          item: { ...item, targetDeviceId: device.id },
        })
      ) {
        this.sql.exec(
          "UPDATE telegram_items SET status = 'delivering', target_device_id = ? WHERE id = ?",
          device.id,
          item.id
        );
        changed = true;
      }
    }
    if (changed) {
      this.broadcastUi(this.buildStateSnapshot());
    }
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
      telegramConfig: this.getTelegramConfigPublic(),
      telegramItems: this.listTelegramItems(),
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
    const vmTargeted = new Set<JobType>([
      'account_save',
      'account_switch',
      'account_add',
      'backup_vm',
      'pull',
      'env_pull',
      'snapshot_restore',
      'restart_agy',
    ]);
    const clientTargeted = new Set<JobType>(['provision_vm', 'migrate_vm', 'fast_start_vm', 'delete_vm']);
    const serverOnlyJobs = new Set<JobType>(['pull', 'env_pull', 'snapshot_restore']);

    let effectiveJobType = params.jobType;
    let targetDevice: Device | undefined;
    const hasLiveSocket = (deviceId: string): boolean =>
      this.ctx.getWebSockets(`device:${deviceId}`).length > 0;

    // Heal any devices stuck as 'online' in SQLite whose WebSocket has already closed
    for (const d of devices) {
      if (d.status !== 'offline' && !hasLiveSocket(d.id)) {
        d.status = 'offline';
        this.sql.exec("UPDATE devices SET status = 'offline' WHERE id = ?", d.id);
      }
    }

    const onlineDevices = devices.filter((d) => d.status !== 'offline');
    if (params.deviceId) {
      targetDevice = onlineDevices.find((d) => d.id === params.deviceId);
    } else if (params.jobType === 'sync_all') {
      const onlineClient = onlineDevices.find((d) => d.role === 'client');
      const onlineVm = onlineDevices.find((d) => d.role === 'vm');
      if (onlineClient) {
        targetDevice = onlineClient;
        effectiveJobType = 'push';
      } else if (onlineVm) {
        targetDevice = onlineVm;
        effectiveJobType = 'backup_vm';
      }
    } else if (vmTargeted.has(params.jobType)) {
      targetDevice =
        onlineDevices.find((d) => d.role === 'vm' && (!params.targetId || d.vmSlug === params.targetId)) ??
        onlineDevices.find((d) => d.role === 'vm');
      if (!targetDevice && params.jobType === 'backup_vm') {
        targetDevice = onlineDevices.find((d) => d.role === 'client');
      }
    } else if (clientTargeted.has(params.jobType)) {
      targetDevice =
        onlineDevices.find((d) => d.role === 'client') ??
        onlineDevices.find((d) => d.role === 'vm');
    } else {
      targetDevice =
        onlineDevices.find((d) => d.role === 'client') ??
        onlineDevices[0];
    }

    if (!targetDevice) {
      const hint = vmTargeted.has(params.jobType)
        ? 'No online VM agent connected for this VM-targeted operation.'
        : 'No online agent connected. Start `ragy daemon start` on your client or VM.';
      return {
        ok: false,
        error: hint,
      };
    }

    if (targetDevice.role === 'client' && serverOnlyJobs.has(effectiveJobType)) {
      return {
        ok: false,
        error: `Job '${effectiveJobType}' to client is disabled. Everything is kept on the server and backup; only client-to-server push is allowed.`,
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
      this.sql.exec("UPDATE devices SET status = 'offline' WHERE id = ?", targetDevice.id);
      this.sql.exec(
        "UPDATE jobs SET status = 'failed', finished_at = ?, error = 'Failed to deliver job over WebSocket' WHERE id = ?",
        this.nowIso(),
        job.id
      );
      this.broadcastUi(this.buildStateSnapshot());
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
            const vmSlug = this.resolveDeviceVmSlug(updated);
            if (vmSlug) {
              if (agentMsg.data.type === 'agent:heartbeat' && typeof agentMsg.data.tmuxRunning === 'boolean') {
                this.sql.exec(
                  "UPDATE vms SET status = CASE WHEN status = 'provisioning' THEN status ELSE 'online' END, tmux_running = ? WHERE slug = ?",
                  agentMsg.data.tmuxRunning ? 1 : 0,
                  vmSlug
                );
              } else {
                this.sql.exec("UPDATE vms SET status = 'online' WHERE slug = ? AND status != 'provisioning'", vmSlug);
              }
            }
            this.broadcastUi({ type: 'event:device_update', device: updated });
          }
          if (agentMsg.data.type === 'agent:hello') {
            const deletedRows = this.sql.exec('SELECT name FROM deleted_agy_accounts').toArray();
            for (const dr of deletedRows) {
              this.sendToAgent(deviceId, { type: 'account:delete', name: String(dr.name) });
            }
            this.flushQueuedTelegramItems(deviceId);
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
            }
            if (job.status === 'succeeded' && job.type === 'push') {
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
        case 'telegram:deliver_result': {
          this.sql.exec(
            'UPDATE telegram_items SET status = ?, saved_path = ?, error = ?, delivered_at = ? WHERE id = ?',
            agentMsg.data.status,
            agentMsg.data.savedPath ?? null,
            agentMsg.data.error ?? null,
            agentMsg.data.deliveredAt,
            agentMsg.data.itemId
          );
          this.broadcastUi(this.buildStateSnapshot());
          break;
        }
        case 'telegram:dirs_result': {
          const cb = this.pendingTelegramRpc.get(agentMsg.data.requestId);
          if (cb) {
            this.pendingTelegramRpc.delete(agentMsg.data.requestId);
            cb({ dirs: agentMsg.data.dirs, error: agentMsg.data.error });
          }
          break;
        }
        case 'telegram:mkdir_result': {
          const cb = this.pendingTelegramRpc.get(agentMsg.data.requestId);
          if (cb) {
            this.pendingTelegramRpc.delete(agentMsg.data.requestId);
            cb({ ok: agentMsg.data.ok, subpath: agentMsg.data.subpath, error: agentMsg.data.error });
          }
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
          const vmSlug = this.resolveDeviceVmSlug(updated);
          if (vmSlug) {
            this.sql.exec("UPDATE vms SET status = 'offline', tmux_running = 0 WHERE slug = ? AND status = 'online'", vmSlug);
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
      return Response.json({
        ok: true,
        deviceId: String(row.device_id),
        deviceToken: plainToken,
        device: {
          id: String(row.device_id),
          name: String(row.device_name),
          role: String(row.role),
          hostname: String(row.hostname),
          os: String(row.os),
          arch: String(row.arch),
          vmSlug: row.vm_slug ? String(row.vm_slug) : null,
        },
      });
    }

    if (path === '/internal/devices/import' && request.method === 'POST') {
      const body = (await request.json()) as {
        token: string;
        device: { id: string; name: string; role: string; hostname: string; os: string; arch: string; vmSlug?: string | null };
      };
      const tokenHash = await sha256Hex(body.token);
      const now = this.nowIso();
      this.sql.exec(
        'INSERT OR REPLACE INTO devices (id, name, role, hostname, os, arch, status, vm_slug, last_seen_at, paired_at, revoked, token_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)',
        body.device.id,
        body.device.name,
        body.device.role,
        body.device.hostname,
        body.device.os,
        body.device.arch,
        'offline',
        body.device.vmSlug ?? null,
        now,
        now,
        tokenHash
      );
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true, deviceId: body.device.id });
    }

    if (path.startsWith('/internal/devices/') && path.endsWith('/revoke') && request.method === 'POST') {
      const deviceId = decodeURIComponent(path.split('/')[3]!);
      if (!deviceId || deviceId === 'null' || deviceId === 'undefined') {
        this.sql.exec("DELETE FROM devices WHERE id IS NULL OR id = 'null' OR id = 'undefined' OR id = ''");
      } else {
        this.sql.exec('DELETE FROM devices WHERE id = ?', deviceId);
      }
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
        backupIntervalMin: body.backupIntervalMin ?? 360,
        activeAccount: body.activeAccount,
        agyPatched: body.agyPatched ?? false,
        tmuxRunning: body.tmuxRunning ?? false,
        lastBackupAt: body.lastBackupAt,
        deviceId: body.deviceId,
        ownerUserId: body.ownerUserId,
        managed: body.managed ?? false,
        isMigrationTemp: body.isMigrationTemp ?? false,
        deleteAfter: body.deleteAfter,
      });
      this.sql.exec(
        'INSERT OR REPLACE INTO vms (id, slug, snapshot, team, status, is_primary, created_at, expires_at, backup_interval_min, active_account, agy_patched, tmux_running, last_backup_at, device_id, owner_user_id, managed, is_migration_temp, delete_after) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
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
        vm.deviceId ?? null,
        vm.ownerUserId ?? null,
        vm.managed ? 1 : 0,
        vm.isMigrationTemp ? 1 : 0,
        vm.deleteAfter ?? null
      );
      if (vm.deleteAfter) {
        await this.scheduleNextAlarm();
      }
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true, vm });
    }

    if (path.startsWith('/internal/vms/') && request.method === 'DELETE') {
      const id = path.split('/')[3]!;
      this.sql.exec('DELETE FROM vms WHERE id = ? OR slug = ?', id, id);
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true });
    }

    if (path.startsWith('/internal/vms/') && path.endsWith('/schedule-delete') && request.method === 'POST') {
      const id = path.split('/')[3]!;
      const body = (await request.json()) as { deleteAfter: string; isMigrationTemp?: boolean };
      this.sql.exec(
        'UPDATE vms SET delete_after = ?, is_migration_temp = ?, is_primary = 0 WHERE id = ? OR slug = ?',
        body.deleteAfter,
        body.isMigrationTemp === false ? 0 : 1,
        id,
        id
      );
      await this.scheduleNextAlarm();
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true });
    }

    // ---- Central Multi-Tenant Registry endpoints (called on __registry__ DO) ----
    if (path === '/internal/registry/bootstrap-admin' && request.method === 'POST') {
      const body = (await request.json()) as { username?: string; password?: string };
      const countRow = this.sql.exec('SELECT COUNT(*) AS cnt FROM users').toArray()[0];
      const count = Number(countRow?.cnt ?? 0);
      if (count === 0 && body.password) {
        const username = (body.username || 'admin').trim().toLowerCase();
        const { hash, salt } = await hashPassword(body.password);
        const nowIso = this.nowIso();
        this.sql.exec(
          'INSERT INTO users (id, username, password_hash, password_salt, role, max_vms, disabled, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)',
          'admin',
          username,
          hash,
          salt,
          'admin',
          1,
          nowIso
        );
      }
      return Response.json({ ok: true });
    }

    if (path === '/internal/registry/users' && request.method === 'GET') {
      const rows = this.sql.exec('SELECT id, username, role, max_vms, disabled, created_at FROM users ORDER BY created_at ASC').toArray();
      const users: UserPublic[] = rows.map((r) => ({
        id: String(r.id),
        username: String(r.username),
        role: (String(r.role) === 'admin' ? 'admin' : 'user') as UserRole,
        maxVms: Number(r.max_vms ?? 1),
        disabled: Boolean(r.disabled),
        createdAt: String(r.created_at),
      }));
      return Response.json({ users });
    }

    if (path === '/internal/registry/users' && request.method === 'POST') {
      const body = (await request.json()) as {
        username: string;
        password: string;
        role?: UserRole;
        maxVms?: number;
      };
      const username = body.username.trim().toLowerCase();
      const existing = this.sql.exec('SELECT id FROM users WHERE lower(username) = ?', username).toArray()[0];
      if (existing) {
        return Response.json({ error: 'Username already exists' }, { status: 409 });
      }
      const { hash, salt } = await hashPassword(body.password);
      const id = this.newId('usr');
      const role: UserRole = body.role === 'admin' ? 'admin' : 'user';
      const maxVms = Math.max(1, Math.min(10, Number(body.maxVms ?? 1)));
      const createdAt = this.nowIso();
      this.sql.exec(
        'INSERT INTO users (id, username, password_hash, password_salt, role, max_vms, disabled, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)',
        id,
        username,
        hash,
        salt,
        role,
        maxVms,
        createdAt
      );
      const user: UserPublic = { id, username, role, maxVms, disabled: false, createdAt };
      return Response.json({ ok: true, user });
    }

    if (path.startsWith('/internal/registry/users/') && request.method === 'DELETE') {
      const id = path.split('/')[4]!;
      if (id === 'admin') {
        return Response.json({ error: 'Cannot delete primary admin user' }, { status: 400 });
      }
      this.sql.exec('DELETE FROM users WHERE id = ?', id);
      this.sql.exec('DELETE FROM device_token_routes WHERE user_id = ?', id);
      return Response.json({ ok: true });
    }

    if (path.startsWith('/internal/registry/users/') && path.endsWith('/reset-password') && request.method === 'POST') {
      const id = path.split('/')[4]!;
      const body = (await request.json()) as { password: string };
      const { hash, salt } = await hashPassword(body.password);
      this.sql.exec('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?', hash, salt, id);
      return Response.json({ ok: true });
    }

    if (path === '/internal/registry/verify-login' && request.method === 'POST') {
      const body = (await request.json()) as { username?: string; password?: string };
      const username = (body.username ?? '').trim().toLowerCase();
      const password = body.password ?? '';
      if (!username || !password) {
        return Response.json({ user: null });
      }
      const row = this.sql
        .exec('SELECT * FROM users WHERE lower(username) = ?', username)
        .toArray()[0];
      if (!row || Boolean(row.disabled)) {
        return Response.json({ user: null });
      }
      const ok = await verifyPasswordHash(password, String(row.password_hash), String(row.password_salt));
      if (!ok) {
        return Response.json({ user: null });
      }
      const user: UserPublic = {
        id: String(row.id),
        username: String(row.username),
        role: (String(row.role) === 'admin' ? 'admin' : 'user') as UserRole,
        maxVms: Number(row.max_vms ?? 1),
        disabled: Boolean(row.disabled),
        createdAt: String(row.created_at),
      };
      return Response.json({ user });
    }

    if (path === '/internal/registry/device-route' && request.method === 'POST') {
      const body = (await request.json()) as { token: string; userId: string; deviceId?: string };
      const tokenHash = await sha256Hex(body.token);
      this.sql.exec(
        'INSERT OR REPLACE INTO device_token_routes (token_hash, user_id, device_id, created_at) VALUES (?, ?, ?, ?)',
        tokenHash,
        body.userId,
        body.deviceId ?? null,
        this.nowIso()
      );
      return Response.json({ ok: true });
    }

    if (path === '/internal/registry/device-route/resolve' && request.method === 'POST') {
      const body = (await request.json()) as { token: string };
      const tokenHash = await sha256Hex(body.token);
      const row = this.sql
        .exec('SELECT user_id, device_id FROM device_token_routes WHERE token_hash = ?', tokenHash)
        .toArray()[0];
      if (!row) return Response.json({ userId: null, deviceId: null });
      return Response.json({ userId: String(row.user_id), deviceId: row.device_id ? String(row.device_id) : null });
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
      if (!body.deviceId || body.deviceId === 'null' || !body.deviceName) {
        return Response.json({ error: 'deviceId and deviceName are required' }, { status: 400 });
      }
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

    if (path === '/internal/telegram/config' && request.method === 'GET') {
      return Response.json(this.getTelegramConfigPublic());
    }

    if (path === '/internal/telegram/config' && request.method === 'PUT') {
      const body = (await request.json()) as {
        botToken?: string;
        enabled?: boolean;
        folderName?: string;
        targetDeviceId?: string | null;
        publicOrigin?: string;
      };
      const existing = this.getTelegramConfigRow();
      const folderName = body.folderName
        ? FolderNameSchema.parse(body.folderName.trim())
        : existing?.folderName ?? 'TelContent';
      const enabled = body.enabled !== undefined ? Boolean(body.enabled) : existing?.enabled ?? true;
      const targetDeviceId =
        body.targetDeviceId === null
          ? undefined
          : body.targetDeviceId !== undefined
            ? body.targetDeviceId || undefined
            : existing?.targetDeviceId;

      const webhookSecret = existing?.webhookSecret ?? toHex(randomBytes(16));
      let botTokenEnc = existing?.botTokenEnc;
      let botUsername = existing?.botUsername;
      let botName = existing?.botName;
      let webhookUrl = existing?.webhookUrl;

      const rawToken = typeof body.botToken === 'string' ? body.botToken.trim() : '';
      let activeToken: string | null = null;
      if (rawToken) {
        const me = await telegramApi<{ username?: string; first_name?: string }>(rawToken, 'getMe');
        if (!me.ok || !me.result) {
          return Response.json(
            { error: me.description ?? 'Invalid Telegram bot token (getMe failed).' },
            { status: 400 }
          );
        }
        botUsername = me.result.username;
        botName = me.result.first_name;
        const encKey = requireEncryptionKey(this.env.ENCRYPTION_KEY);
        botTokenEnc = await sealSecret({ botToken: rawToken }, encKey);
        activeToken = rawToken;
      } else if (existing?.botTokenEnc) {
        activeToken = await this.getTelegramBotToken();
      }

      if (activeToken && body.publicOrigin) {
        const desiredWebhook = `${body.publicOrigin.replace(/\/$/, '')}/api/telegram/webhook/${webhookSecret}`;
        const wh = await telegramApi(activeToken, 'setWebhook', {
          url: desiredWebhook,
          allowed_updates: ['message', 'edited_message', 'callback_query'],
        });
        if (!wh.ok) {
          return Response.json(
            { error: wh.description ?? 'Failed to register Telegram webhook.' },
            { status: 400 }
          );
        }
        webhookUrl = desiredWebhook;
      }

      const now = this.nowIso();
      this.sql.exec(
        `INSERT OR REPLACE INTO telegram_config
         (id, bot_token_enc, webhook_secret, bot_username, bot_name, enabled, folder_name, target_device_id, webhook_url, updated_at)
         VALUES ('default', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        botTokenEnc ?? null,
        webhookSecret,
        botUsername ?? null,
        botName ?? null,
        enabled ? 1 : 0,
        folderName,
        targetDeviceId ?? null,
        webhookUrl ?? null,
        now
      );

      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true, config: this.getTelegramConfigPublic() });
    }

    if (path === '/internal/telegram/config' && request.method === 'DELETE') {
      const token = await this.getTelegramBotToken().catch(() => null);
      if (token) {
        await telegramApi(token, 'deleteWebhook').catch(() => {});
      }
      this.sql.exec("DELETE FROM telegram_config WHERE id = 'default'");
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true });
    }

    if (path === '/internal/telegram/allowed-ids' && request.method === 'POST') {
      const body = (await request.json()) as { id?: string; label?: string };
      const parsedId = TelegramIdSchema.safeParse(body.id ?? '');
      if (!parsedId.success) {
        return Response.json(
          { error: parsedId.error.issues[0]?.message ?? 'Invalid Telegram ID' },
          { status: 400 }
        );
      }
      const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 80) : null;
      this.sql.exec(
        'INSERT OR REPLACE INTO telegram_allowed_ids (id, label, added_at) VALUES (?, ?, ?)',
        parsedId.data,
        label,
        this.nowIso()
      );
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true, allowedIds: this.listTelegramAllowedIds() });
    }

    if (path.startsWith('/internal/telegram/allowed-ids/') && request.method === 'DELETE') {
      const id = decodeURIComponent(path.slice('/internal/telegram/allowed-ids/'.length));
      this.sql.exec('DELETE FROM telegram_allowed_ids WHERE id = ?', id);
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true, allowedIds: this.listTelegramAllowedIds() });
    }

    if (path === '/internal/telegram/items' && request.method === 'GET') {
      return Response.json({ items: this.listTelegramItems() });
    }

    if (path === '/internal/telegram/items' && request.method === 'DELETE') {
      this.sql.exec('DELETE FROM telegram_items');
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true });
    }

    if (path.startsWith('/internal/telegram/items/') && path.endsWith('/retry') && request.method === 'POST') {
      const id = decodeURIComponent(path.slice('/internal/telegram/items/'.length, -'/retry'.length));
      const item = this.listTelegramItems(200).find((i) => i.id === id);
      if (!item) return Response.json({ error: 'Item not found' }, { status: 404 });
      this.sql.exec("UPDATE telegram_items SET status = 'queued', error = NULL WHERE id = ?", id);
      const refreshed: TelegramContentItem = { ...item, status: 'queued', error: undefined };
      const delivered = this.deliverTelegramItem(refreshed);
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true, dispatched: delivered });
    }

    if (path.startsWith('/internal/telegram/items/') && request.method === 'DELETE') {
      const id = decodeURIComponent(path.slice('/internal/telegram/items/'.length));
      this.sql.exec('DELETE FROM telegram_items WHERE id = ?', id);
      this.broadcastUi(this.buildStateSnapshot());
      return Response.json({ ok: true });
    }

    if (path === '/internal/telegram/bot-token' && request.method === 'GET') {
      const botToken = await this.getTelegramBotToken();
      if (!botToken) return Response.json({ error: 'Bot not configured' }, { status: 404 });
      return Response.json({ botToken });
    }

    if (path.startsWith('/internal/telegram/webhook/') && request.method === 'POST') {
      const secret = decodeURIComponent(path.slice('/internal/telegram/webhook/'.length));
      const cfg = this.getTelegramConfigRow();
      if (!cfg || cfg.webhookSecret !== secret) {
        return Response.json({ error: 'Unauthorized webhook' }, { status: 401 });
      }
      if (!cfg.enabled) {
        return Response.json({ ok: true, ignored: 'disabled' });
      }

      let update: TelegramUpdate;
      try {
        update = (await request.json()) as TelegramUpdate;
      } catch {
        return Response.json({ error: 'Invalid JSON' }, { status: 400 });
      }

      const allowed = this.listTelegramAllowedIds();
      const botToken = await this.getTelegramBotToken().catch(() => null);

      // Handle interactive folder menu button callbacks
      if (update.callback_query) {
        const cq = update.callback_query;
        const senderId = String(cq.from.id);
        const chatId = String(cq.message?.chat.id ?? cq.from.id);
        const isAllowed = allowed.some((a) => a.id === senderId || a.id === chatId);
        if (!isAllowed) {
          if (botToken) await answerTelegramCallback(botToken, cq.id, '⛔ دسترسی مجاز نیست');
          return Response.json({ ok: true, ignored: 'unauthorized' });
        }

        const data = cq.data ?? '';
        const state = this.getTelegramUserState(chatId);

        if (data === 'tg:new') {
          this.saveTelegramUserState(chatId, { awaitingAction: 'mkdir' });
          if (botToken) {
            await answerTelegramCallback(botToken, cq.id);
            await sendTelegramReply(
              botToken,
              chatId,
              `➕ نام پوشه جدید را بفرستید (مثلاً: taranekabiri یا taranekabiri/محصولات).\nبرای لغو /cancel را بفرستید.`
            );
          }
          return Response.json({ ok: true });
        }

        let nextSubpath = state.currentSubpath;
        if (data === 'tg:root') {
          nextSubpath = '';
        } else if (data === 'tg:up') {
          const parts = state.currentSubpath.split('/').filter(Boolean);
          parts.pop();
          nextSubpath = parts.join('/');
        } else if (data.startsWith('tg:cd:')) {
          const idx = Number(data.slice('tg:cd:'.length));
          const dirName = Number.isInteger(idx) ? state.lastDirs[idx] : undefined;
          if (dirName) {
            nextSubpath = sanitizeTelegramSubpath(
              state.currentSubpath ? `${state.currentSubpath}/${dirName}` : dirName
            );
          }
        }

        this.saveTelegramUserState(chatId, { currentSubpath: nextSubpath, awaitingAction: null });
        if (botToken) {
          await answerTelegramCallback(botToken, cq.id);
          const menu = await this.loadTelegramMenuForChat(chatId, cfg.folderName, cfg.targetDeviceId);
          if (cq.message?.message_id) {
            await editTelegramMessage(botToken, chatId, cq.message.message_id, menu.text, menu.reply_markup);
          } else {
            await sendTelegramReply(botToken, chatId, menu.text, menu.reply_markup);
          }
        }
        return Response.json({ ok: true });
      }

      const msg = update.message ?? update.edited_message;
      if (!msg) return Response.json({ ok: true });

      const senderId = String(msg.from?.id ?? msg.chat.id);
      const chatId = String(msg.chat.id);
      const isAllowed = allowed.some((a) => a.id === senderId || a.id === chatId);
      const trimmedText = typeof msg.text === 'string' ? msg.text.trim() : '';

      if (!isAllowed) {
        if (botToken && (trimmedText === '/start' || trimmedText === '/id')) {
          await sendTelegramReply(
            botToken,
            chatId,
            `⛔ Access denied.\nYour Telegram ID: ${senderId}\nAdd this ID in the remote-agy Telegram panel to authorize.`
          );
        }
        return Response.json({ ok: true, ignored: 'unauthorized' });
      }

      const userState = this.getTelegramUserState(chatId);
      const displayPath = userState.currentSubpath
        ? `${cfg.folderName}/${userState.currentSubpath}`
        : cfg.folderName;

      if (trimmedText === '/id') {
        if (botToken) {
          await sendTelegramReply(
            botToken,
            chatId,
            `✅ Your Telegram ID: ${senderId}\n📁 Current path: ${displayPath}`,
            TELEGRAM_PERSISTENT_KEYBOARD
          );
        }
        return Response.json({ ok: true });
      }

      if (trimmedText === '/cancel') {
        this.saveTelegramUserState(chatId, { awaitingAction: null });
        if (botToken) {
          await sendTelegramReply(botToken, chatId, '❌ عملیات لغو شد.', TELEGRAM_PERSISTENT_KEYBOARD);
        }
        return Response.json({ ok: true });
      }

      if (trimmedText === '📍 مسیر فعلی' || trimmedText === '/pwd') {
        if (botToken) {
          await sendTelegramReply(
            botToken,
            chatId,
            `📍 مسیر ذخیره فعلی:\n${displayPath}`,
            TELEGRAM_PERSISTENT_KEYBOARD
          );
        }
        return Response.json({ ok: true });
      }

      if (
        trimmedText === '/start' ||
        trimmedText === '/menu' ||
        trimmedText === '/folders' ||
        trimmedText === '📁 مدیریت پوشه‌ها'
      ) {
        this.saveTelegramUserState(chatId, { awaitingAction: null });
        if (botToken) {
          if (trimmedText === '/start') {
            await sendTelegramReply(
              botToken,
              chatId,
              `✅ بات متصل و آماده است (ID: ${senderId}).`,
              TELEGRAM_PERSISTENT_KEYBOARD
            );
          }
          const menu = await this.loadTelegramMenuForChat(chatId, cfg.folderName, cfg.targetDeviceId);
          await sendTelegramReply(botToken, chatId, menu.text, menu.reply_markup);
        }
        return Response.json({ ok: true });
      }

      // Handle /cd <subpath> or /cd /
      if (trimmedText.startsWith('/cd')) {
        const arg = trimmedText.slice(3).trim();
        const nextSub = !arg || arg === '/' ? '' : sanitizeTelegramSubpath(arg);
        this.saveTelegramUserState(chatId, { currentSubpath: nextSub, awaitingAction: null });
        if (botToken) {
          const menu = await this.loadTelegramMenuForChat(chatId, cfg.folderName, cfg.targetDeviceId);
          await sendTelegramReply(botToken, chatId, menu.text, menu.reply_markup);
        }
        return Response.json({ ok: true });
      }

      // Handle /mkdir <name> or awaiting_action === 'mkdir'
      const isMkdirCmd = trimmedText.startsWith('/mkdir');
      const mkdirArg = isMkdirCmd ? trimmedText.slice(6).trim() : trimmedText;
      if ((isMkdirCmd || userState.awaitingAction === 'mkdir') && trimmedText && !trimmedText.startsWith('/') || isMkdirCmd) {
        const rawInput = mkdirArg;
        this.saveTelegramUserState(chatId, { awaitingAction: null });
        if (!rawInput) {
          if (botToken) {
            await sendTelegramReply(botToken, chatId, '⚠️ نام پوشه خالی است. مثال: /mkdir taranekabiri');
          }
          return Response.json({ ok: true });
        }
        const combinedSubpath = sanitizeTelegramSubpath(
          userState.currentSubpath ? `${userState.currentSubpath}/${rawInput}` : rawInput
        );
        if (!combinedSubpath) {
          if (botToken) await sendTelegramReply(botToken, chatId, '⚠️ نام پوشه نامعتبر است.');
          return Response.json({ ok: true });
        }
        const target = this.resolveTelegramTargetDevice(cfg.targetDeviceId);
        if (!target) {
          if (botToken) {
            await sendTelegramReply(
              botToken,
              chatId,
              '⚠️ سرور آفلاین است و امکان ساخت پوشه در این لحظه وجود ندارد.'
            );
          }
          return Response.json({ ok: true });
        }
        const requestId = this.newId('tgmk');
        const mkRes = await this.callAgentTelegramRpc<{ ok: boolean; subpath?: string; error?: string }>(
          target.id,
          {
            type: 'telegram:mkdir',
            requestId,
            folderName: cfg.folderName,
            subpath: combinedSubpath,
          },
          requestId
        );
        if (!mkRes || !mkRes.ok) {
          if (botToken) {
            await sendTelegramReply(
              botToken,
              chatId,
              `⚠️ خطا در ساخت پوشه: ${mkRes?.error ?? 'سرور پاسخ نداد'}`
            );
          }
          return Response.json({ ok: true });
        }
        this.saveTelegramUserState(chatId, { currentSubpath: mkRes.subpath ?? combinedSubpath });
        if (botToken) {
          const menu = await this.loadTelegramMenuForChat(chatId, cfg.folderName, cfg.targetDeviceId);
          await sendTelegramReply(
            botToken,
            chatId,
            `✅ پوشه ساخته و انتخاب شد: ${cfg.folderName}/${mkRes.subpath ?? combinedSubpath}\n\n${menu.text}`,
            menu.reply_markup
          );
        }
        return Response.json({ ok: true });
      }

      const extracted = extractTelegramContent(msg);
      if (!extracted) {
        return Response.json({ ok: true, ignored: 'unsupported_message' });
      }

      let replyToMediaGroupId = extracted.replyToMediaGroupId;
      let replyToFile = extracted.replyToFile;
      if (extracted.replyToMessageId && (!replyToMediaGroupId || !replyToFile)) {
        const refRow = this.sql
          .exec(
            'SELECT media_group_id, file_name FROM telegram_items WHERE telegram_message_id = ? AND chat_id = ? ORDER BY created_at DESC LIMIT 1',
            extracted.replyToMessageId,
            extracted.chatId
          )
          .toArray()[0];
        if (refRow) {
          if (!replyToMediaGroupId && refRow.media_group_id) {
            replyToMediaGroupId = String(refRow.media_group_id);
          }
          if (!replyToFile && refRow.file_name) {
            replyToFile = String(refRow.file_name);
          }
        }
      }

      const item: TelegramContentItem = {
        id: this.newId('tg'),
        telegramMessageId: extracted.telegramMessageId,
        senderId: extracted.senderId,
        senderUsername: extracted.senderUsername,
        senderName: extracted.senderName,
        chatId: extracted.chatId,
        contentType: extracted.contentType,
        text: extracted.text,
        caption: extracted.caption,
        fileId: extracted.fileId,
        fileName: extracted.fileName,
        mimeType: extracted.mimeType,
        fileSize: extracted.fileSize,
        mediaGroupId: extracted.mediaGroupId,
        forwardedFrom: extracted.forwardedFrom,
        replyToMessageId: extracted.replyToMessageId,
        replyToFile,
        replyToMediaGroupId,
        folderName: cfg.folderName,
        subpath: userState.currentSubpath,
        targetDeviceId: cfg.targetDeviceId,
        status: 'queued',
        createdAt: this.nowIso(),
      };

      this.sql.exec(
        `INSERT INTO telegram_items
         (id, telegram_message_id, sender_id, sender_username, sender_name, chat_id, content_type, text, caption, file_id, file_name, mime_type, file_size, media_group_id, forwarded_from, reply_to_message_id, reply_to_file, reply_to_media_group_id, folder_name, subpath, target_device_id, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        item.id,
        item.telegramMessageId,
        item.senderId,
        item.senderUsername ?? null,
        item.senderName ?? null,
        item.chatId,
        item.contentType,
        item.text ?? null,
        item.caption ?? null,
        item.fileId ?? null,
        item.fileName ?? null,
        item.mimeType ?? null,
        item.fileSize ?? null,
        item.mediaGroupId ?? null,
        item.forwardedFrom ?? null,
        item.replyToMessageId ?? null,
        item.replyToFile ?? null,
        item.replyToMediaGroupId ?? null,
        item.folderName,
        item.subpath,
        item.targetDeviceId ?? null,
        item.status,
        item.createdAt
      );

      const dispatched = this.deliverTelegramItem(item);
      this.broadcastUi(this.buildStateSnapshot());

      if (botToken) {
        await this.queueTelegramBatchReply(chatId, displayPath, dispatched, botToken);
      }

      return Response.json({ ok: true, id: item.id, dispatched });
    }

    return new Response('Not Found', { status: 404 });
  }

  private formatTelegramBatchReply(displayPath: string, sentCount: number, queuedCount: number): string {
    if (sentCount > 0 && queuedCount === 0) {
      return sentCount === 1
        ? `📥 به سرور ارسال شد (${displayPath})`
        : `📥 ${sentCount} مورد به سرور ارسال شد (${displayPath})`;
    }
    if (queuedCount > 0 && sentCount === 0) {
      return queuedCount === 1
        ? `⏳ در صف ارسال (${displayPath} — سرور آفلاین)`
        : `⏳ ${queuedCount} مورد در صف ارسال (${displayPath} — سرور آفلاین)`;
    }
    return `📥 ${sentCount} مورد ارسال شد و ⏳ ${queuedCount} مورد در صف ماند (${displayPath})`;
  }

  private async queueTelegramBatchReply(
    chatId: string,
    displayPath: string,
    dispatched: boolean,
    botToken: string
  ): Promise<void> {
    const existing = this.sql
      .exec('SELECT display_path, sent_count, queued_count FROM telegram_reply_batches WHERE chat_id = ?', chatId)
      .toArray()[0];

    let sentCount = dispatched ? 1 : 0;
    let queuedCount = dispatched ? 0 : 1;

    if (existing) {
      const prevPath = String(existing.display_path);
      const prevSent = Number(existing.sent_count);
      const prevQueued = Number(existing.queued_count);
      if (prevPath !== displayPath) {
        await sendTelegramReply(botToken, chatId, this.formatTelegramBatchReply(prevPath, prevSent, prevQueued));
      } else {
        sentCount += prevSent;
        queuedCount += prevQueued;
      }
    }

    const flushAt = Date.now() + 5000;
    this.sql.exec(
      `INSERT OR REPLACE INTO telegram_reply_batches (chat_id, display_path, sent_count, queued_count, flush_at)
       VALUES (?, ?, ?, ?, ?)`,
      chatId,
      displayPath,
      sentCount,
      queuedCount,
      flushAt
    );

    const nextRow = this.sql
      .exec('SELECT MIN(flush_at) AS next_flush FROM telegram_reply_batches')
      .toArray()[0];
    const nextFlush = nextRow?.next_flush ? Number(nextRow.next_flush) : flushAt;
    await this.ctx.storage.setAlarm(nextFlush);
  }

  private async scheduleNextAlarm(): Promise<void> {
    const candidates: number[] = [];
    const nextTel = this.sql
      .exec('SELECT MIN(flush_at) AS next_flush FROM telegram_reply_batches')
      .toArray()[0];
    if (nextTel?.next_flush !== null && nextTel?.next_flush !== undefined) {
      candidates.push(Number(nextTel.next_flush));
    }
    const vmRows = this.sql
      .exec('SELECT delete_after FROM vms WHERE delete_after IS NOT NULL')
      .toArray();
    for (const r of vmRows) {
      const ts = Date.parse(String(r.delete_after));
      if (Number.isFinite(ts)) candidates.push(ts);
    }
    if (candidates.length > 0) {
      await this.ctx.storage.setAlarm(Math.min(...candidates));
    }
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    const due = this.sql
      .exec('SELECT * FROM telegram_reply_batches WHERE flush_at <= ?', now + 250)
      .toArray();

    if (due.length > 0) {
      const botToken = await this.getTelegramBotToken().catch(() => null);
      for (const row of due) {
        const chatId = String(row.chat_id);
        const displayPath = String(row.display_path);
        const sentCount = Number(row.sent_count);
        const queuedCount = Number(row.queued_count);
        this.sql.exec('DELETE FROM telegram_reply_batches WHERE chat_id = ?', chatId);
        if (botToken && (sentCount > 0 || queuedCount > 0)) {
          await sendTelegramReply(botToken, chatId, this.formatTelegramBatchReply(displayPath, sentCount, queuedCount));
        }
      }
    }

    // Auto-delete old migration VMs once their 24h delete_after deadline passes
    const expiredVms = this.sql
      .exec('SELECT id, slug, delete_after, managed FROM vms WHERE delete_after IS NOT NULL')
      .toArray()
      .filter((r) => {
        const ts = Date.parse(String(r.delete_after));
        return Number.isFinite(ts) && ts <= now + 1000;
      });

    if (expiredVms.length > 0) {
      for (const vm of expiredVms) {
        const slug = String(vm.slug);
        if (Boolean(vm.managed) && this.env.FREESTYLE_API_KEY) {
          await freestyleDeleteVm(this.env, slug).catch(() => null);
        }
        this.sql.exec('DELETE FROM vms WHERE id = ?', String(vm.id));
        this.sql.exec(
          'INSERT INTO alerts (id, kind, title, detail, action_url, created_at, dismissed) VALUES (?, ?, ?, ?, ?, ?, 0)',
          this.newId('alt'),
          'info',
          'Migration VM cleaned up',
          `Previous VM '${slug}' was automatically deleted after the 24-hour migration window.`,
          null,
          this.nowIso()
        );
      }
      this.broadcastUi(this.buildStateSnapshot());
    }

    await this.scheduleNextAlarm();
  }
}
