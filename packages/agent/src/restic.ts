import {
  R2BucketCredentials,
  RagyError,
  SnapshotRecord,
  toResticExcludeArgs,
} from '@remote-agy/core';
import { execCmd } from './exec.js';

export function buildResticEnv(
  bucket: R2BucketCredentials,
  resticPassword: string,
  subpath = ''
): Record<string, string> {
  const rawEndpoint = bucket.endpoint?.trim() || `https://${bucket.accountId}.r2.cloudflarestorage.com`;
  const cleanEndpoint = rawEndpoint.replace(/\/$/, '');
  const repoBase = `s3:${cleanEndpoint}/${bucket.bucketName}`;
  const repo = subpath ? `${repoBase}/${subpath.replace(/^\/+/, '')}` : repoBase;
  return {
    RESTIC_REPOSITORY: repo,
    AWS_ACCESS_KEY_ID: bucket.accessKeyId,
    AWS_SECRET_ACCESS_KEY: bucket.secretAccessKey,
    RESTIC_PASSWORD: resticPassword,
  };
}

export async function ensureResticRepo(
  bucket: R2BucketCredentials,
  resticPassword: string,
  subpath = '',
  opts: {
    signal?: AbortSignal;
    onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
  } = {}
): Promise<void> {
  const env = buildResticEnv(bucket, resticPassword, subpath);
  const check = await execCmd('restic', ['cat', 'config'], { env, signal: opts.signal });
  if (check.exitCode === 0) return;

  const checkErr = `${check.stderr}\n${check.stdout}`.toLowerCase();
  if (checkErr.includes('wrong password') || checkErr.includes('no key found')) {
    throw new RagyError({
      code: 'ERR_RESTIC_FAILED',
      message: `Restic password mismatch for existing repo in '${bucket.label}'.`,
      remediation: 'Ensure resticPassword in ~/.ragy/config.json matches the password used to initialize the bucket.',
    });
  }

  opts.onLine?.('system', `Initializing Restic repository in R2 bucket '${bucket.label}'...`);
  const initRes = await execCmd('restic', ['init'], { env, signal: opts.signal, onLine: opts.onLine });
  if (initRes.exitCode !== 0) {
    throw new RagyError({
      code: 'ERR_RESTIC_FAILED',
      message: `Failed to initialize Restic repo in '${bucket.label}': ${initRes.stderr.trim() || initRes.stdout.trim()}`,
      remediation: 'Verify R2 Access Key ID, Secret Access Key, endpoint, and RESTIC_PASSWORD.',
    });
  }
}

/**
 * Backs up `sourcePath` using `cwd: sourcePath` and `.` as the target so snapshots
 * store relative paths and can be restored cleanly to any `$HOME` or `vmPath`.
 */
export async function resticBackup(params: {
  bucket: R2BucketCredentials;
  resticPassword: string;
  sourcePath: string;
  subpath?: string;
  tags?: string[];
  excludes?: string[];
  dryRun?: boolean;
  signal?: AbortSignal;
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
}): Promise<void> {
  const env = buildResticEnv(params.bucket, params.resticPassword, params.subpath ?? '');
  await ensureResticRepo(params.bucket, params.resticPassword, params.subpath ?? '', {
    signal: params.signal,
    onLine: params.onLine,
  });

  const args: string[] = ['backup', '.'];
  for (const tag of params.tags ?? []) {
    args.push('--tag', tag);
  }
  if (params.excludes && params.excludes.length > 0) {
    args.push(...toResticExcludeArgs(params.excludes));
  }
  if (params.dryRun) {
    args.push('--dry-run');
  }

  const res = await execCmd('restic', args, {
    cwd: params.sourcePath,
    env,
    signal: params.signal,
    onLine: params.onLine,
  });
  if (res.exitCode !== 0) {
    const output = `${res.stderr}\n${res.stdout}`.toLowerCase();
    if (output.includes('snapshot is empty')) {
      params.onLine?.(
        'system',
        `[restic] Skipping '${params.sourcePath}': snapshot is empty (no non-excluded files).`
      );
      return;
    }
    throw new RagyError({
      code: 'ERR_RESTIC_FAILED',
      message: `restic backup failed for '${params.sourcePath}' (exit ${res.exitCode}).`,
      remediation: 'Check R2 connectivity, bucket quota, and local file permissions.',
    });
  }
}

/**
 * Restores a snapshot directly into `targetDir` (never `--target /` across differing $HOME).
 * Supports optional `--tag` filtering when `snapshotId` is `'latest'`.
 */
export async function resticRestore(params: {
  bucket: R2BucketCredentials;
  resticPassword: string;
  snapshotId?: string;
  targetDir: string;
  tags?: string[];
  excludes?: string[];
  subpath?: string;
  signal?: AbortSignal;
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
}): Promise<void> {
  const env = buildResticEnv(params.bucket, params.resticPassword, params.subpath ?? '');
  const check = await resticRepoExists(env, params.signal);
  if (!check.exists) {
    params.onLine?.(
      'system',
      '[restic] No backup repository found yet in this bucket — skipping initial restore.'
    );
    return;
  }
  const snap = params.snapshotId || 'latest';
  const args: string[] = ['restore', snap, '--target', params.targetDir];
  if (snap === 'latest' && params.tags && params.tags.length > 0) {
    for (const tag of params.tags) {
      args.push('--tag', tag);
    }
  }
  if (params.excludes && params.excludes.length > 0) {
    args.push(...toResticExcludeArgs(params.excludes));
  }
  const res = await execCmd('restic', args, {
    env,
    signal: params.signal,
    onLine: params.onLine,
  });
  if (res.exitCode !== 0) {
    throw new RagyError({
      code: 'ERR_RESTIC_FAILED',
      message: `restic restore '${snap}' failed (exit ${res.exitCode}).`,
      remediation: 'Ensure at least one snapshot exists in the target R2 bucket.',
    });
  }
}

function isRepoNotFoundOutput(stdout: string, stderr: string): boolean {
  const combined = `${stdout}\n${stderr}`;
  return /repository does not exist|is there a repository|unable to open config file/i.test(combined);
}

export async function resticRepoExists(
  env: Record<string, string>,
  signal?: AbortSignal
): Promise<{ exists: boolean; errorOutput?: string }> {
  const check = await execCmd('restic', ['cat', 'config'], { env, signal });
  if (check.exitCode === 0) return { exists: true };
  const output = check.stderr.trim() || check.stdout.trim();
  if (isRepoNotFoundOutput(check.stdout, check.stderr)) {
    return { exists: false };
  }
  return { exists: false, errorOutput: output };
}

export async function resticListSnapshots(
  bucket: R2BucketCredentials,
  resticPassword: string,
  subpath = ''
): Promise<SnapshotRecord[]> {
  const env = buildResticEnv(bucket, resticPassword, subpath);
  const check = await resticRepoExists(env);
  if (!check.exists) return [];
  const res = await execCmd('restic', ['snapshots', '--json'], { env });
  if (res.exitCode !== 0) return [];
  try {
    const raw = JSON.parse(res.stdout) as Array<{
      id: string;
      short_id: string;
      time: string;
      hostname: string;
      paths?: string[];
      tags?: string[];
    }>;
    return raw.map((s) => ({
      id: s.id,
      shortId: s.short_id,
      time: new Date(s.time).toISOString(),
      hostname: s.hostname,
      paths: s.paths ?? [],
      tags: s.tags ?? [],
      bucketId: bucket.id,
    }));
  } catch {
    return [];
  }
}

export async function resticBucketRawStats(
  bucket: R2BucketCredentials,
  resticPassword: string,
  subpath = ''
): Promise<number> {
  const env = buildResticEnv(bucket, resticPassword, subpath);
  const res = await execCmd('restic', ['stats', '--mode', 'raw-data', '--json'], { env });
  if (res.exitCode !== 0) return 0;
  try {
    const data = JSON.parse(res.stdout) as { total_size?: number };
    return typeof data.total_size === 'number' ? data.total_size : 0;
  } catch {
    return 0;
  }
}

export async function resticForgetPrune(
  bucket: R2BucketCredentials,
  resticPassword: string,
  subpath = '',
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void
): Promise<void> {
  const env = buildResticEnv(bucket, resticPassword, subpath);
  const check = await resticRepoExists(env);
  if (!check.exists) {
    if (check.errorOutput) {
      throw new RagyError({
        code: 'ERR_RESTIC_FAILED',
        message: `Failed to access Restic repository in '${bucket.label}': ${check.errorOutput}`,
        remediation: 'Verify bucket credentials, endpoint, and RESTIC_PASSWORD.',
      });
    }
    onLine?.('system', `Restic repository in '${bucket.label}' is not initialized yet (0 snapshots, nothing to prune).`);
    return;
  }
  const { keepLast, keepDaily, keepWeekly } = bucket.retentionPolicy;
  const res = await execCmd(
    'restic',
    [
      'forget',
      '--keep-last',
      String(keepLast),
      '--keep-daily',
      String(keepDaily),
      '--keep-weekly',
      String(keepWeekly),
      '--prune',
    ],
    { env, onLine }
  );
  if (res.exitCode !== 0) {
    throw new RagyError({
      code: 'ERR_RESTIC_FAILED',
      message: `restic forget --prune failed on bucket '${bucket.label}'.`,
      remediation: 'Verify bucket credentials and ensure no stale restic lock exists (`restic unlock`).',
    });
  }
}
