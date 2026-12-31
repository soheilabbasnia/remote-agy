import { z } from 'zod';
import {
  AgyAccountProfileSchema,
  AlertRecordSchema,
  DeviceSchema,
  GitHubAccountPublicSchema,
  JobRecordSchema,
  JobStatusSchema,
  JobTypeSchema,
  ProjectSchema,
  R2BucketCredentialsSchema,
  R2BucketPublicSchema,
  SnapshotRecordSchema,
  TelegramBotConfigPublicSchema,
  TelegramContentItemSchema,
  VmRecordSchema,
} from './schemas.js';

export const LogStreamLineSchema = z.object({
  jobId: z.string().min(1),
  ts: z.string().datetime(),
  stream: z.enum(['stdout', 'stderr', 'system']),
  line: z.string(),
});
export type LogStreamLine = z.infer<typeof LogStreamLineSchema>;

// Agent -> Worker
export const AgentToWorkerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('agent:hello'),
    deviceId: z.string(),
    hostname: z.string(),
    os: z.string(),
    arch: z.string(),
    activeAccount: z.string().optional(),
    version: z.string(),
  }),
  z.object({
    type: z.literal('agent:heartbeat'),
    ts: z.string().datetime(),
    activeAccount: z.string().optional(),
    tmuxRunning: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('job:log'),
    jobId: z.string(),
    stream: z.enum(['stdout', 'stderr', 'system']),
    line: z.string(),
    ts: z.string().datetime(),
  }),
  z.object({
    type: z.literal('job:complete'),
    jobId: z.string(),
    status: JobStatusSchema,
    exitCode: z.number().int(),
    error: z.string().optional(),
    finishedAt: z.string().datetime(),
  }),
  z.object({
    type: z.literal('state:report'),
    projects: z.array(ProjectSchema).optional(),
    vms: z.array(VmRecordSchema).optional(),
    accounts: z.array(AgyAccountProfileSchema).optional(),
    snapshots: z.array(SnapshotRecordSchema).optional(),
    bucketUsage: z
      .array(
        z.object({
          bucketId: z.string(),
          usedBytes: z.number().nonnegative(),
        })
      )
      .optional(),
  }),
  z.object({
    type: z.literal('oauth:url'),
    jobId: z.string(),
    profileName: z.string(),
    url: z.string().url(),
  }),
  z.object({
    type: z.literal('fs:list_result'),
    requestId: z.string(),
    path: z.string(),
    entries: z.array(
      z.object({
        name: z.string(),
        path: z.string(),
        isDir: z.boolean(),
        isGit: z.boolean(),
        envFiles: z.array(z.string()).optional(),
      })
    ),
    error: z.string().optional(),
  }),
  z.object({
    type: z.literal('fs:pick_result'),
    requestId: z.string(),
    entries: z.array(
      z.object({
        name: z.string(),
        path: z.string(),
        isDir: z.boolean(),
        isGit: z.boolean(),
        envFiles: z.array(z.string()).optional(),
      })
    ),
    error: z.string().optional(),
  }),
  z.object({
    type: z.literal('telegram:deliver_result'),
    itemId: z.string(),
    status: z.enum(['delivered', 'failed']),
    savedPath: z.string().optional(),
    error: z.string().optional(),
    deliveredAt: z.string().datetime(),
  }),
  z.object({
    type: z.literal('telegram:dirs_result'),
    requestId: z.string(),
    subpath: z.string(),
    dirs: z.array(z.string()),
    error: z.string().optional(),
  }),
  z.object({
    type: z.literal('telegram:mkdir_result'),
    requestId: z.string(),
    subpath: z.string(),
    ok: z.boolean(),
    error: z.string().optional(),
  }),
]);
export type AgentToWorkerMessage = z.infer<typeof AgentToWorkerMessageSchema>;

// Worker -> Agent
export const WorkerToAgentMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('worker:welcome'),
    deviceId: z.string(),
    serverTime: z.string().datetime(),
  }),
  z.object({
    type: z.literal('job:start'),
    jobId: z.string(),
    jobType: JobTypeSchema,
    targetId: z.string().optional(),
    dryRun: z.boolean().default(false),
    force: z.boolean().default(false),
    params: z.record(z.unknown()).default({}),
    buckets: z.array(R2BucketCredentialsSchema).default([]),
  }),
  z.object({
    type: z.literal('job:cancel'),
    jobId: z.string(),
  }),
  z.object({
    type: z.literal('fs:list'),
    requestId: z.string(),
    path: z.string(),
  }),
  z.object({
    type: z.literal('fs:pick'),
    requestId: z.string(),
  }),
  z.object({
    type: z.literal('account:delete'),
    name: z.string(),
  }),
  z.object({
    type: z.literal('telegram:deliver'),
    item: TelegramContentItemSchema,
  }),
  z.object({
    type: z.literal('telegram:list_dirs'),
    requestId: z.string(),
    folderName: z.string(),
    subpath: z.string(),
  }),
  z.object({
    type: z.literal('telegram:mkdir'),
    requestId: z.string(),
    folderName: z.string(),
    subpath: z.string(),
  }),
  z.object({
    type: z.literal('ping'),
    ts: z.string().datetime(),
  }),
]);
export type WorkerToAgentMessage = z.infer<typeof WorkerToAgentMessageSchema>;

// UI -> Worker
export const UiToWorkerMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ui:subscribe'),
  }),
  z.object({
    type: z.literal('ui:dispatch_job'),
    jobType: JobTypeSchema,
    targetId: z.string().optional(),
    deviceId: z.string().optional(),
    dryRun: z.boolean().default(false),
    force: z.boolean().default(false),
    params: z.record(z.unknown()).default({}),
  }),
  z.object({
    type: z.literal('ui:cancel_job'),
    jobId: z.string(),
  }),
  z.object({
    type: z.literal('ui:fs_list'),
    requestId: z.string(),
    deviceId: z.string(),
    path: z.string(),
  }),
  z.object({
    type: z.literal('ui:fs_pick'),
    requestId: z.string(),
    deviceId: z.string(),
  }),
  z.object({
    type: z.literal('ping'),
  }),
]);
export type UiToWorkerMessage = z.infer<typeof UiToWorkerMessageSchema>;

// Worker -> UI
export const WorkerToUiMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('state:snapshot'),
    devices: z.array(DeviceSchema),
    vms: z.array(VmRecordSchema),
    projects: z.array(ProjectSchema),
    buckets: z.array(R2BucketPublicSchema),
    accounts: z.array(AgyAccountProfileSchema),
    githubAccounts: z.array(GitHubAccountPublicSchema).default([]),
    snapshots: z.array(SnapshotRecordSchema),
    jobs: z.array(JobRecordSchema),
    alerts: z.array(AlertRecordSchema),
    telegramConfig: TelegramBotConfigPublicSchema.optional(),
    telegramItems: z.array(TelegramContentItemSchema).default([]),
  }),
  z.object({
    type: z.literal('event:job_log'),
    log: LogStreamLineSchema,
  }),
  z.object({
    type: z.literal('event:job_update'),
    job: JobRecordSchema,
  }),
  z.object({
    type: z.literal('event:device_update'),
    device: DeviceSchema,
  }),
  z.object({
    type: z.literal('event:alert'),
    alert: AlertRecordSchema,
  }),
  z.object({
    type: z.literal('event:oauth_url'),
    jobId: z.string(),
    profileName: z.string(),
    url: z.string().url(),
  }),
  z.object({
    type: z.literal('event:fs_list_result'),
    requestId: z.string(),
    path: z.string(),
    entries: z.array(
      z.object({
        name: z.string(),
        path: z.string(),
        isDir: z.boolean(),
        isGit: z.boolean(),
        envFiles: z.array(z.string()).optional(),
      })
    ),
    error: z.string().optional(),
  }),
  z.object({
    type: z.literal('event:fs_pick_result'),
    requestId: z.string(),
    entries: z.array(
      z.object({
        name: z.string(),
        path: z.string(),
        isDir: z.boolean(),
        isGit: z.boolean(),
        envFiles: z.array(z.string()).optional(),
      })
    ),
    error: z.string().optional(),
  }),
  z.object({
    type: z.literal('pong'),
  }),
]);
export type WorkerToUiMessage = z.infer<typeof WorkerToUiMessageSchema>;
