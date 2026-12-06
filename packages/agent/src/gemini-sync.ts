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
  preserveWorkspaces?: string[];
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
  signal?: AbortSignal;
}): Promise<void> {
  const geminiDir = getGeminiDir();
  if (params.dryRun) {
    params.onLine?.('system', `[dry-run] Would restore ${geminiDir} from R2 bucket '${params.bucket.label}'`);
    return;
  }
  await fs.mkdir(geminiDir, { recursive: true });

  const preserveList = params.preserveWorkspaces?.filter(Boolean) ?? [];
  const preserveDir = await snapshotLocalWorkspaces(geminiDir, preserveList, params.onLine);

  try {
    await resticRestore({
      bucket: params.bucket,
      resticPassword: params.resticPassword,
      snapshotId: params.snapshotId,
      targetDir: geminiDir,
      tags: ['gemini-state'],
      onLine: params.onLine,
      signal: params.signal,
    });
  } finally {
    if (preserveDir) {
      await restoreLocalWorkspaces(geminiDir, preserveDir, preserveList, params.onLine);
    }
  }
  await bridgeIdeToCli(params.onLine);
}

async function snapshotLocalWorkspaces(
  geminiDir: string,
  workspaces: string[],
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void
): Promise<string | undefined> {
  try {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ragy-preserve-'));
    const lessonsSrc = path.join(geminiDir, 'lessons-learned.md');
    await fs.copyFile(lessonsSrc, path.join(tmpDir, 'lessons-learned.md')).catch(() => {});

    const patterns = workspaces.map((w) => w.replace(/[^a-zA-Z0-9._-]/g, ''));
    let totalPreserved = 0;

    for (const sub of ['antigravity', 'antigravity-cli']) {
      const subDir = path.join(geminiDir, sub);
      const dbPath = path.join(subDir, 'conversation_summaries.db');
      try {
        await fs.access(dbPath);
      } catch {
        continue;
      }
      const subTmp = path.join(tmpDir, sub);
      await fs.mkdir(path.join(subTmp, 'conversations'), { recursive: true });
      await fs.mkdir(path.join(subTmp, 'brain'), { recursive: true });
      await fs.copyFile(dbPath, path.join(subTmp, 'conversation_summaries.db'));

      if (patterns.length > 0) {
        const pyQuery = `
import sqlite3, sys
db_path = sys.argv[1]
pats = sys.argv[2:]
conn = sqlite3.connect(db_path)
cur = conn.cursor()
cond = " OR ".join(["workspace_uris LIKE ? OR project_id LIKE ?" for _ in pats])
args = []
for p in pats:
    args.extend([f"%{p}%", f"%{p}%"])
rows = cur.execute(f"SELECT conversation_id FROM conversation_summaries WHERE {cond}", args).fetchall()
for (cid,) in rows:
    print(cid)
`;
        const res = await execCmd('python3', ['-c', pyQuery, dbPath, ...patterns]);
        if (res.exitCode === 0) {
          const cids = res.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
          for (const cid of cids) {
            await fs.copyFile(
              path.join(subDir, 'conversations', `${cid}.pb`),
              path.join(subTmp, 'conversations', `${cid}.pb`)
            ).catch(() => {});
            await fs.cp(
              path.join(subDir, 'brain', cid),
              path.join(subTmp, 'brain', cid),
              { recursive: true, force: true }
            ).catch(() => {});
            totalPreserved++;
          }
        }
      }
    }

    if (totalPreserved > 0) {
      onLine?.('system', `[gemini] Preserving ${totalPreserved} local conversation(s) for [${workspaces.join(', ')}]...`);
    }
    return tmpDir;
  } catch {
    return undefined;
  }
}

async function restoreLocalWorkspaces(
  geminiDir: string,
  tmpDir: string,
  workspaces: string[],
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void
): Promise<void> {
  try {
    await fs.copyFile(path.join(tmpDir, 'lessons-learned.md'), path.join(geminiDir, 'lessons-learned.md')).catch(() => {});
    const patterns = workspaces.map((w) => w.replace(/[^a-zA-Z0-9._-]/g, ''));

    for (const sub of ['antigravity', 'antigravity-cli']) {
      const subDir = path.join(geminiDir, sub);
      const subTmp = path.join(tmpDir, sub);
      const tmpDb = path.join(subTmp, 'conversation_summaries.db');
      try {
        await fs.access(tmpDb);
      } catch {
        continue;
      }

      await fs.mkdir(path.join(subDir, 'conversations'), { recursive: true });
      await fs.mkdir(path.join(subDir, 'brain'), { recursive: true });
      await fs.cp(path.join(subTmp, 'conversations'), path.join(subDir, 'conversations'), { recursive: true, force: true }).catch(() => {});
      await fs.cp(path.join(subTmp, 'brain'), path.join(subDir, 'brain'), { recursive: true, force: true }).catch(() => {});

      const destDb = path.join(subDir, 'conversation_summaries.db');
      try {
        await fs.access(destDb);
        const pyMerge = `
import sqlite3, sys
dest_db, src_db = sys.argv[1], sys.argv[2]
pats = sys.argv[3:]
conn = sqlite3.connect(dest_db)
conn.execute("ATTACH DATABASE ? AS src", (src_db,))
# 1. Merge any local-only conversations that are missing from the restored snapshot
conn.execute("INSERT OR IGNORE INTO main.conversation_summaries SELECT * FROM src.conversation_summaries")
# 2. If local conversation has a newer last_modified_time, keep the newer local version
conn.execute("""
  INSERT OR REPLACE INTO main.conversation_summaries
  SELECT s.* FROM src.conversation_summaries s
  JOIN main.conversation_summaries m ON s.conversation_id = m.conversation_id
  WHERE s.last_modified_time > m.last_modified_time
""")
# 3. Always preserve explicitly protected local workspaces (e.g. remote-agy)
if pats:
  cond = " OR ".join(["workspace_uris LIKE ? OR project_id LIKE ?" for _ in pats])
  args = []
  for p in pats:
      args.extend([f"%{p}%", f"%{p}%"])
  conn.execute(f"INSERT OR REPLACE INTO main.conversation_summaries SELECT * FROM src.conversation_summaries WHERE {cond}", args)
conn.commit()
`;
        await execCmd('python3', ['-c', pyMerge, destDb, tmpDb, ...patterns]);
      } catch {
        await fs.copyFile(tmpDb, destDb).catch(() => {});
      }
    }
    onLine?.(
      'system',
      patterns.length > 0
        ? `[gemini] Merged memory & chats (and preserved [${workspaces.join(', ')}]).`
        : '[gemini] Merged local & server memory and chats.'
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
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
