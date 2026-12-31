import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  generateResticExcludes,
  R2BucketCredentials,
  RagyError,
  SlugSchema,
} from '@remote-agy/core';
import { getRagyDir } from './config.js';
import { execCmd } from './exec.js';
import { buildExpandedPath, resolveFreestyleBinary } from './prereqs.js';
import { resticBackup, resticRestore } from './restic.js';

export function getGeminiDir(): string {
  return path.join(os.homedir(), '.gemini');
}

export interface WorkspacePathMapping {
  from: string;
  to: string;
}

export async function pushGeminiState(params: {
  bucket: R2BucketCredentials;
  resticPassword: string;
  dryRun?: boolean;
  pathMappings?: WorkspacePathMapping[];
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
  signal?: AbortSignal;
}): Promise<void> {
  const geminiDir = getGeminiDir();
  await fs.mkdir(geminiDir, { recursive: true });
  if (!params.dryRun) {
    // Flush SQLite WAL frames into main .db files before restic backup (which excludes *.db-wal/*.db-shm).
    await checkpointGeminiSqliteDbs(geminiDir);
    // Record any local deletions as tombstones and purge leftover artifacts before bridging.
    const tombstonedIds = await detectLocalDeletionsIntoTombstones(geminiDir, params.onLine);
    await purgeTombstonedConversations(geminiDir, tombstonedIds, params.onLine);
    // Keep IDE and CLI conversation stores aligned before pushing so both Desktop and Web/CLI see all chats.
    await bridgeIdeAndCli(params.onLine, params.pathMappings);
    await checkpointGeminiSqliteDbs(geminiDir);
    await saveKnownConversationIds(geminiDir);
  }
  await resticBackup({
    bucket: params.bucket,
    resticPassword: params.resticPassword,
    sourcePath: geminiDir,
    tags: ['gemini-state'],
    excludes: generateResticExcludes('gemini'),
    dryRun: params.dryRun,
    onLine: params.onLine,
    signal: params.signal,
  });
}

export function buildRsyncSshWrapperScript(): string {
  return [
    '#!/usr/bin/env sh',
    'set -eu',
    'VM_SLUG="$1"',
    'shift',
    'export PATH="${RAGY_EXPANDED_PATH:-$HOME/.local/bin:$PATH}"',
    'FREESTYLE_BIN="${RAGY_FREESTYLE_BIN:-freestyle}"',
    'exec "$FREESTYLE_BIN" vm exec -i "$VM_SLUG" -- /bin/sh -c \'stty raw -echo 2>/dev/null || true; exec "$@"\' _ "$@"',
    '',
  ].join('\n');
}

export async function ensureRsyncSshWrapper(
  ragyDir: string = getRagyDir()
): Promise<string> {
  await fs.mkdir(ragyDir, { recursive: true });
  const wrapperPath = path.join(ragyDir, 'rsync-ssh.sh');
  await fs.writeFile(wrapperPath, buildRsyncSshWrapperScript(), { mode: 0o700 });
  await fs.chmod(wrapperPath, 0o700);
  return wrapperPath;
}

export function buildGeminiRsyncArgs(params: {
  source: string;
  destination: string;
  sshCmdPath: string;
  excludes?: readonly string[];
  direction?: 'push' | 'pull';
}): string[] {
  const baseExcludes = params.excludes ?? generateResticExcludes('gemini');
  const excludes = new Set<string>(baseExcludes);
  if (params.direction === 'push') {
    excludes.add('antigravity-cli/conversations');
    excludes.add('antigravity-cli/brain');
  } else if (params.direction === 'pull') {
    excludes.add('antigravity/conversations');
    excludes.add('antigravity/brain');
  }
  const args = ['-az', '--delete', '--partial', '--timeout=60', '-e', params.sshCmdPath];
  for (const pattern of excludes) {
    args.push('--exclude', pattern);
  }
  args.push(params.source, params.destination);
  return args;
}

export async function applyStagedGeminiState(params: {
  stageDir?: string;
  preserveWorkspaces?: string[];
  pathMappings?: WorkspacePathMapping[];
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
}): Promise<boolean> {
  const geminiDir = getGeminiDir();
  const stageDir = params.stageDir ?? path.join(getRagyDir(), 'gemini-stage');
  const preserveList = params.preserveWorkspaces?.filter(Boolean) ?? [];
  const pathMappings = params.pathMappings ?? [];

  await fs.mkdir(geminiDir, { recursive: true });
  await checkpointGeminiSqliteDbs(geminiDir);
  await cleanStaleWalFiles(stageDir);

  const stoppedLs = await stopAntigravityLanguageServer(params.onLine);
  // Detect local deletions first, then merge server tombstones, then purge locally before merging.
  await detectLocalDeletionsIntoTombstones(geminiDir, params.onLine);
  const tombstonedIds = await mergeStageTombstonesIntoLocal(geminiDir, stageDir);
  await purgeTombstonedConversations(geminiDir, tombstonedIds, params.onLine);

  await mergeStagedGeminiIntoLocal(geminiDir, stageDir, preserveList, pathMappings, params.onLine, tombstonedIds);
  await purgeTombstonedConversations(geminiDir, tombstonedIds, params.onLine);
  await checkpointGeminiSqliteDbs(geminiDir);

  const bridgeStats = await bridgeIdeAndCli(params.onLine, pathMappings, preserveList);
  await saveKnownConversationIds(geminiDir);
  if (bridgeStats) {
    params.onLine?.(
      'system',
      `[gemini] Merge diagnostics: IDE=${bridgeStats.ide.total} chats (cliSrc=${bridgeStats.ide.cliSource}, ubuntuWs=${bridgeStats.ide.ubuntuWs}, patchedConvDbs=${bridgeStats.ide.patchedConvDbs}), CLI=${bridgeStats.cli.total} chats (cliSrc=${bridgeStats.cli.cliSource}, ubuntuWs=${bridgeStats.cli.ubuntuWs}, patchedConvDbs=${bridgeStats.cli.patchedConvDbs}), pathMappings=${pathMappings.length}`
    );
  }
  if (stoppedLs) {
    params.onLine?.(
      'system',
      '[gemini] Synced chats & brain ready on disk. Reload Antigravity IDE window if it was open during sync.'
    );
  }
  return stoppedLs;
}

export interface SyncGeminiWithVmParams {
  vmSlug: string;
  direction: 'sync' | 'push' | 'pull';
  freestyleApiKey?: string;
  preserveWorkspaces?: string[];
  pathMappings?: WorkspacePathMapping[];
  dryRun?: boolean;
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
  signal?: AbortSignal;
}

export interface SyncGeminiWithVmDeps {
  execCmd?: typeof execCmd;
  resolveFreestyleBinary?: typeof resolveFreestyleBinary;
  buildExpandedPath?: typeof buildExpandedPath;
  ensureWrapper?: (ragyDir?: string) => Promise<string>;
}

const PY_CHECKPOINT_SQLITE = [
  'import glob, os, sqlite3, sys',
  'gemini_dir = os.path.expanduser(sys.argv[1])',
  "for sub in ('antigravity', 'antigravity-cli'):",
  '    sub_dir = os.path.join(gemini_dir, sub)',
  "    candidates = [os.path.join(sub_dir, 'conversation_summaries.db')]",
  "    candidates.extend(glob.glob(os.path.join(sub_dir, 'conversations', '*.db')))",
  '    for db_path in candidates:',
  "        if os.path.isfile(db_path) and os.path.isfile(db_path + '-wal'):",
  '            try:',
  '                conn = sqlite3.connect(db_path, timeout=2.0)',
  "                conn.execute('PRAGMA wal_checkpoint(TRUNCATE)')",
  '                conn.close()',
  '            except Exception:',
  '                pass',
].join('\n');

async function checkpointRemoteGeminiSqliteDbs(
  vmSlug: string,
  freestyleBin: string,
  runExec: typeof execCmd,
  env: Record<string, string | undefined>,
  signal?: AbortSignal
): Promise<void> {
  const b64 = Buffer.from(PY_CHECKPOINT_SQLITE, 'utf8').toString('base64');
  await runExec(
    freestyleBin,
    [
      'vm',
      'exec',
      vmSlug,
      '--',
      '/bin/sh',
      '-c',
      `printf '%s' '${b64}' | base64 -d | python3 - "$HOME/.gemini"`,
    ],
    { env, signal }
  ).catch(() => {});
}

async function bridgeRemoteGeminiState(
  vmSlug: string,
  freestyleBin: string,
  runExec: typeof execCmd,
  env: Record<string, string | undefined>,
  signal?: AbortSignal
): Promise<void> {
  await runExec(
    freestyleBin,
    [
      'vm',
      'exec',
      vmSlug,
      '--',
      '/bin/sh',
      '-c',
      '"$HOME/.local/bin/ragy" gemini-bridge',
    ],
    { env, signal }
  ).catch(() => {});
}

export async function syncGeminiWithVm(
  params: SyncGeminiWithVmParams,
  deps: SyncGeminiWithVmDeps = {}
): Promise<void> {
  const validSlug = SlugSchema.parse(params.vmSlug);
  const geminiDir = getGeminiDir();
  const stageDir = path.join(getRagyDir(), 'gemini-stage');
  const pullMappings = params.pathMappings ?? [];
  const pushMappings = pullMappings.map((m) => ({ from: m.to, to: m.from }));

  if (params.dryRun) {
    params.onLine?.(
      'system',
      `[dry-run] Would sync ~/.gemini with VM '${validSlug}' via rsync (direction=${params.direction})`
    );
    return;
  }

  const runExec = deps.execCmd ?? execCmd;
  const resolveFreestyle = deps.resolveFreestyleBinary ?? resolveFreestyleBinary;
  const getExpandedPath = deps.buildExpandedPath ?? buildExpandedPath;
  const ensureWrapper = deps.ensureWrapper ?? ensureRsyncSshWrapper;

  await fs.mkdir(geminiDir, { recursive: true });
  await fs.mkdir(stageDir, { recursive: true });

  const [freestyleBin, expandedPath, sshCmdPath] = await Promise.all([
    resolveFreestyle({ onLog: (m) => params.onLine?.('system', m) }),
    getExpandedPath(),
    ensureWrapper(),
  ]);

  const env: Record<string, string | undefined> = {
    PATH: expandedPath,
    RAGY_EXPANDED_PATH: expandedPath,
    RAGY_FREESTYLE_BIN: freestyleBin,
    ...(params.freestyleApiKey ? { FREESTYLE_API_KEY: params.freestyleApiKey } : {}),
  };

  // 1. Checkpoint SQLite WAL files on both client and VM before transferring.
  await checkpointGeminiSqliteDbs(geminiDir);
  if (params.direction === 'pull' || params.direction === 'sync') {
    await bridgeRemoteGeminiState(validSlug, freestyleBin, runExec, env, params.signal);
  }
  await checkpointRemoteGeminiSqliteDbs(validSlug, freestyleBin, runExec, env, params.signal);

  const runRsync = async (source: string, destination: string, direction: 'push' | 'pull') => {
    const args = buildGeminiRsyncArgs({ source, destination, sshCmdPath, direction });
    const res = await runExec('rsync', args, { env, onLine: params.onLine, signal: params.signal });
    // rsync exit 24 = "Partial transfer due to vanished source files" (non-fatal)
    if (res.exitCode !== 0 && res.exitCode !== 24) {
      throw new RagyError({
        code: 'ERR_FREESTYLE_FAILED',
        message: `rsync ~/.gemini transfer failed (exit ${res.exitCode}).`,
        remediation: 'Verify Freestyle VM connectivity and that rsync is installed on both client and VM.',
      });
    }
  };

  if (params.direction === 'pull' || params.direction === 'sync') {
    params.onLine?.('system', `[gemini] Pulling ~/.gemini from VM '${validSlug}' via rsync...`);
    if (pullMappings.length > 0) {
      params.onLine?.(
        'system',
        `[gemini] Active path mappings (${pullMappings.length}): ${pullMappings.map((m) => `${m.from} -> ${m.to}`).join(', ')}`
      );
    }
    await runRsync(`${validSlug}:.gemini/`, `${stageDir.replace(/\/+$/, '')}/`, 'pull');
    await applyStagedGeminiState({
      stageDir,
      preserveWorkspaces: params.preserveWorkspaces,
      pathMappings: pullMappings,
      onLine: params.onLine,
    });
  }

  if (params.direction === 'push' || params.direction === 'sync') {
    if (params.direction === 'push') {
      await checkpointGeminiSqliteDbs(geminiDir);
      const tombstonedIds = await detectLocalDeletionsIntoTombstones(geminiDir, params.onLine);
      await purgeTombstonedConversations(geminiDir, tombstonedIds, params.onLine);
      await bridgeIdeAndCli(params.onLine, pullMappings, params.preserveWorkspaces ?? []);
      await checkpointGeminiSqliteDbs(geminiDir);
      await saveKnownConversationIds(geminiDir);
    }

    params.onLine?.('system', `[gemini] Pushing ~/.gemini to VM '${validSlug}' stage via rsync...`);
    const prepRes = await runExec(
      freestyleBin,
      ['vm', 'exec', validSlug, '--', '/bin/sh', '-c', 'mkdir -p "$HOME/.ragy/gemini-stage"'],
      { env, signal: params.signal }
    );
    if (prepRes.exitCode !== 0) {
      throw new RagyError({
        code: 'ERR_FREESTYLE_FAILED',
        message: `Failed to prepare ~/.ragy/gemini-stage on VM '${validSlug}' (exit ${prepRes.exitCode}).`,
        remediation: 'Verify Freestyle VM connectivity and permissions.',
      });
    }

    await runRsync(`${geminiDir.replace(/\/+$/, '')}/`, `${validSlug}:.ragy/gemini-stage/`, 'push');

    const payloadB64 = Buffer.from(
      JSON.stringify({
        preserveWorkspaces: params.preserveWorkspaces ?? [],
        pathMappings: pushMappings,
      }),
      'utf8'
    ).toString('base64');

    params.onLine?.('system', `[gemini] Merging staged ~/.gemini on VM '${validSlug}' & restarting agy...`);
    const mergeRes = await runExec(
      freestyleBin,
      [
        'vm',
        'exec',
        validSlug,
        '--',
        '/bin/sh',
        '-c',
        `"$HOME/.local/bin/ragy" gemini-merge-stage --payload '${payloadB64}'`,
      ],
      { env, onLine: params.onLine, signal: params.signal }
    );
    if (mergeRes.exitCode !== 0) {
      throw new RagyError({
        code: 'ERR_FREESTYLE_FAILED',
        message: `Failed to merge ~/.gemini on VM '${validSlug}' (exit ${mergeRes.exitCode}).`,
        remediation: 'Check VM logs and ensure `ragy` bundle on VM is up to date (`ragy vm provision`).',
      });
    }
  }
}

export async function pullGeminiState(params: {
  bucket: R2BucketCredentials;
  resticPassword: string;
  snapshotId?: string;
  dryRun?: boolean;
  preserveWorkspaces?: string[];
  pathMappings?: WorkspacePathMapping[];
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
  signal?: AbortSignal;
}): Promise<void> {
  const geminiDir = getGeminiDir();
  if (params.dryRun) {
    params.onLine?.('system', `[dry-run] Would restore ${geminiDir} from R2 bucket '${params.bucket.label}'`);
    return;
  }
  await fs.mkdir(geminiDir, { recursive: true });
  await checkpointGeminiSqliteDbs(geminiDir);

  // Persistent staging dir lets Restic skip unchanged files across pulls instead of re-downloading hundreds of MB.
  const stageDir = path.join(getRagyDir(), 'gemini-stage');
  await fs.mkdir(stageDir, { recursive: true });

  await resticRestore({
    bucket: params.bucket,
    resticPassword: params.resticPassword,
    snapshotId: params.snapshotId,
    targetDir: stageDir,
    tags: ['gemini-state'],
    excludes: generateResticExcludes('gemini'),
    onLine: params.onLine,
    signal: params.signal,
  });

  await applyStagedGeminiState({
    stageDir,
    preserveWorkspaces: params.preserveWorkspaces,
    pathMappings: params.pathMappings,
    onLine: params.onLine,
  });
}

export async function stopAntigravityLanguageServer(
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void,
  deps?: {
    execCmd?: typeof execCmd;
    sleep?: (ms: number) => Promise<void>;
    forceRunInTest?: boolean;
  }
): Promise<boolean> {
  if (!deps?.forceRunInTest && (process.env.VITEST || process.platform === 'win32')) return false;
  const runExec = deps?.execCmd ?? execCmd;
  const sleep = deps?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pattern = 'language_server.*--app_data_dir antigravity';
  const check = await runExec('pgrep', ['-f', pattern]).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  if (check.exitCode !== 0 || !check.stdout.trim()) return false;

  onLine?.('system', '[gemini] Stopping Antigravity GUI language_server so synced chats are not overwritten by RAM cache...');
  await runExec('pkill', ['-TERM', '-f', pattern]).catch(() => {});
  let stopped = false;
  for (let i = 0; i < 15; i++) {
    await sleep(200);
    const still = await runExec('pgrep', ['-f', pattern]).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    if (still.exitCode !== 0 || !still.stdout.trim()) {
      stopped = true;
      break;
    }
  }
  if (!stopped) {
    throw new RagyError({
      code: 'ERR_LOCK_CONTENTION',
      message: 'Antigravity language_server did not exit within 3s. ابتدا Antigravity IDE را ببندید و دوباره تلاش کنید.',
      remediation: 'Close Antigravity IDE completely so SQLite databases are not locked, then retry sync/pull.',
    });
  }
  onLine?.('system', '[gemini] Antigravity language_server stopped cleanly.');
  return true;
}

export async function checkpointGeminiSqliteDbs(geminiDir: string): Promise<void> {
  await execCmd('python3', ['-c', PY_CHECKPOINT_SQLITE, geminiDir]).catch(() => {});
}

async function cleanStaleWalFiles(rootDir: string): Promise<void> {
  for (const sub of ['antigravity', 'antigravity-cli']) {
    const subDir = path.join(rootDir, sub);
    await fs.rm(path.join(subDir, 'conversation_summaries.db-wal'), { force: true }).catch(() => {});
    await fs.rm(path.join(subDir, 'conversation_summaries.db-shm'), { force: true }).catch(() => {});
    const convDir = path.join(subDir, 'conversations');
    try {
      const entries = await fs.readdir(convDir);
      for (const name of entries) {
        if (name.endsWith('.db-wal') || name.endsWith('.db-shm')) {
          await fs.rm(path.join(convDir, name), { force: true }).catch(() => {});
        }
      }
    } catch {
      // conversations dir may not exist
    }
  }
}

interface TombstoneFile {
  version: 1;
  deleted: Record<string, { deletedAt: string }>;
}

interface KnownIdsManifest {
  ide: string[];
  cli: string[];
}

function getTombstonesPath(geminiDir: string): string {
  return path.join(geminiDir, 'ragy-tombstones.json');
}

function getKnownIdsPath(): string {
  return path.join(os.homedir(), '.ragy', 'gemini-known-ids.json');
}

async function readTombstonesFile(filePath: string): Promise<TombstoneFile> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<TombstoneFile>;
    if (parsed && typeof parsed.deleted === 'object' && parsed.deleted !== null) {
      return { version: 1, deleted: parsed.deleted };
    }
  } catch {
    // missing or invalid
  }
  return { version: 1, deleted: {} };
}

async function writeTombstonesFile(filePath: string, data: TombstoneFile): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  await fs.rename(tmp, filePath);
}

async function readKnownIdsManifest(): Promise<KnownIdsManifest | null> {
  try {
    const raw = await fs.readFile(getKnownIdsPath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<KnownIdsManifest>;
    if (parsed && Array.isArray(parsed.ide) && Array.isArray(parsed.cli)) {
      return { ide: parsed.ide, cli: parsed.cli };
    }
  } catch {
    // not initialized yet
  }
  return null;
}

async function writeKnownIdsManifest(manifest: KnownIdsManifest): Promise<void> {
  const filePath = getKnownIdsPath();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  await fs.rename(tmp, filePath);
}

async function getActiveSubdirConversationIds(subDir: string): Promise<Set<string> | null> {
  const dbPath = path.join(subDir, 'conversation_summaries.db');
  const hasDb = await fs.access(dbPath).then(() => true, () => false);
  if (hasDb) {
    const pyList = `
import sqlite3, json, sys
db_path = sys.argv[1]
conn = sqlite3.connect(db_path)
has_tbl = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_summaries'").fetchone()
if not has_tbl:
    print("NO_TABLE")
else:
    rows = [r[0] for r in conn.execute("SELECT conversation_id FROM conversation_summaries").fetchall() if r[0]]
    print(json.dumps(rows))
conn.close()
`.trim();
    const res = await execCmd('python3', ['-c', pyList, dbPath]).catch(() => null);
    if (res && res.exitCode === 0) {
      const out = res.stdout.trim();
      if (out !== 'NO_TABLE') {
        try {
          const ids = JSON.parse(out) as string[];
          return new Set(ids);
        } catch {
          // fallback below
        }
      }
    }
  }

  const convDir = path.join(subDir, 'conversations');
  try {
    const entries = await fs.readdir(convDir, { withFileTypes: true });
    const ids = new Set<string>();
    for (const e of entries) {
      if (e.isFile() && (e.name.endsWith('.db') || e.name.endsWith('.pb'))) {
        ids.add(e.name.replace(/\.(db|pb)$/, ''));
      }
    }
    return ids;
  } catch {
    return null;
  }
}

async function detectLocalDeletionsIntoTombstones(
  geminiDir: string,
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void
): Promise<Set<string>> {
  const tombPath = getTombstonesPath(geminiDir);
  const tombstones = await readTombstonesFile(tombPath);
  const known = await readKnownIdsManifest();
  let addedCount = 0;
  const nowIso = new Date().toISOString();

  if (known) {
    const sides: Array<{ key: 'ide' | 'cli'; sub: string }> = [
      { key: 'ide', sub: 'antigravity' },
      { key: 'cli', sub: 'antigravity-cli' },
    ];
    for (const { key, sub } of sides) {
      const prevIds = known[key];
      if (!prevIds || prevIds.length === 0) continue;
      const subDir = path.join(geminiDir, sub);
      const activeIds = await getActiveSubdirConversationIds(subDir);
      if (!activeIds) continue;
      for (const id of prevIds) {
        if (!activeIds.has(id) && !tombstones.deleted[id]) {
          tombstones.deleted[id] = { deletedAt: nowIso };
          addedCount++;
        }
      }
    }
  }

  if (addedCount > 0) {
    await writeTombstonesFile(tombPath, tombstones);
    onLine?.('system', `[gemini] Recorded ${addedCount} deleted conversation(s) in tombstone manifest.`);
  }
  return new Set(Object.keys(tombstones.deleted));
}

async function mergeStageTombstonesIntoLocal(
  geminiDir: string,
  stageDir: string
): Promise<Set<string>> {
  const localPath = getTombstonesPath(geminiDir);
  const stagePath = getTombstonesPath(stageDir);
  const localTomb = await readTombstonesFile(localPath);
  const stageTomb = await readTombstonesFile(stagePath);

  let changed = false;
  for (const [id, entry] of Object.entries(stageTomb.deleted)) {
    if (!localTomb.deleted[id]) {
      localTomb.deleted[id] = entry;
      changed = true;
    }
  }
  if (changed) {
    await writeTombstonesFile(localPath, localTomb);
  }
  return new Set(Object.keys(localTomb.deleted));
}

async function purgeTombstonedConversations(
  geminiDir: string,
  tombstonedIds: Set<string>,
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void
): Promise<number> {
  if (tombstonedIds.size === 0) return 0;
  const ids = Array.from(tombstonedIds);
  let purgedFiles = 0;

  for (const sub of ['antigravity', 'antigravity-cli']) {
    const subDir = path.join(geminiDir, sub);
    const hasSub = await fs.access(subDir).then(() => true, () => false);
    if (!hasSub) continue;

    for (const id of ids) {
      for (const ext of ['.db', '.db-wal', '.db-shm', '.pb']) {
        const p = path.join(subDir, 'conversations', `${id}${ext}`);
        try {
          await fs.rm(p);
          purgedFiles++;
        } catch {
          // not present
        }
      }
      await fs.rm(path.join(subDir, 'brain', id), { recursive: true, force: true }).catch(() => {});
      await fs.rm(path.join(subDir, 'annotations', id), { recursive: true, force: true }).catch(() => {});
    }

    const dbPath = path.join(subDir, 'conversation_summaries.db');
    const hasDb = await fs.access(dbPath).then(() => true, () => false);
    if (hasDb) {
      const pyDelete = `
import sqlite3, json, sys
db_path = sys.argv[1]
ids = json.loads(sys.argv[2])
if not ids:
    sys.exit(0)
conn = sqlite3.connect(db_path)
q = ",".join("?" for _ in ids)
for tbl in ("conversation_summaries", "conversations_fts", "conversation_parents"):
    has_tbl = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (tbl,)).fetchone()
    if has_tbl:
        try:
            conn.execute(f"DELETE FROM {tbl} WHERE conversation_id IN ({q})", ids)
        except Exception:
            pass
conn.commit()
try:
    conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
except Exception:
    pass
conn.close()
`.trim();
      await execCmd('python3', ['-c', pyDelete, dbPath, JSON.stringify(ids)]).catch(() => {});
    }
  }

  if (purgedFiles > 0) {
    onLine?.('system', `[gemini] Purged ${purgedFiles} tombstoned conversation artifact(s) from disk.`);
  }
  return purgedFiles;
}

async function saveKnownConversationIds(geminiDir: string): Promise<void> {
  const ideIds = await getActiveSubdirConversationIds(path.join(geminiDir, 'antigravity'));
  const cliIds = await getActiveSubdirConversationIds(path.join(geminiDir, 'antigravity-cli'));
  await writeKnownIdsManifest({
    ide: ideIds ? Array.from(ideIds) : [],
    cli: cliIds ? Array.from(cliIds) : [],
  });
}

/**
 * Detects any locally deleted conversations since the last sync/restart, records
 * them in `~/.gemini/ragy-tombstones.json`, and purges leftover `.db`/brain files
 * so `agy` startup reconciliation will not resurrect deleted chats.
 */
export async function syncAndPurgeGeminiTombstones(
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void
): Promise<void> {
  const geminiDir = getGeminiDir();
  await checkpointGeminiSqliteDbs(geminiDir);
  const tombstonedIds = await detectLocalDeletionsIntoTombstones(geminiDir, onLine);
  await purgeTombstonedConversations(geminiDir, tombstonedIds, onLine);
  await saveKnownConversationIds(geminiDir);
}

async function getProtectedConversationIds(
  dbPath: string,
  patterns: string[]
): Promise<Set<string>> {
  const result = new Set<string>();
  const cleanPats = patterns.filter(Boolean);
  if (cleanPats.length === 0) return result;
  try {
    await fs.access(dbPath);
  } catch {
    return result;
  }
  const pyQuery = `
import sqlite3, sys
db_path = sys.argv[1]
pats = [p for p in sys.argv[2:] if p]
if not pats:
    sys.exit(0)
conn = sqlite3.connect(db_path, timeout=2.0)
cur = conn.cursor()
cond = " OR ".join(["workspace_uris LIKE ? OR project_id LIKE ?" for _ in pats])
args = []
for p in pats:
    args.extend([f"%{p}%", f"%{p}%"])
rows = cur.execute(f"SELECT conversation_id FROM conversation_summaries WHERE {cond}", args).fetchall()
for (cid,) in rows:
    print(cid)
conn.close()
`.trim();
  const res = await execCmd('python3', ['-c', pyQuery, dbPath, ...cleanPats]).catch(() => ({ exitCode: 1, stdout: '' }));
  if (res.exitCode === 0) {
    for (const line of res.stdout.split('\n')) {
      const trimmed = line.trim();
      if (trimmed) result.add(trimmed);
    }
  }
  return result;
}

async function getNewerConversationIds(
  srcDb: string,
  destDb: string,
  protectedIds: Set<string> = new Set()
): Promise<Set<string>> {
  const result = new Set<string>();
  try {
    await fs.access(srcDb);
    await fs.access(destDb);
  } catch {
    return result;
  }
  const pyQuery = `
from datetime import datetime, timezone
import sqlite3, sys

dest_db, src_db = sys.argv[1], sys.argv[2]

def parse_lmt(val):
    if not val:
        return (0, 0.0, '')
    s = str(val).strip()
    try:
        if s.endswith('Z'):
            s = s[:-1] + '+00:00'
        s = s.replace(' ', 'T', 1) if ' ' in s[:13] else s
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return (1, dt.timestamp(), s)
    except Exception:
        return (0, 0.0, s)

conn = sqlite3.connect(dest_db, timeout=2.0)
conn.execute("ATTACH DATABASE ? AS src", (src_db,))
m_cols = {r[1] for r in conn.execute("PRAGMA main.table_info(conversation_summaries)").fetchall()}
s_cols = {r[1] for r in conn.execute("PRAGMA src.table_info(conversation_summaries)").fetchall()}
if 'conversation_id' not in m_cols or 'conversation_id' not in s_cols:
    conn.close()
    sys.exit(0)

lmt_expr_m = "last_modified_time" if 'last_modified_time' in m_cols else "''"
lmt_expr_s = "last_modified_time" if 'last_modified_time' in s_cols else "''"
step_expr_m = "step_count" if 'step_count' in m_cols else "0"
step_expr_s = "step_count" if 'step_count' in s_cols else "0"

m_map = {
    r[0]: (parse_lmt(r[1]), int(r[2] or 0))
    for r in conn.execute(f"SELECT conversation_id, {lmt_expr_m}, {step_expr_m} FROM main.conversation_summaries").fetchall()
}
for cid, s_lmt, s_steps in conn.execute(f"SELECT conversation_id, {lmt_expr_s}, {step_expr_s} FROM src.conversation_summaries").fetchall():
    if cid not in m_map:
        print(cid)
        continue
    m_parsed, m_st = m_map[cid]
    s_parsed = parse_lmt(s_lmt)
    s_st = int(s_steps or 0)
    if s_parsed > m_parsed or (s_parsed == m_parsed and s_st > m_st):
        print(cid)
conn.close()
`.trim();
  const res = await execCmd('python3', ['-c', pyQuery, destDb, srcDb]).catch(() => ({ exitCode: 1, stdout: '' }));
  if (res.exitCode === 0) {
    for (const line of res.stdout.split('\n')) {
      const trimmed = line.trim();
      if (trimmed && !protectedIds.has(trimmed)) {
        result.add(trimmed);
      }
    }
  }
  return result;
}

export async function mergeConversationFiles(
  srcConvDir: string,
  destConvDir: string,
  protectedIds: Set<string> = new Set(),
  newerIds: Set<string> = new Set(),
  tombstonedIds: Set<string> = new Set()
): Promise<number> {
  let copiedOrUpdated = 0;
  try {
    await fs.access(srcConvDir);
  } catch {
    return 0;
  }
  await fs.mkdir(destConvDir, { recursive: true });
  const entries = await fs.readdir(srcConvDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.endsWith('.db-wal') || entry.name.endsWith('.db-shm')) continue;
    const cid = entry.name.replace(/\.(db|pb)$/, '');
    if (tombstonedIds.has(cid)) continue;
    const srcFile = path.join(srcConvDir, entry.name);
    const destFile = path.join(destConvDir, entry.name);

    const destExists = await fs.access(destFile).then(() => true, () => false);
    if (destExists) {
      if (protectedIds.has(cid)) continue;
      if (newerIds.has(cid)) {
        await fs.copyFile(srcFile, destFile);
        copiedOrUpdated++;
      }
    } else {
      await fs.copyFile(srcFile, destFile);
      copiedOrUpdated++;
    }
  }
  return copiedOrUpdated;
}

async function copyBrainSubtree(
  srcDir: string,
  destDir: string,
  isProtected: boolean,
  forceNewer: boolean
): Promise<void> {
  await fs.mkdir(destDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyBrainSubtree(srcPath, destPath, isProtected, forceNewer);
      continue;
    }
    if (!entry.isFile()) continue;
    const destExists = await fs.access(destPath).then(() => true, () => false);
    if (destExists) {
      if (isProtected) continue;
      if (forceNewer) {
        await fs.copyFile(srcPath, destPath);
      }
    } else {
      await fs.copyFile(srcPath, destPath);
    }
  }
}

export async function mergeBrainDirs(
  srcBrainDir: string,
  destBrainDir: string,
  protectedIds: Set<string> = new Set(),
  newerIds: Set<string> = new Set(),
  tombstonedIds: Set<string> = new Set()
): Promise<void> {
  try {
    await fs.access(srcBrainDir);
  } catch {
    return;
  }
  await fs.mkdir(destBrainDir, { recursive: true });
  const entries = await fs.readdir(srcBrainDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcBrainDir, entry.name);
    const destPath = path.join(destBrainDir, entry.name);
    if (entry.isDirectory()) {
      const cid = entry.name;
      if (tombstonedIds.has(cid)) continue;
      await copyBrainSubtree(srcPath, destPath, protectedIds.has(cid), newerIds.has(cid)).catch(() => {});
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, destPath).catch(() => {});
    }
  }
}

/**
 * Merges `srcDb` into `destDb` in-place while preserving:
 * - all local-only and server-only conversations
 * - non-empty `title` (never overwritten by '')
 * - empty `source` (never overwritten by 'CORTEX_TRAJECTORY_SOURCE_CLI')
 * - protected local workspaces (`preservePatterns`)
 */
export interface MergeSummaryStats {
  total: number;
  cliSource: number;
  ubuntuWs: number;
  patchedConvDbs: number;
}

const EMPTY_MERGE_STATS: MergeSummaryStats = {
  total: 0,
  cliSource: 0,
  ubuntuWs: 0,
  patchedConvDbs: 0,
};

async function mergeSummaryDbs(
  destDb: string,
  srcDb: string,
  opts: {
    preservePatterns?: string[];
    clearCliSourceWhenTitled?: boolean;
    pathMappings?: WorkspacePathMapping[];
  } = {}
): Promise<MergeSummaryStats> {
  try {
    await fs.access(srcDb);
  } catch {
    return { ...EMPTY_MERGE_STATS };
  }
  let effectiveSrcDb = srcDb;
  try {
    await fs.access(destDb);
  } catch {
    await fs.mkdir(path.dirname(destDb), { recursive: true });
    await fs.copyFile(srcDb, destDb);
    effectiveSrcDb = '';
  }

  const patterns = (opts.preservePatterns ?? []).filter(Boolean);
  const clearCliSource = opts.clearCliSourceWhenTitled ? '1' : '0';
  const localHome = os.homedir().replace(/\\/g, '/');
  const mappingsJson = JSON.stringify(opts.pathMappings ?? []);

  const pyMerge = `
from datetime import datetime, timezone
import json, math, os, re, sqlite3, sys

dest_db, src_db, clear_cli, local_home, mappings_json = sys.argv[1], sys.argv[2], sys.argv[3] == '1', sys.argv[4].rstrip('/'), sys.argv[5]
pats = [p for p in sys.argv[6:] if p]
path_mappings = []
try:
    for item in json.loads(mappings_json):
        f_p = (item.get('from') or '').replace('\\\\', '/').rstrip('/')
        t_p = (item.get('to') or '').replace('\\\\', '/').rstrip('/')
        if f_p and t_p and f_p.lower() != t_p.lower():
            path_mappings.append((f_p, t_p))
    path_mappings.sort(key=lambda x: len(x[0]), reverse=True)
except Exception:
    pass

_HOME_URI_RE = re.compile(r'file:///(?:home/[^/"\\x27\\x5d\\x00-\\x1f\\s]+|Users/[^/"\\x27\\x5d\\x00-\\x1f\\s]+|root)(?=[/"\\x27\\x5d\\x00-\\x1f\\s]|$)')

def _remap_ws(ws):
    if not ws:
        return ws
    out = ws
    for src_p, dst_p in path_mappings:
        src_uri = 'file://' + (src_p if src_p.startswith('/') else '/' + src_p)
        dst_uri = 'file://' + (dst_p if dst_p.startswith('/') else '/' + dst_p)
        out = re.sub(re.escape(src_uri) + r'(?=[/"\\x27\\x5d\\x00-\\x1f\\s]|$)', lambda _m, d=dst_uri: d, out, flags=re.IGNORECASE)
    if local_home:
        out = _HOME_URI_RE.sub(lambda _m: f'file://{local_home}', out)
    return out

def _parse_lmt(val):
    if not val:
        return (0, 0.0, '')
    s = str(val).strip()
    try:
        if s.endswith('Z'):
            s = s[:-1] + '+00:00'
        s = s.replace(' ', 'T', 1) if ' ' in s[:13] else s
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return (1, dt.timestamp(), s)
    except Exception:
        return (0, 0.0, s)

def _read_varint(b, i):
    res = 0
    shift = 0
    while True:
        byte = b[i]
        i += 1
        res |= (byte & 0x7F) << shift
        if not (byte & 0x80):
            return res, i
        shift += 7

def _varint(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            break
    return bytes(out)

def _patch_embedded_ws(b, depth=0):
    out = bytearray()
    i = 0
    changed = False
    n = len(b)
    while i < n:
        tag_start = i
        tag, i = _read_varint(b, i)
        fn, wt = tag >> 3, tag & 7
        if wt == 0:
            _, i = _read_varint(b, i)
            out.extend(b[tag_start:i])
        elif wt == 1:
            i += 8
            out.extend(b[tag_start:i])
        elif wt == 5:
            i += 4
            out.extend(b[tag_start:i])
        elif wt == 2:
            ln, i = _read_varint(b, i)
            payload = b[i:i+ln]
            i += ln
            patched_payload = payload
            if fn in (1, 2, 7):
                if depth < 2 and fn == 1 and not payload.startswith((b'file://', b'[')):
                    try:
                        sub_p, sub_c = _patch_embedded_ws(payload, depth + 1)
                        if sub_c:
                            patched_payload = sub_p
                            changed = True
                    except Exception:
                        pass
                if patched_payload is payload:
                    try:
                        s = payload.decode('utf-8')
                        if 'file:///' in s:
                            remapped = _remap_ws(s)
                            if remapped != s:
                                patched_payload = remapped.encode('utf-8')
                                changed = True
                    except Exception:
                        if depth < 2 and fn == 1:
                            try:
                                sub_p, sub_c = _patch_embedded_ws(payload, depth + 1)
                                if sub_c:
                                    patched_payload = sub_p
                                    changed = True
                            except Exception:
                                pass
            elif depth < 2 and fn in (9, 17):
                try:
                    sub_p, sub_c = _patch_embedded_ws(payload, depth + 1)
                    if sub_c:
                        patched_payload = sub_p
                        changed = True
                except Exception:
                    pass
            if patched_payload is not payload:
                out.extend(_varint(tag) + _varint(len(patched_payload)) + patched_payload)
            else:
                out.extend(b[tag_start:i])
        else:
            return b, False
    return (bytes(out), True) if changed else (b, False)

def _patch_raw_summary(raw_val, strip_cli):
    if not raw_val:
        return raw_val
    b = bytes(raw_val)
    try:
        out = bytearray()
        i = 0
        n = len(b)
        changed = False
        while i < n:
            tag_start = i
            tag, i = _read_varint(b, i)
            fn, wt = tag >> 3, tag & 7
            if wt == 0:
                val, i = _read_varint(b, i)
                # Field 20 is TrajectorySummary.source (17 = CORTEX_TRAJECTORY_SOURCE_CLI).
                if strip_cli and fn == 20 and val == 17:
                    changed = True
                    continue
                out.extend(b[tag_start:i])
            elif wt == 1:
                i += 8
                out.extend(b[tag_start:i])
            elif wt == 5:
                i += 4
                out.extend(b[tag_start:i])
            elif wt == 2:
                ln, i = _read_varint(b, i)
                payload = b[i:i+ln]
                i += ln
                if fn in (9, 17):
                    sub_p, sub_c = _patch_embedded_ws(payload, 0)
                    if sub_c:
                        out.extend(_varint(tag) + _varint(len(sub_p)) + sub_p)
                        changed = True
                        continue
                out.extend(b[tag_start:i])
            else:
                return raw_val
        return bytes(out) if changed else raw_val
    except Exception:
        return raw_val

def _extract_title_from_raw_summary(raw_val):
    if not raw_val:
        return ''
    b = bytes(raw_val)
    try:
        i = 0
        n = len(b)
        while i < n:
            tag, i = _read_varint(b, i)
            fn, wt = tag >> 3, tag & 7
            if wt == 0:
                _, i = _read_varint(b, i)
            elif wt == 1:
                i += 8
            elif wt == 5:
                i += 4
            elif wt == 2:
                ln, i = _read_varint(b, i)
                payload = b[i:i+ln]
                i += ln
                if fn == 1:
                    return payload.decode('utf-8', errors='ignore').strip()
            else:
                break
    except Exception:
        pass
    return ''

conn = sqlite3.connect(dest_db, timeout=5.0)
main_cols = [r[1] for r in conn.execute("PRAGMA main.table_info(conversation_summaries)").fetchall()]
has_title = 'title' in main_cols
has_source = 'source' in main_cols
has_lmt = 'last_modified_time' in main_cols
has_steps = 'step_count' in main_cols
has_raw = 'raw_summary' in main_cols
has_ws = 'workspace_uris' in main_cols
has_pid = 'project_id' in main_cols

if src_db:
    conn.execute("ATTACH DATABASE ? AS src", (src_db,))
    src_cols = [r[1] for r in conn.execute("PRAGMA src.table_info(conversation_summaries)").fetchall()]
    common_cols = [c for c in main_cols if c in src_cols]
    if not common_cols or 'conversation_id' not in common_cols:
        conn.close()
        sys.exit(0)

    col_list = ", ".join(common_cols)

    # 1. Insert any conversations present in src that do not exist in main
    conn.execute(f"INSERT OR IGNORE INTO main.conversation_summaries ({col_list}) SELECT {col_list} FROM src.conversation_summaries")

    # 2. Build protected set from main so local protected workspaces are not overwritten by older src rows
    protected_ids = set()
    if pats:
        cond = " OR ".join(["workspace_uris LIKE ? OR project_id LIKE ?" for _ in pats])
        args = []
        for p in pats:
            args.extend([f"%{p}%", f"%{p}%"])
        for (cid,) in conn.execute(f"SELECT conversation_id FROM main.conversation_summaries WHERE {cond}", args).fetchall():
            protected_ids.add(cid)

    main_rows = {
        r[0]: dict(zip(common_cols, r))
        for r in conn.execute(f"SELECT {col_list} FROM main.conversation_summaries").fetchall()
    }
    src_rows = {
        r[0]: dict(zip(common_cols, r))
        for r in conn.execute(f"SELECT {col_list} FROM src.conversation_summaries").fetchall()
    }

    for cid, s in src_rows.items():
        m = main_rows.get(cid)
        if not m:
            continue

        m_title = (m.get('title') or '').strip() if has_title else ''
        s_title = (s.get('title') or '').strip() if has_title else ''
        m_lmt = _parse_lmt(m.get('last_modified_time')) if has_lmt else (0, 0.0, '')
        s_lmt = _parse_lmt(s.get('last_modified_time')) if has_lmt else (0, 0.0, '')
        m_steps = int(m.get('step_count') or 0) if has_steps else 0
        s_steps = int(s.get('step_count') or 0) if has_steps else 0

        if has_ws:
            s['workspace_uris'] = _remap_ws(s.get('workspace_uris'))

        if cid in protected_ids:
            if has_title and not m_title and s_title:
                updates = ["title = ?"]
                params = [s['title']]
                if has_raw and s.get('raw_summary'):
                    updates.append("raw_summary = ?")
                    params.append(s['raw_summary'])
                if has_source and (m.get('source') or '') == 'CORTEX_TRAJECTORY_SOURCE_CLI' and (s.get('source') or '') == '':
                    updates.append("source = ''")
                params.append(cid)
                conn.execute(f"UPDATE main.conversation_summaries SET {', '.join(updates)} WHERE conversation_id = ?", params)
            continue

        src_newer = s_lmt > m_lmt or (s_lmt == m_lmt and s_steps > m_steps)
        if src_newer:
            merged = dict(s)
            if has_title and not s_title and m_title:
                merged['title'] = m['title']
                if has_raw and m.get('raw_summary'):
                    merged['raw_summary'] = m['raw_summary']
            if has_source and (m.get('source') or '') == '' and (s.get('source') or '') == 'CORTEX_TRAJECTORY_SOURCE_CLI':
                merged['source'] = ''
            if has_ws and not (s.get('workspace_uris') or '').strip() and (m.get('workspace_uris') or '').strip():
                merged['workspace_uris'] = m['workspace_uris']
            if has_pid and not (s.get('project_id') or '').strip() and (m.get('project_id') or '').strip():
                merged['project_id'] = m['project_id']
            if has_raw and not s.get('raw_summary') and m.get('raw_summary'):
                merged['raw_summary'] = m['raw_summary']
            set_clause = ", ".join([f"{c} = ?" for c in common_cols if c != 'conversation_id'])
            vals = [merged[c] for c in common_cols if c != 'conversation_id'] + [cid]
            conn.execute(f"UPDATE main.conversation_summaries SET {set_clause} WHERE conversation_id = ?", vals)
        else:
            updates = []
            params = []
            m_is_cli = has_source and (m.get('source') or '') == 'CORTEX_TRAJECTORY_SOURCE_CLI'
            s_is_ide = has_source and (s.get('source') or '') == ''
            if has_title and not m_title and s_title:
                updates.append("title = ?")
                params.append(s['title'])
                if has_raw and s.get('raw_summary'):
                    updates.append("raw_summary = ?")
                    params.append(s['raw_summary'])
            elif m_is_cli and s_is_ide and has_raw and s.get('raw_summary'):
                updates.append("raw_summary = ?")
                params.append(s['raw_summary'])
            elif has_raw and not m.get('raw_summary') and s.get('raw_summary'):
                updates.append("raw_summary = ?")
                params.append(s['raw_summary'])
            if m_is_cli and s_is_ide:
                updates.append("source = ''")
            if has_ws and not (m.get('workspace_uris') or '').strip() and (s.get('workspace_uris') or '').strip():
                updates.append("workspace_uris = ?")
                params.append(s['workspace_uris'])
            if has_pid and not (m.get('project_id') or '').strip() and (s.get('project_id') or '').strip():
                updates.append("project_id = ?")
                params.append(s['project_id'])
            if updates:
                params.append(cid)
                conn.execute(f"UPDATE main.conversation_summaries SET {', '.join(updates)} WHERE conversation_id = ?", params)

if clear_cli and has_source:
    conn.execute("UPDATE main.conversation_summaries SET source = '' WHERE source = 'CORTEX_TRAJECTORY_SOURCE_CLI'")

if has_ws:
    for cid, ws in conn.execute("SELECT conversation_id, workspace_uris FROM main.conversation_summaries WHERE workspace_uris IS NOT NULL AND workspace_uris != ''").fetchall():
        remapped = _remap_ws(ws)
        if remapped != ws:
            conn.execute("UPDATE main.conversation_summaries SET workspace_uris = ? WHERE conversation_id = ?", (remapped, cid))

if has_raw:
    for cid, raw in conn.execute("SELECT conversation_id, raw_summary FROM main.conversation_summaries WHERE raw_summary IS NOT NULL AND length(raw_summary) > 0").fetchall():
        patched = _patch_raw_summary(raw, clear_cli)
        if patched != bytes(raw):
            conn.execute("UPDATE main.conversation_summaries SET raw_summary = ? WHERE conversation_id = ?", (patched, cid))

if has_title and has_raw:
    for cid, raw in conn.execute("SELECT conversation_id, raw_summary FROM main.conversation_summaries WHERE (title IS NULL OR trim(title) = '') AND raw_summary IS NOT NULL AND length(raw_summary) > 0").fetchall():
        extracted_title = _extract_title_from_raw_summary(raw)
        if extracted_title:
            conn.execute("UPDATE main.conversation_summaries SET title = ? WHERE conversation_id = ?", (extracted_title, cid))

# Keep FTS index in sync if present
has_fts = conn.execute("SELECT 1 FROM main.sqlite_master WHERE type='table' AND name='conversations_fts'").fetchone()
if has_fts:
    try:
        conn.execute("INSERT INTO main.conversations_fts(conversations_fts) VALUES('rebuild')")
    except Exception:
        pass

conn.commit()
try:
    conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
except Exception:
    pass

# Patch per-conversation SQLite DBs so language_server cannot revert source/workspace_uris on restart
conv_dir = os.path.join(os.path.dirname(dest_db), 'conversations')
patched_conv_dbs = 0
if os.path.isdir(conv_dir):
    for fname in os.listdir(conv_dir):
        if not fname.endswith('.db'):
            continue
        fpath = os.path.join(conv_dir, fname)
        try:
            cconn = sqlite3.connect(fpath, timeout=2.0)
            changed_db = False
            if clear_cli:
                has_tm = cconn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trajectory_meta'").fetchone()
                if has_tm:
                    cur_tm = cconn.execute("UPDATE trajectory_meta SET source = 1 WHERE source = 17")
                    if cur_tm.rowcount and cur_tm.rowcount > 0:
                        changed_db = True
            has_tmb = cconn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trajectory_metadata_blob'").fetchone()
            if has_tmb:
                for row_id, blob in cconn.execute("SELECT id, data FROM trajectory_metadata_blob WHERE data IS NOT NULL AND length(data) > 0").fetchall():
                    patched_blob, sub_c = _patch_embedded_ws(bytes(blob), 0)
                    if sub_c:
                        cconn.execute("UPDATE trajectory_metadata_blob SET data = ? WHERE id = ?", (patched_blob, row_id))
                        changed_db = True
            if changed_db:
                cconn.commit()
                try:
                    cconn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                except Exception:
                    pass
                patched_conv_dbs += 1
            cconn.close()
        except Exception:
            pass

# Rebuild agyhub_summaries_proto.pb / jetbox_summaries_proto.pb so language_server does not overwrite DB on restart
if has_raw:
    sub_name = os.path.basename(os.path.dirname(dest_db))
    proto_name = 'agyhub_summaries_proto.pb' if sub_name == 'antigravity' else ('jetbox_summaries_proto.pb' if sub_name == 'antigravity-cli' else '')
    if proto_name:
        buf = bytearray()
        for cid, raw in conn.execute("SELECT conversation_id, raw_summary FROM main.conversation_summaries WHERE raw_summary IS NOT NULL AND length(raw_summary) > 0").fetchall():
            cid_b = cid.encode('utf-8')
            raw_b = bytes(raw)
            entry = b'\\x0a' + _varint(len(cid_b)) + cid_b + b'\\x12' + _varint(len(raw_b)) + raw_b
            buf.extend(b'\\x0a' + _varint(len(entry)) + entry)
        if os.path.isdir(conv_dir):
            for fname in os.listdir(conv_dir):
                if fname.endswith('.db'):
                    cid = fname[:-3]
                    try:
                        mtime_sec = math.ceil(os.stat(os.path.join(conv_dir, fname)).st_mtime)
                    except OSError:
                        continue
                    cid_b = cid.encode('utf-8')
                    f2_entry = b'\\x0a' + _varint(len(cid_b)) + cid_b + b'\\x10' + _varint(mtime_sec)
                    buf.extend(b'\\x12' + _varint(len(f2_entry)) + f2_entry)
        if buf:
            proto_path = os.path.join(os.path.dirname(dest_db), proto_name)
            tmp_proto = proto_path + '.tmp'
            with open(tmp_proto, 'wb') as pf:
                pf.write(buf)
            os.replace(tmp_proto, proto_path)

total_rows = conn.execute("SELECT COUNT(*) FROM main.conversation_summaries").fetchone()[0]
cli_rows = conn.execute("SELECT COUNT(*) FROM main.conversation_summaries WHERE source = 'CORTEX_TRAJECTORY_SOURCE_CLI'").fetchone()[0] if has_source else 0
ubuntu_rows = conn.execute("SELECT COUNT(*) FROM main.conversation_summaries WHERE lower(workspace_uris) LIKE '%/home/ubuntu%'").fetchone()[0] if has_ws else 0
print(json.dumps({
    "total": total_rows,
    "cliSource": cli_rows,
    "ubuntuWs": ubuntu_rows,
    "patchedConvDbs": patched_conv_dbs,
}))

conn.close()
`.trim();

  const res = await execCmd('python3', ['-c', pyMerge, destDb, effectiveSrcDb, clearCliSource, localHome, mappingsJson, ...patterns]);
  if (res.exitCode !== 0) {
    throw new Error(`mergeSummaryDbs failed (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`);
  }
  const lastLine = res.stdout.trim().split('\n').pop() ?? '';
  try {
    const parsed = JSON.parse(lastLine) as Partial<MergeSummaryStats>;
    return {
      total: Number(parsed.total ?? 0),
      cliSource: Number(parsed.cliSource ?? 0),
      ubuntuWs: Number(parsed.ubuntuWs ?? 0),
      patchedConvDbs: Number(parsed.patchedConvDbs ?? 0),
    };
  } catch {
    return { ...EMPTY_MERGE_STATS };
  }
}

function splitMarkdownSections(content: string): {
  preamble: string[];
  sections: Array<{ heading: string; lines: string[] }>;
} {
  const preamble: string[] = [];
  const sections: Array<{ heading: string; lines: string[] }> = [];
  let current: { heading: string; lines: string[] } | null = null;

  for (const line of content.split(/\r?\n/)) {
    if (line.startsWith('## ')) {
      current = { heading: line.trim(), lines: [] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  return { preamble, sections };
}

/**
 * Merges staged lessons-learned.md into local lessons-learned.md by combining
 * sections and unique lines so neither client nor server edits are lost.
 */
async function mergeLessonsLearned(stagedPath: string, localPath: string): Promise<void> {
  let stagedContent: string;
  try {
    stagedContent = await fs.readFile(stagedPath, 'utf-8');
  } catch {
    return;
  }

  let localContent: string;
  try {
    localContent = await fs.readFile(localPath, 'utf-8');
  } catch {
    await fs.copyFile(stagedPath, localPath).catch(() => {});
    return;
  }

  if (stagedContent === localContent) return;

  const localParsed = splitMarkdownSections(localContent);
  const stagedParsed = splitMarkdownSections(stagedContent);

  const localPreambleSet = new Set(localParsed.preamble.map((l) => l.trim()).filter(Boolean));
  for (const line of stagedParsed.preamble) {
    const trimmed = line.trim();
    if (trimmed && !localPreambleSet.has(trimmed)) {
      localParsed.preamble.push(line);
      localPreambleSet.add(trimmed);
    }
  }

  const sectionByHeading = new Map(localParsed.sections.map((s) => [s.heading, s]));
  for (const stagedSec of stagedParsed.sections) {
    const existing = sectionByHeading.get(stagedSec.heading);
    if (!existing) {
      const cloned = { heading: stagedSec.heading, lines: [...stagedSec.lines] };
      localParsed.sections.push(cloned);
      sectionByHeading.set(stagedSec.heading, cloned);
      continue;
    }
    const existingSet = new Set(existing.lines.map((l) => l.trim()).filter(Boolean));
    for (const line of stagedSec.lines) {
      const trimmed = line.trim();
      if (trimmed && !existingSet.has(trimmed)) {
        while (existing.lines.length > 0 && existing.lines[existing.lines.length - 1]?.trim() === '') {
          existing.lines.pop();
        }
        existing.lines.push(line);
        existingSet.add(trimmed);
      }
    }
  }

  const outParts: string[] = [];
  const preambleText = localParsed.preamble.join('\n').trimEnd();
  if (preambleText) outParts.push(preambleText);
  for (const sec of localParsed.sections) {
    const body = sec.lines.join('\n').trim();
    outParts.push(body ? `${sec.heading}\n${body}` : sec.heading);
  }
  const merged = outParts.join('\n\n') + '\n';
  if (merged !== localContent) {
    await fs.writeFile(localPath, merged, 'utf-8');
  }
}

async function mergeStagedGeminiIntoLocal(
  geminiDir: string,
  stageDir: string,
  workspaces: string[],
  pathMappings: WorkspacePathMapping[],
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void,
  tombstonedIds: Set<string> = new Set()
): Promise<void> {
  const patterns = workspaces.map((w) => w.replace(/[^a-zA-Z0-9._-]/g, '')).filter(Boolean);

  // Copy non-chat top-level files/dirs from stageDir (skills, mcp, settings, etc.) without clobbering
  // live conversation stores, tombstones, or lessons-learned.md.
  const skipTopEntries = new Set(['antigravity', 'antigravity-cli', 'lessons-learned.md', 'ragy-tombstones.json']);
  try {
    const topEntries = await fs.readdir(stageDir, { withFileTypes: true });
    for (const entry of topEntries) {
      if (skipTopEntries.has(entry.name)) continue;
      const src = path.join(stageDir, entry.name);
      const dest = path.join(geminiDir, entry.name);
      await fs.cp(src, dest, { recursive: true, force: true }).catch(() => {});
    }
  } catch {
    // ignore
  }

  await mergeLessonsLearned(path.join(stageDir, 'lessons-learned.md'), path.join(geminiDir, 'lessons-learned.md'));

  for (const sub of ['antigravity', 'antigravity-cli']) {
    const stageSub = path.join(stageDir, sub);
    const localSub = path.join(geminiDir, sub);
    try {
      await fs.access(stageSub);
    } catch {
      continue;
    }
    await fs.mkdir(localSub, { recursive: true });

    // Copy auxiliary files (e.g. mcp, settings, chapter_titles) without clobbering live DBs/proto caches
    const skipSubEntries = new Set([
      'conversations',
      'brain',
      'conversation_summaries.db',
      'conversation_summaries.db-wal',
      'conversation_summaries.db-shm',
      'agyhub_summaries_proto.pb',
      'jetbox_summaries_proto.pb',
    ]);
    const subEntries = await fs.readdir(stageSub, { withFileTypes: true }).catch(() => []);
    for (const entry of subEntries) {
      if (skipSubEntries.has(entry.name)) continue;
      await fs.cp(path.join(stageSub, entry.name), path.join(localSub, entry.name), {
        recursive: true,
        force: true,
      }).catch(() => {});
    }

    // Only seed proto summary cache if local doesn't have one yet
    for (const protoName of ['agyhub_summaries_proto.pb', 'jetbox_summaries_proto.pb']) {
      const stagedProto = path.join(stageSub, protoName);
      const localProto = path.join(localSub, protoName);
      try {
        await fs.access(stagedProto);
        await fs.access(localProto).catch(async () => {
          await fs.copyFile(stagedProto, localProto).catch(() => {});
        });
      } catch {
        // staged proto not present
      }
    }

    const localDb = path.join(localSub, 'conversation_summaries.db');
    const stageDb = path.join(stageSub, 'conversation_summaries.db');
    const ideProtected = await getProtectedConversationIds(path.join(geminiDir, 'antigravity', 'conversation_summaries.db'), patterns);
    const cliProtected = await getProtectedConversationIds(path.join(geminiDir, 'antigravity-cli', 'conversation_summaries.db'), patterns);
    const protectedIds = new Set([...ideProtected, ...cliProtected]);
    const newerIds = await getNewerConversationIds(stageDb, localDb, protectedIds);

    await mergeConversationFiles(
      path.join(stageSub, 'conversations'),
      path.join(localSub, 'conversations'),
      protectedIds,
      newerIds,
      tombstonedIds
    );
    await mergeBrainDirs(
      path.join(stageSub, 'brain'),
      path.join(localSub, 'brain'),
      protectedIds,
      newerIds,
      tombstonedIds
    );
    await mergeSummaryDbs(localDb, stageDb, {
      preservePatterns: patterns,
      clearCliSourceWhenTitled: true,
      pathMappings,
    });
  }

  onLine?.(
    'system',
    patterns.length > 0
      ? `[gemini] Merged server & local memory/chats (preserved [${workspaces.join(', ')}]).`
      : '[gemini] Merged server & local memory and chats.'
  );
}

export interface BridgeSummaryStats {
  ide: MergeSummaryStats;
  cli: MergeSummaryStats;
}

/**
 * Bidirectional IDE <-> CLI bridge:
 * Synchronizes conversations/, brain/, and conversation_summaries.db between
 * ~/.gemini/antigravity/ (Desktop IDE) and ~/.gemini/antigravity-cli/ (CLI / Web UI)
 * without overwriting either side's summaries.
 */
export async function bridgeIdeAndCli(
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void,
  pathMappings: WorkspacePathMapping[] = [],
  preserveWorkspaces: string[] = []
): Promise<BridgeSummaryStats | null> {
  const geminiDir = getGeminiDir();
  const ideDir = path.join(geminiDir, 'antigravity');
  const cliDir = path.join(geminiDir, 'antigravity-cli');

  const hasIde = await fs.access(ideDir).then(() => true, () => false);
  const hasCli = await fs.access(cliDir).then(() => true, () => false);
  if (!hasIde && !hasCli) return null;

  await fs.mkdir(ideDir, { recursive: true });
  await fs.mkdir(cliDir, { recursive: true });

  const ideDb = path.join(ideDir, 'conversation_summaries.db');
  const cliDb = path.join(cliDir, 'conversation_summaries.db');

  const tombstonedIds = await detectLocalDeletionsIntoTombstones(geminiDir, onLine);
  await purgeTombstonedConversations(geminiDir, tombstonedIds, onLine);

  const patterns = preserveWorkspaces.map((w) => w.replace(/[^a-zA-Z0-9._-]/g, '')).filter(Boolean);
  const ideProtected = await getProtectedConversationIds(ideDb, patterns);
  const cliProtected = await getProtectedConversationIds(cliDb, patterns);

  const cliNewerForIde = await getNewerConversationIds(cliDb, ideDb, ideProtected);
  const ideNewerForCli = await getNewerConversationIds(ideDb, cliDb, cliProtected);

  const ideCopied = await mergeConversationFiles(
    path.join(cliDir, 'conversations'),
    path.join(ideDir, 'conversations'),
    ideProtected,
    cliNewerForIde,
    tombstonedIds
  );
  const cliCopied = await mergeConversationFiles(
    path.join(ideDir, 'conversations'),
    path.join(cliDir, 'conversations'),
    cliProtected,
    ideNewerForCli,
    tombstonedIds
  );

  await mergeBrainDirs(path.join(cliDir, 'brain'), path.join(ideDir, 'brain'), ideProtected, cliNewerForIde, tombstonedIds);
  await mergeBrainDirs(path.join(ideDir, 'brain'), path.join(cliDir, 'brain'), cliProtected, ideNewerForCli, tombstonedIds);

  const ideStats = await mergeSummaryDbs(ideDb, cliDb, {
    preservePatterns: patterns,
    clearCliSourceWhenTitled: true,
    pathMappings,
  });
  const cliStats = await mergeSummaryDbs(cliDb, ideDb, {
    preservePatterns: patterns,
    clearCliSourceWhenTitled: true,
    pathMappings,
  });
  await purgeTombstonedConversations(geminiDir, tombstonedIds, onLine);
  await saveKnownConversationIds(geminiDir);

  if (ideCopied > 0 || cliCopied > 0) {
    onLine?.('system', `[bridge] Synced conversations bidirectionally (CLI->IDE: ${ideCopied}, IDE->CLI: ${cliCopied}).`);
  } else {
    onLine?.('system', '[bridge] Synced IDE <-> CLI conversation summaries.');
  }

  await pruneUntitledCliConversations(cliDb, cliDir, onLine);
  return { ide: ideStats, cli: cliStats };
}

/**
 * @deprecated Use `bridgeIdeAndCli` (kept as alias for backwards compatibility).
 */
export const bridgeIdeToCli = bridgeIdeAndCli;

async function pruneUntitledCliConversations(
  dbPath: string,
  cliDir: string,
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void
): Promise<void> {
  try {
    const pyScript = `
import sqlite3, sys, os, shutil
db_path, cli_dir = sys.argv[1], sys.argv[2]
conn = sqlite3.connect(db_path)
cur = conn.cursor()
cur.execute("""
  SELECT conversation_id FROM conversation_summaries
  WHERE (title = '' OR title = 'Untitled Conversation')
    AND (project_id = 'CLI Project' OR workspace_uris = '' OR workspace_uris = '[]')
    AND step_count <= 1
""")
ids = [r[0] for r in cur.fetchall()]
if ids:
  q = ','.join('?' for _ in ids)
  cur.execute(f"DELETE FROM conversation_summaries WHERE conversation_id IN ({q})", ids)
  try:
    cur.execute(f"DELETE FROM conversations_fts WHERE conversation_id IN ({q})", ids)
  except Exception:
    pass
  conn.commit()
  for cid in ids:
    pb = os.path.join(cli_dir, 'conversations', f'{cid}.pb')
    if os.path.isfile(pb) and os.path.getsize(pb) == 0:
      os.remove(pb)
    bdir = os.path.join(cli_dir, 'brain', cid)
    if os.path.isdir(bdir) and not os.listdir(bdir):
      shutil.rmtree(bdir, ignore_errors=True)
print(len(ids))
conn.close()
`.trim();
    const res = await execCmd('python3', ['-c', pyScript, dbPath, cliDir]);
    const count = Number.parseInt(res.stdout.trim(), 10);
    if (res.exitCode === 0 && count > 0) {
      onLine?.('system', `[bridge] Pruned ${count} empty 'Untitled Conversation' entries from CLI Project.`);
    }
  } catch {
    // Non-fatal cleanup
  }
}
