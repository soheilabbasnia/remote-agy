import fs from 'node:fs/promises';
import path from 'node:path';
import {
  COMMON_PROJECT_EXCLUDES,
  Project,
  RagyError,
  SlugSchema,
} from '@remote-agy/core';
import { getRagyDir } from './config.js';
import { execCmd } from './exec.js';
import {
  buildExpandedPath,
  resolveFreestyleBinary,
  resolveUnisonBinary,
} from './prereqs.js';
import { scanLargeFiles } from './r2-router.js';

export const UNISON_REMOTE_SERVER_CMD = '$HOME/.local/bin/unison';

export interface SyncFolderWithUnisonParams {
  project: Project;
  vmSlug: string;
  direction: 'sync' | 'push' | 'pull';
  freestyleApiKey?: string;
  largeFileThresholdMB?: number;
  dryRun?: boolean;
  force?: boolean;
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
  signal?: AbortSignal;
}

export interface SyncFolderWithUnisonDeps {
  execCmd?: typeof execCmd;
  resolveUnisonBinary?: typeof resolveUnisonBinary;
  resolveFreestyleBinary?: typeof resolveFreestyleBinary;
  buildExpandedPath?: typeof buildExpandedPath;
  scanLargeFiles?: typeof scanLargeFiles;
  ensureWrapper?: (ragyHome?: string) => Promise<string>;
  mkdir?: (dir: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

const MAX_UNISON_RETRIES = 2;
const UNISON_RETRY_DELAY_MS = 1000;

export function isTransientUnisonError(res: {
  exitCode: number;
  stdout: string;
  stderr: string;
}): boolean {
  if (res.exitCode === 3) return true;
  const combined = `${res.stderr}\n${res.stdout}`;
  return /fetch failed|lost connection|connection lost|econnreset|etimedout|broken pipe/i.test(combined);
}

export function buildUnisonRemoteRoot(vmSlug: string, vmPath: string): string {
  const validSlug = SlugSchema.parse(vmSlug);
  const cleanPath = vmPath.replace(/^\/+/, '');
  return `ssh://${validSlug}//${cleanPath}`;
}

export function toUnisonIgnoreArgs(
  patterns: readonly string[] = COMMON_PROJECT_EXCLUDES
): string[] {
  const args: string[] = [];
  for (const raw of patterns) {
    const pattern = raw.trim();
    if (!pattern || pattern.startsWith('#')) continue;
    const spec = pattern.includes('/') ? `Path ${pattern}` : `Name ${pattern}`;
    args.push('-ignore', spec);
  }
  return args;
}

export function buildUnisonSshWrapperScript(): string {
  return [
    '#!/usr/bin/env sh',
    'set -eu',
    'VM_SLUG="$1"',
    'shift',
    'while [ "$#" -gt 0 ]; do',
    '  case "$1" in',
    '    -e|-l|-p|-i|-F|-o)',
    '      shift 2',
    '      ;;',
    '    *)',
    '      break',
    '      ;;',
    '  esac',
    'done',
    'export PATH="${RAGY_EXPANDED_PATH:-$HOME/.local/bin:$PATH}"',
    'FREESTYLE_BIN="${RAGY_FREESTYLE_BIN:-freestyle}"',
    'exec "$FREESTYLE_BIN" vm exec -i "$VM_SLUG" -- /bin/sh -c \'stty raw -echo 2>/dev/null || true; exec "$HOME/.local/bin/unison" -server __new-rpc-mode\'',
    '',
  ].join('\n');
}

export async function ensureUnisonSshWrapper(
  ragyHome: string = getRagyDir()
): Promise<string> {
  await fs.mkdir(ragyHome, { recursive: true });
  const wrapperPath = path.join(ragyHome, 'unison-ssh.sh');
  await fs.writeFile(wrapperPath, buildUnisonSshWrapperScript(), { mode: 0o700 });
  await fs.chmod(wrapperPath, 0o700);
  return wrapperPath;
}

export function buildUnisonArgs(params: {
  localPath: string;
  remoteRoot: string;
  direction: 'sync' | 'push' | 'pull';
  sshCmdPath: string;
  excludes?: readonly string[];
}): string[] {
  const { localPath, remoteRoot, direction, sshCmdPath, excludes } = params;
  const args: string[] = [
    localPath,
    remoteRoot,
    '-batch',
    '-auto',
    '-times',
    '-sshcmd',
    sshCmdPath,
    '-servercmd',
    UNISON_REMOTE_SERVER_CMD,
  ];

  if (direction === 'sync') {
    args.push('-prefer', 'newer');
  } else if (direction === 'push') {
    args.push('-force', localPath);
  } else {
    args.push('-force', remoteRoot);
  }

  args.push(...toUnisonIgnoreArgs(excludes ?? COMMON_PROJECT_EXCLUDES));
  return args;
}

export async function syncFolderWithUnison(
  params: SyncFolderWithUnisonParams,
  deps: SyncFolderWithUnisonDeps = {}
): Promise<void> {
  const {
    project,
    vmSlug,
    direction,
    freestyleApiKey,
    largeFileThresholdMB,
    dryRun,
    force,
    onLine,
    signal,
  } = params;

  const validSlug = SlugSchema.parse(vmSlug);
  const vmPath = project.vmPath || project.localPath;
  const remoteRoot = buildUnisonRemoteRoot(validSlug, vmPath);

  const runExec = deps.execCmd ?? execCmd;
  const resolveUnison = deps.resolveUnisonBinary ?? resolveUnisonBinary;
  const resolveFreestyle = deps.resolveFreestyleBinary ?? resolveFreestyleBinary;
  const getExpandedPath = deps.buildExpandedPath ?? buildExpandedPath;
  const scanLarge = deps.scanLargeFiles ?? scanLargeFiles;
  const ensureWrapper = deps.ensureWrapper ?? ensureUnisonSshWrapper;
  const mkdirFn =
    deps.mkdir ??
    (async (dir: string) => {
      await fs.mkdir(dir, { recursive: true });
    });
  const sleepFn =
    deps.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));

  if ((direction === 'push' || direction === 'sync') && !force) {
    const threshold = largeFileThresholdMB ?? 100;
    const largeFiles = await scanLarge(project.localPath, threshold);
    if (largeFiles.length > 0) {
      const list = largeFiles.map((f) => `${f.path} (${f.sizeMB} MB)`).join(', ');
      throw new RagyError({
        code: 'ERR_LARGE_FILE_BLOCKED',
        message: `Large file(s) > ${threshold} MB detected in '${project.name}': ${list}`,
        remediation: 'Add large files to excludes or re-run with --force to include them.',
      });
    }
  }

  if (dryRun) {
    onLine?.(
      'system',
      `[dry-run] Would ${direction} folder '${project.name}' via Unison (${project.localPath} <-> ${remoteRoot})`
    );
    return;
  }

  await mkdirFn(project.localPath);

  const logOpt = {
    onLog: (m: string) => onLine?.('system', m),
  };
  const [unisonBin, freestyleBin, expandedPath, sshCmdPath] = await Promise.all([
    resolveUnison(logOpt),
    resolveFreestyle(logOpt),
    getExpandedPath(),
    ensureWrapper(),
  ]);

  const env: Record<string, string | undefined> = {
    PATH: expandedPath,
    RAGY_EXPANDED_PATH: expandedPath,
    RAGY_FREESTYLE_BIN: freestyleBin,
    ...(freestyleApiKey ? { FREESTYLE_API_KEY: freestyleApiKey } : {}),
  };

  let mkdirRes = await runExec(
    freestyleBin,
    ['vm', 'exec', validSlug, '--', 'mkdir', '-p', vmPath],
    { env, signal }
  );
  for (let attempt = 1; mkdirRes.exitCode !== 0 && attempt <= MAX_UNISON_RETRIES; attempt++) {
    if (signal?.aborted || !isTransientUnisonError(mkdirRes)) break;
    onLine?.(
      'system',
      `[unison] Transient VM connection error preparing '${vmPath}' (exit ${mkdirRes.exitCode}); retrying (${attempt}/${MAX_UNISON_RETRIES})...`
    );
    await sleepFn(UNISON_RETRY_DELAY_MS * attempt);
    if (signal?.aborted) break;
    mkdirRes = await runExec(
      freestyleBin,
      ['vm', 'exec', validSlug, '--', 'mkdir', '-p', vmPath],
      { env, signal }
    );
  }
  if (mkdirRes.exitCode !== 0) {
    throw new RagyError({
      code: 'ERR_FREESTYLE_FAILED',
      message: `Failed to prepare directory '${vmPath}' on VM '${validSlug}' (exit ${mkdirRes.exitCode}).`,
      remediation: 'Verify Freestyle VM is online and FREESTYLE_API_KEY is valid.',
    });
  }

  const args = buildUnisonArgs({
    localPath: project.localPath,
    remoteRoot,
    direction,
    sshCmdPath,
  });

  onLine?.('system', `[unison] Syncing '${project.name}' (${direction}): ${project.localPath} <-> ${remoteRoot}...`);
  let res = await runExec(unisonBin, args, { env, onLine, signal });
  for (let attempt = 1; res.exitCode !== 0 && attempt <= MAX_UNISON_RETRIES; attempt++) {
    if (signal?.aborted || !isTransientUnisonError(res)) break;
    onLine?.(
      'system',
      `[unison] Transient connection error for '${project.name}' (exit ${res.exitCode}); retrying (${attempt}/${MAX_UNISON_RETRIES})...`
    );
    await sleepFn(UNISON_RETRY_DELAY_MS * attempt);
    if (signal?.aborted) break;
    res = await runExec(unisonBin, args, { env, onLine, signal });
  }
  if (res.exitCode !== 0) {
    throw new RagyError({
      code: 'ERR_FREESTYLE_FAILED',
      message: `Unison ${direction} failed for '${project.name}' (exit ${res.exitCode}).`,
      remediation: 'Verify Freestyle VM connectivity and that Unison versions match on client and VM.',
    });
  }
}
