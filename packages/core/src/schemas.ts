import { z } from 'zod';

// Strict identifier & path validators (prevent shell metacharacters / injection)
export const SlugSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, 'Slug may only contain letters, numbers, dots, underscores, and hyphens.');

export const ProfileNameSchema = z
  .string()
  .min(1)
  .max(48)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, 'Profile name may only contain letters, numbers, underscores, and hyphens.');

export const SafePathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((p) => !p.includes('\0'), 'Path must not contain null bytes.');

export const DeviceRoleSchema = z.enum(['client', 'vm']);
export const DeviceStatusSchema = z.enum(['online', 'offline', 'syncing']);

export const DeviceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(80),
  role: DeviceRoleSchema,
  hostname: z.string().min(1),
  os: z.string().min(1),
  arch: z.string().min(1),
  status: DeviceStatusSchema,
  vmSlug: SlugSchema.optional(),
  activeAccount: ProfileNameSchema.optional(),
  lastSeenAt: z.string().datetime(),
  pairedAt: z.string().datetime(),
  revoked: z.boolean().default(false),
});
export type Device = z.infer<typeof DeviceSchema>;

export const PairingCodeSchema = z.object({
  code: z.string().regex(/^\d{6}$/),
  deviceId: z.string().min(1),
  deviceName: z.string().min(1),
  role: DeviceRoleSchema,
  hostname: z.string().min(1),
  os: z.string().min(1),
  arch: z.string().min(1),
  vmSlug: SlugSchema.optional(),
  expiresAt: z.string().datetime(),
});
export type PairingCode = z.infer<typeof PairingCodeSchema>;

export const VmStatusSchema = z.enum(['online', 'offline', 'provisioning', 'expiring']);

export const VmRecordSchema = z.object({
  id: z.string().min(1),
  slug: SlugSchema,
  snapshot: z.string().min(1).default('freestyle/ubuntu'),
  team: z.string().optional(),
  status: VmStatusSchema.default('offline'),
  primary: z.boolean().default(false),
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  backupIntervalMin: z.union([z.literal(30), z.literal(60), z.literal(180), z.literal(360)]).default(360),
  activeAccount: ProfileNameSchema.optional(),
  agyPatched: z.boolean().default(false),
  tmuxRunning: z.boolean().default(false),
  lastBackupAt: z.string().datetime().optional(),
  deviceId: z.string().optional(),
  ownerUserId: z.string().optional(),
  managed: z.boolean().optional(),
  isMigrationTemp: z.boolean().optional(),
  deleteAfter: z.string().datetime().optional(),
});
export type VmRecord = z.infer<typeof VmRecordSchema>;

export const R2RetentionPolicySchema = z.object({
  keepLast: z.number().int().min(1).max(100).default(10),
  keepDaily: z.number().int().min(0).max(90).default(7),
  keepWeekly: z.number().int().min(0).max(52).default(4),
});

export const R2BucketInputSchema = z
  .object({
    label: z.string().min(1).max(64),
    accountId: z.string().max(128).optional().default(''),
    endpoint: z
      .preprocess((val) => {
        if (typeof val !== 'string') return val;
        const trimmed = val.trim().replace(/\/+$/, '');
        if (!trimmed) return undefined;
        return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
      }, z.string().url().optional()),
    bucketName: z.string().min(1).max(63),
    accessKeyId: z.string().min(1),
    secretAccessKey: z.string().min(1),
    quotaLimitGB: z.number().min(0.5).max(10000).default(9.5),
    priority: z.number().int().min(0).max(1000).default(0),
    isPrimary: z.boolean().default(false),
    softThresholdPct: z.number().min(50).max(99).default(85),
    retentionPolicy: R2RetentionPolicySchema.default({}),
  })
  .superRefine((val, ctx) => {
    if (!val.accountId?.trim() && !val.endpoint?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Either accountId or endpoint is required',
        path: ['accountId'],
      });
    }
  });
export type R2BucketInput = z.infer<typeof R2BucketInputSchema>;

export const R2BucketPublicSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  accountId: z.string(),
  endpoint: z.string().url(),
  bucketName: z.string(),
  quotaLimitGB: z.number(),
  usedBytes: z.number().nonnegative().default(0),
  priority: z.number().int(),
  isPrimary: z.boolean(),
  softThresholdPct: z.number(),
  retentionPolicy: R2RetentionPolicySchema,
  createdAt: z.string().datetime(),
  lastCheckedAt: z.string().datetime().optional(),
});
export type R2BucketPublic = z.infer<typeof R2BucketPublicSchema>;

export const R2BucketCredentialsSchema = R2BucketPublicSchema.extend({
  accessKeyId: z.string().min(1),
  secretAccessKey: z.string().min(1),
});
export type R2BucketCredentials = z.infer<typeof R2BucketCredentialsSchema>;

export const ProjectTypeSchema = z.enum(['git', 'folder']);
export const ProjectSyncStatusSchema = z.enum([
  'synced',
  'modified',
  'env_outdated',
  'syncing',
  'conflict',
  'uninitialized',
]);

export const ProjectSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(128),
  type: ProjectTypeSchema,
  localPath: SafePathSchema,
  vmPath: SafePathSchema,
  originUrl: z.string().optional(),
  branch: z.string().optional(),
  bucketId: z.string().min(1),
  syncStatus: ProjectSyncStatusSchema.default('uninitialized'),
  envFiles: z.array(z.string()).default(['.env']),
  lastSyncedAt: z.string().datetime().optional(),
});
export type Project = z.infer<typeof ProjectSchema>;

export const ProjectCreateInputSchema = z.object({
  name: z.string().min(1).max(128).optional(),
  type: ProjectTypeSchema.optional(),
  localPath: SafePathSchema,
  vmPath: SafePathSchema.optional(),
  originUrl: z.string().optional(),
  branch: z.string().optional(),
  bucketId: z.string().optional(),
  envFiles: z.array(z.string()).optional(),
});
export type ProjectCreateInput = z.infer<typeof ProjectCreateInputSchema>;

export const EnvEntrySchema = z.object({
  key: z.string().min(1),
  value: z.string(),
});
export type EnvEntry = z.infer<typeof EnvEntrySchema>;

export const EnvFileBlobMetadataSchema = z.object({
  projectId: z.string().min(1),
  filename: z.string().min(1),
  sha256: z.string().length(64),
  updatedAt: z.string().datetime(),
  updatedByDeviceId: z.string().min(1),
  ciphertext: z.string().min(1), // JSON-serialized EncryptedEnvelope encrypted with Vault Master Key
});
export type EnvFileBlobMetadata = z.infer<typeof EnvFileBlobMetadataSchema>;

export const AgyAccountProfileSchema = z.object({
  name: ProfileNameSchema,
  label: z.string().max(64).optional(),
  active: z.boolean().default(false),
  updatedAt: z.string().datetime(),
  fileCount: z.number().int().nonnegative().default(0),
});
export type AgyAccountProfile = z.infer<typeof AgyAccountProfileSchema>;

export const SnapshotRecordSchema = z.object({
  id: z.string().min(1),
  shortId: z.string().min(1),
  time: z.string().datetime(),
  hostname: z.string(),
  paths: z.array(z.string()),
  tags: z.array(z.string()).default([]),
  bucketId: z.string().min(1),
  sizeBytes: z.number().nonnegative().optional(),
});
export type SnapshotRecord = z.infer<typeof SnapshotRecordSchema>;

export const JobTypeSchema = z.enum([
  'sync_all',
  'push',
  'pull',
  'backup_vm',
  'provision_vm',
  'migrate_vm',
  'fast_start_vm',
  'account_switch',
  'account_add',
  'account_save',
  'env_push',
  'env_pull',
  'storage_stats',
  'storage_prune',
  'snapshot_restore',
  'r2_connect',
  'delete_vm',
  'restart_agy',
]);
export type JobType = z.infer<typeof JobTypeSchema>;

export const JobStatusSchema = z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const JobRecordSchema = z.object({
  id: z.string().min(1),
  type: JobTypeSchema,
  targetId: z.string().optional(),
  deviceId: z.string().optional(),
  status: JobStatusSchema,
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime().optional(),
  exitCode: z.number().int().optional(),
  error: z.string().optional(),
  dryRun: z.boolean().default(false),
});
export type JobRecord = z.infer<typeof JobRecordSchema>;

export const AlertKindSchema = z.enum([
  'vm_expiring',
  'vm_migration_confirm',
  'r2_quota_warning',
  'backup_failed',
  'device_offline',
  'oauth_login_required',
  'large_file_warning',
]);

export const AlertRecordSchema = z.object({
  id: z.string().min(1),
  kind: AlertKindSchema,
  title: z.string(),
  detail: z.string(),
  actionUrl: z.string().url().optional(),
  createdAt: z.string().datetime(),
  dismissed: z.boolean().default(false),
});
export type AlertRecord = z.infer<typeof AlertRecordSchema>;

export const IntegrationSettingsSchema = z.object({
  telegramBotToken: z.string().optional(),
  telegramChatId: z.string().optional(),
  largeFileThresholdMB: z.number().int().min(1).max(10240).default(100),
  githubConfigured: z.boolean().default(false),
  githubUsername: z.string().optional(),
});
export type IntegrationSettings = z.infer<typeof IntegrationSettingsSchema>;

export const GitHubAccountPublicSchema = z.object({
  id: z.string().min(1),
  username: z.string().min(1),
  active: z.boolean().default(false),
  updatedAt: z.string().datetime(),
});
export type GitHubAccountPublic = z.infer<typeof GitHubAccountPublicSchema>;

export const DeviceIdentitySchema = z.object({
  deviceId: z.string().min(1),
  deviceName: z.string().min(1),
  role: DeviceRoleSchema,
  workerUrl: z.string().url(),
  deviceToken: z.string().min(1),
  pairedAt: z.string().datetime(),
});
export type DeviceIdentity = z.infer<typeof DeviceIdentitySchema>;

export const LocalConfigSchema = z.object({
  version: z.literal(2).default(2),
  workerUrl: z.string().url().optional(),
  pagesUrl: z.string().url().optional(),
  cloudflareAccountId: z.string().optional(),
  encryptionKey: z.string().optional(),
  adminPassword: z.string().optional(),
  vaultMasterKey: z.string().optional(),
  resticPassword: z.string().optional(),
  freestyleApiKey: z.string().optional(),
  defaultVmSlug: SlugSchema.optional(),
  largeFileThresholdMB: z.number().int().min(1).default(100),
  preserveWorkspaces: z.array(z.string()).optional(),
  cachedProjects: z.array(ProjectSchema).default([]),
  cachedBuckets: z.array(R2BucketCredentialsSchema).default([]),
  cachedVms: z.array(VmRecordSchema).default([]),
  lastSyncedAt: z.string().datetime().optional(),
});
export type LocalConfig = z.infer<typeof LocalConfigSchema>;

export const FolderNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, 'Folder name may only contain letters, numbers, dots, underscores, and hyphens.');

export const TelegramIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^-?\d+$/, 'Telegram ID must be a numeric user or chat ID.');

export const TelegramAllowedIdSchema = z.object({
  id: TelegramIdSchema,
  label: z.string().max(80).optional(),
  addedAt: z.string().datetime(),
});
export type TelegramAllowedId = z.infer<typeof TelegramAllowedIdSchema>;

export const TelegramBotConfigPublicSchema = z.object({
  configured: z.boolean().default(false),
  enabled: z.boolean().default(true),
  botUsername: z.string().optional(),
  botName: z.string().optional(),
  folderName: FolderNameSchema.default('TelContent'),
  targetDeviceId: z.string().optional(),
  webhookUrl: z.string().optional(),
  allowedIds: z.array(TelegramAllowedIdSchema).default([]),
  updatedAt: z.string().datetime().optional(),
});
export type TelegramBotConfigPublic = z.infer<typeof TelegramBotConfigPublicSchema>;

export const TelegramContentTypeSchema = z.enum([
  'text',
  'photo',
  'document',
  'video',
  'audio',
  'voice',
  'animation',
  'video_note',
  'sticker',
]);
export type TelegramContentType = z.infer<typeof TelegramContentTypeSchema>;

export const TelegramContentStatusSchema = z.enum(['queued', 'delivering', 'delivered', 'failed']);
export type TelegramContentStatus = z.infer<typeof TelegramContentStatusSchema>;

export const TelegramContentItemSchema = z.object({
  id: z.string().min(1),
  telegramMessageId: z.number().int(),
  senderId: z.string().min(1),
  senderUsername: z.string().optional(),
  senderName: z.string().optional(),
  chatId: z.string().min(1),
  contentType: TelegramContentTypeSchema,
  text: z.string().optional(),
  caption: z.string().optional(),
  fileId: z.string().optional(),
  fileName: z.string().optional(),
  mimeType: z.string().optional(),
  fileSize: z.number().int().nonnegative().optional(),
  mediaGroupId: z.string().optional(),
  forwardedFrom: z.string().optional(),
  replyToMessageId: z.number().int().optional(),
  replyToFile: z.string().optional(),
  replyToMediaGroupId: z.string().optional(),
  folderName: FolderNameSchema.default('TelContent'),
  subpath: z.string().max(512).default(''),
  targetDeviceId: z.string().optional(),
  savedPath: z.string().optional(),
  status: TelegramContentStatusSchema.default('queued'),
  error: z.string().optional(),
  createdAt: z.string().datetime(),
  deliveredAt: z.string().datetime().optional(),
});
export type TelegramContentItem = z.infer<typeof TelegramContentItemSchema>;

export const UserRoleSchema = z.enum(['admin', 'user']);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const UsernameSchema = z
  .string()
  .min(3)
  .max(32)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, 'Username may only contain letters, numbers, dots, underscores, and hyphens.');

export const UserPublicSchema = z.object({
  id: z.string().min(1),
  username: UsernameSchema,
  role: UserRoleSchema,
  maxVms: z.number().int().min(1).max(10).default(1),
  disabled: z.boolean().default(false),
  createdAt: z.string().datetime(),
});
export type UserPublic = z.infer<typeof UserPublicSchema>;

export const CreateUserInputSchema = z.object({
  username: UsernameSchema,
  password: z.string().min(6).max(128),
  role: UserRoleSchema.default('user'),
  maxVms: z.number().int().min(1).max(10).default(1),
});
export type CreateUserInput = z.infer<typeof CreateUserInputSchema>;
