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
  if (!params.dryRun) {
    // Flush SQLite WAL frames into main .db files before restic backup (which excludes *.db-wal/*.db-shm).
    await checkpointGeminiSqliteDbs(geminiDir);
    // Keep IDE and CLI conversation stores aligned before pushing so both Desktop and Web/CLI see all chats.
    await bridgeIdeAndCli(params.onLine);
    await checkpointGeminiSqliteDbs(geminiDir);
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
  await checkpointGeminiSqliteDbs(geminiDir);

  const preserveList = params.preserveWorkspaces?.filter(Boolean) ?? [];
  // Persistent staging dir lets Restic skip unchanged files across pulls instead of re-downloading hundreds of MB.
  const stageDir = path.join(os.homedir(), '.ragy', 'gemini-stage');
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
  await cleanStaleWalFiles(stageDir);
  await mergeStagedGeminiIntoLocal(geminiDir, stageDir, preserveList, params.onLine);

  await bridgeIdeAndCli(params.onLine);
  await checkpointGeminiSqliteDbs(geminiDir);
}

async function checkpointGeminiSqliteDbs(geminiDir: string): Promise<void> {
  const pyCheckpoint = `
import glob, os, sqlite3, sys
gemini_dir = sys.argv[1]
for sub in ('antigravity', 'antigravity-cli'):
    sub_dir = os.path.join(gemini_dir, sub)
    candidates = [os.path.join(sub_dir, 'conversation_summaries.db')]
    candidates.extend(glob.glob(os.path.join(sub_dir, 'conversations', '*.db')))
    for db_path in candidates:
        if os.path.isfile(db_path) and os.path.isfile(db_path + '-wal'):
            try:
                conn = sqlite3.connect(db_path, timeout=2.0)
                conn.execute('PRAGMA wal_checkpoint(TRUNCATE)')
                conn.close()
            except Exception:
                pass
`.trim();
  await execCmd('python3', ['-c', pyCheckpoint, geminiDir]).catch(() => {});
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

async function getProtectedConversationIds(
  dbPath: string,
  patterns: string[]
): Promise<Set<string>> {
  const result = new Set<string>();
  if (patterns.length === 0) return result;
  try {
    await fs.access(dbPath);
  } catch {
    return result;
  }
  const pyQuery = `
import sqlite3, sys
db_path = sys.argv[1]
pats = sys.argv[2:]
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
  const res = await execCmd('python3', ['-c', pyQuery, dbPath, ...patterns]).catch(() => ({ exitCode: 1, stdout: '' }));
  if (res.exitCode === 0) {
    for (const line of res.stdout.split('\n')) {
      const trimmed = line.trim();
      if (trimmed) result.add(trimmed);
    }
  }
  return result;
}

async function mergeConversationFiles(
  srcConvDir: string,
  destConvDir: string,
  protectedIds: Set<string> = new Set()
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
    const srcFile = path.join(srcConvDir, entry.name);
    const destFile = path.join(destConvDir, entry.name);

    try {
      const destStat = await fs.stat(destFile);
      if (protectedIds.has(cid)) {
        continue;
      }
      const srcStat = await fs.stat(srcFile);
      // Keep whichever version is newer (or significantly larger if timestamps are close).
      const srcIsNewer = srcStat.mtimeMs > destStat.mtimeMs + 2000;
      const sameTimeBigger = Math.abs(srcStat.mtimeMs - destStat.mtimeMs) <= 2000 && srcStat.size > destStat.size;
      if (srcIsNewer || sameTimeBigger) {
        await fs.copyFile(srcFile, destFile);
        copiedOrUpdated++;
      }
    } catch {
      await fs.copyFile(srcFile, destFile);
      copiedOrUpdated++;
    }
  }
  return copiedOrUpdated;
}

async function mergeBrainDirs(srcBrainDir: string, destBrainDir: string): Promise<void> {
  try {
    await fs.access(srcBrainDir);
  } catch {
    return;
  }
  await fs.mkdir(destBrainDir, { recursive: true });
  await fs.cp(srcBrainDir, destBrainDir, { recursive: true, force: false, errorOnExist: false }).catch(() => {});
}

/**
 * Merges `srcDb` into `destDb` in-place while preserving:
 * - all local-only and server-only conversations
 * - non-empty `title` (never overwritten by '')
 * - empty `source` (never overwritten by 'CORTEX_TRAJECTORY_SOURCE_CLI')
 * - protected local workspaces (`preservePatterns`)
 */
async function mergeSummaryDbs(
  destDb: string,
  srcDb: string,
  opts: { preservePatterns?: string[]; clearCliSourceWhenTitled?: boolean } = {}
): Promise<void> {
  try {
    await fs.access(srcDb);
  } catch {
    return;
  }
  try {
    await fs.access(destDb);
  } catch {
    await fs.mkdir(path.dirname(destDb), { recursive: true });
    await fs.copyFile(srcDb, destDb);
    return;
  }

  const patterns = opts.preservePatterns ?? [];
  const clearCliSource = opts.clearCliSourceWhenTitled ? '1' : '0';

  const pyMerge = `
import sqlite3, sys

dest_db, src_db, clear_cli = sys.argv[1], sys.argv[2], sys.argv[3] == '1'
pats = sys.argv[4:]

conn = sqlite3.connect(dest_db, timeout=5.0)
conn.execute("ATTACH DATABASE ? AS src", (src_db,))

main_cols = [r[1] for r in conn.execute("PRAGMA main.table_info(conversation_summaries)").fetchall()]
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

has_title = 'title' in common_cols
has_source = 'source' in common_cols
has_lmt = 'last_modified_time' in common_cols
has_steps = 'step_count' in common_cols
has_raw = 'raw_summary' in common_cols
has_ws = 'workspace_uris' in common_cols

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
    m_lmt = str(m.get('last_modified_time') or '') if has_lmt else ''
    s_lmt = str(s.get('last_modified_time') or '') if has_lmt else ''
    m_steps = int(m.get('step_count') or 0) if has_steps else 0
    s_steps = int(s.get('step_count') or 0) if has_steps else 0

    if cid in protected_ids:
        # Still backfill missing title/raw_summary if local protected row lost its title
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
        # Never clobber a non-empty title with an empty one
        if has_title and not s_title and m_title:
            merged['title'] = m['title']
            if has_raw and m.get('raw_summary'):
                merged['raw_summary'] = m['raw_summary']
        # Never clobber source='' with CORTEX_TRAJECTORY_SOURCE_CLI
        if has_source and (m.get('source') or '') == '' and (s.get('source') or '') == 'CORTEX_TRAJECTORY_SOURCE_CLI':
            merged['source'] = ''
        if has_ws and not (s.get('workspace_uris') or '').strip() and (m.get('workspace_uris') or '').strip():
            merged['workspace_uris'] = m['workspace_uris']
        set_clause = ", ".join([f"{c} = ?" for c in common_cols if c != 'conversation_id'])
        vals = [merged[c] for c in common_cols if c != 'conversation_id'] + [cid]
        conn.execute(f"UPDATE main.conversation_summaries SET {set_clause} WHERE conversation_id = ?", vals)
    else:
        # Even if main is newer, backfill title/source/workspace_uris if main is missing them
        updates = []
        params = []
        if has_title and not m_title and s_title:
            updates.append("title = ?")
            params.append(s['title'])
            if has_raw and s.get('raw_summary'):
                updates.append("raw_summary = ?")
                params.append(s['raw_summary'])
        if has_source and (m.get('source') or '') == 'CORTEX_TRAJECTORY_SOURCE_CLI' and (s.get('source') or '') == '':
            updates.append("source = ''")
        if has_ws and not (m.get('workspace_uris') or '').strip() and (s.get('workspace_uris') or '').strip():
            updates.append("workspace_uris = ?")
            params.append(s['workspace_uris'])
        if updates:
            params.append(cid)
            conn.execute(f"UPDATE main.conversation_summaries SET {', '.join(updates)} WHERE conversation_id = ?", params)

if clear_cli and has_title and has_source:
    conn.execute("UPDATE main.conversation_summaries SET source = '' WHERE title != '' AND source = 'CORTEX_TRAJECTORY_SOURCE_CLI'")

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

# Rebuild agyhub_summaries_proto.pb / jetbox_summaries_proto.pb so language_server does not overwrite DB on restart
if has_raw:
    import os
    sub_name = os.path.basename(os.path.dirname(dest_db))
    proto_name = 'agyhub_summaries_proto.pb' if sub_name == 'antigravity' else ('jetbox_summaries_proto.pb' if sub_name == 'antigravity-cli' else '')
    if proto_name:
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
        buf = bytearray()
        for cid, raw in conn.execute("SELECT conversation_id, raw_summary FROM main.conversation_summaries WHERE raw_summary IS NOT NULL AND length(raw_summary) > 0").fetchall():
            cid_b = cid.encode('utf-8')
            raw_b = bytes(raw)
            entry = b'\\x0a' + _varint(len(cid_b)) + cid_b + b'\\x12' + _varint(len(raw_b)) + raw_b
            buf.extend(b'\\x0a' + _varint(len(entry)) + entry)
        if buf:
            proto_path = os.path.join(os.path.dirname(dest_db), proto_name)
            tmp_proto = proto_path + '.tmp'
            with open(tmp_proto, 'wb') as pf:
                pf.write(buf)
            os.replace(tmp_proto, proto_path)

conn.close()
`.trim();

  await execCmd('python3', ['-c', pyMerge, destDb, srcDb, clearCliSource, ...patterns]);
}

async function mergeStagedGeminiIntoLocal(
  geminiDir: string,
  stageDir: string,
  workspaces: string[],
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void
): Promise<void> {
  const patterns = workspaces.map((w) => w.replace(/[^a-zA-Z0-9._-]/g, ''));

  // Copy non-chat top-level files/dirs from stageDir (skills, mcp, settings, etc.) without clobbering
  // live conversation stores or lessons-learned.md.
  const skipTopEntries = new Set(['antigravity', 'antigravity-cli', 'lessons-learned.md']);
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

  // Copy lessons-learned.md only if local does not exist
  const stagedLessons = path.join(stageDir, 'lessons-learned.md');
  const localLessons = path.join(geminiDir, 'lessons-learned.md');
  try {
    await fs.access(localLessons);
  } catch {
    await fs.copyFile(stagedLessons, localLessons).catch(() => {});
  }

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
    const protectedIds = await getProtectedConversationIds(localDb, patterns);

    await mergeConversationFiles(
      path.join(stageSub, 'conversations'),
      path.join(localSub, 'conversations'),
      protectedIds
    );
    await mergeBrainDirs(path.join(stageSub, 'brain'), path.join(localSub, 'brain'));
    await mergeSummaryDbs(localDb, stageDb, {
      preservePatterns: patterns,
      clearCliSourceWhenTitled: sub === 'antigravity',
    });
  }

  onLine?.(
    'system',
    patterns.length > 0
      ? `[gemini] Merged server & local memory/chats (preserved [${workspaces.join(', ')}]).`
      : '[gemini] Merged server & local memory and chats.'
  );
}

/**
 * Bidirectional IDE <-> CLI bridge:
 * Synchronizes conversations/, brain/, and conversation_summaries.db between
 * ~/.gemini/antigravity/ (Desktop IDE) and ~/.gemini/antigravity-cli/ (CLI / Web UI)
 * without overwriting either side's summaries.
 */
export async function bridgeIdeAndCli(
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void
): Promise<void> {
  const geminiDir = getGeminiDir();
  const ideDir = path.join(geminiDir, 'antigravity');
  const cliDir = path.join(geminiDir, 'antigravity-cli');

  const hasIde = await fs.access(ideDir).then(() => true, () => false);
  const hasCli = await fs.access(cliDir).then(() => true, () => false);
  if (!hasIde && !hasCli) return;

  await fs.mkdir(ideDir, { recursive: true });
  await fs.mkdir(cliDir, { recursive: true });

  const ideCopied = await mergeConversationFiles(path.join(cliDir, 'conversations'), path.join(ideDir, 'conversations'));
  const cliCopied = await mergeConversationFiles(path.join(ideDir, 'conversations'), path.join(cliDir, 'conversations'));

  await mergeBrainDirs(path.join(cliDir, 'brain'), path.join(ideDir, 'brain'));
  await mergeBrainDirs(path.join(ideDir, 'brain'), path.join(cliDir, 'brain'));

  const ideDb = path.join(ideDir, 'conversation_summaries.db');
  const cliDb = path.join(cliDir, 'conversation_summaries.db');

  await mergeSummaryDbs(ideDb, cliDb, { clearCliSourceWhenTitled: true });
  await mergeSummaryDbs(cliDb, ideDb);

  if (ideCopied > 0 || cliCopied > 0) {
    onLine?.('system', `[bridge] Synced conversations bidirectionally (CLI->IDE: ${ideCopied}, IDE->CLI: ${cliCopied}).`);
  } else {
    onLine?.('system', '[bridge] Synced IDE <-> CLI conversation summaries.');
  }

  await pruneUntitledCliConversations(cliDb, cliDir, onLine);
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
