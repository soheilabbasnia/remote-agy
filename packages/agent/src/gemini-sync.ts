import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { generateResticExcludes, R2BucketCredentials } from '@remote-agy/core';
import { resticBackup, resticRestore } from './restic.js';
import { execCmd } from './exec.js';

export function getGeminiDir(): string {
  return path.join(os.homedir(), '.gemini');
}

export async function pushGeminiState(params: {
  bucket: R2BucketCredentials;
  resticPassword: string;
  dryRun?: boolean;
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
  signal?: AbortSignal;
}): Promise<void> {
  const geminiDir = getGeminiDir();
  await fs.mkdir(geminiDir, { recursive: true });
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

export async function pullGeminiState(params: {
  bucket: R2BucketCredentials;
  resticPassword: string;
  snapshotId?: string;
  dryRun?: boolean;
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
  signal?: AbortSignal;
}): Promise<void> {
  const geminiDir = getGeminiDir();
  if (params.dryRun) {
    params.onLine?.('system', `[dry-run] Would restore ${geminiDir} from R2 bucket '${params.bucket.label}'`);
    return;
  }
  await fs.mkdir(geminiDir, { recursive: true });
  await resticRestore({
    bucket: params.bucket,
    resticPassword: params.resticPassword,
    snapshotId: params.snapshotId,
    targetDir: geminiDir,
    tags: ['gemini-state'],
    onLine: params.onLine,
    signal: params.signal,
  });
  await bridgeIdeToCli(params.onLine);
}

/**
 * IDE-to-CLI bridge:
 * Copies non-conflicting conversations/, brain/, and clean conversation_summaries.db
 * (removing stale -wal/-shm) from ~/.gemini/antigravity/ to ~/.gemini/antigravity-cli/.
 */
export async function bridgeIdeToCli(
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void
): Promise<void> {
  const geminiDir = getGeminiDir();
  const ideDir = path.join(geminiDir, 'antigravity');
  const cliDir = path.join(geminiDir, 'antigravity-cli');

  try {
    await fs.access(ideDir);
  } catch {
    return;
  }

  await fs.mkdir(cliDir, { recursive: true });

  for (const sub of ['conversations', 'brain']) {
    const src = path.join(ideDir, sub);
    const dest = path.join(cliDir, sub);
    try {
      await fs.access(src);
      await fs.mkdir(dest, { recursive: true });
      await fs.cp(src, dest, { recursive: true, force: false, errorOnExist: false });
      onLine?.('system', `[bridge] Synced ${sub}/ -> antigravity-cli/${sub}/`);
    } catch {
      // Source subdir doesn't exist
    }
  }

  const srcDb = path.join(ideDir, 'conversation_summaries.db');
  const destDb = path.join(cliDir, 'conversation_summaries.db');
  try {
    await fs.access(srcDb);
    await fs.rm(`${destDb}-wal`, { force: true }).catch(() => {});
    await fs.rm(`${destDb}-shm`, { force: true }).catch(() => {});
    await fs.copyFile(srcDb, destDb);
    onLine?.('system', '[bridge] Copied clean conversation_summaries.db to antigravity-cli/');
    await pruneUntitledCliConversations(destDb, cliDir, onLine);
  } catch {
    // DB doesn't exist yet
  }
}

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
