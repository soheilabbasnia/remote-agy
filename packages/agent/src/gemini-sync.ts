import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { generateResticExcludes, R2BucketCredentials } from '@remote-agy/core';
import { resticBackup, resticRestore } from './restic.js';
import { execCmd } from './exec.js';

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
    // Keep IDE and CLI conversation stores aligned before pushing so both Desktop and Web/CLI see all chats.
    await bridgeIdeAndCli(params.onLine, params.pathMappings);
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

  const preserveList = params.preserveWorkspaces?.filter(Boolean) ?? [];
  const pathMappings = params.pathMappings ?? [];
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
  const stoppedLs = await stopAntigravityLanguageServer(params.onLine);
  await mergeStagedGeminiIntoLocal(geminiDir, stageDir, preserveList, pathMappings, params.onLine);

  await bridgeIdeAndCli(params.onLine, pathMappings, preserveList);
  await checkpointGeminiSqliteDbs(geminiDir);
  if (stoppedLs) {
    params.onLine?.(
      'system',
      '[gemini] Synced chats & brain ready on disk. Reload Antigravity IDE window if it was open during sync.'
    );
  }
}

async function stopAntigravityLanguageServer(
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void
): Promise<boolean> {
  if (process.env.VITEST || process.platform === 'win32') return false;
  const pattern = 'language_server.*--app_data_dir antigravity';
  const check = await execCmd('pgrep', ['-f', pattern]).catch(() => ({ exitCode: 1, stdout: '' }));
  if (check.exitCode !== 0 || !check.stdout.trim()) return false;

  onLine?.('system', '[gemini] Stopping Antigravity GUI language_server so synced chats are not overwritten by RAM cache...');
  await execCmd('pkill', ['-TERM', '-f', pattern]).catch(() => {});
  let stopped = false;
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const still = await execCmd('pgrep', ['-f', pattern]).catch(() => ({ exitCode: 1, stdout: '' }));
    if (still.exitCode !== 0 || !still.stdout.trim()) {
      stopped = true;
      break;
    }
  }
  if (!stopped) {
    onLine?.(
      'stderr',
      '[gemini] Warning: Antigravity language_server did not exit within 2s; reload IDE window after sync if chats do not appear immediately.'
    );
  } else {
    onLine?.('system', '[gemini] Antigravity language_server stopped cleanly.');
  }
  return true;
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

async function mergeConversationFiles(
  srcConvDir: string,
  destConvDir: string,
  protectedIds: Set<string> = new Set(),
  newerIds: Set<string> = new Set()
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
      // Copy if summary DB says src is newer, or file mtime is newer (>50ms), or same mtime with larger size.
      const dbSaysNewer = newerIds.has(cid);
      const srcIsNewer = srcStat.mtimeMs > destStat.mtimeMs + 50;
      const sameTimeBigger = Math.abs(srcStat.mtimeMs - destStat.mtimeMs) <= 50 && srcStat.size > destStat.size;
      if (dbSaysNewer || srcIsNewer || sameTimeBigger) {
        await fs.copyFile(srcFile, destFile);
        await fs.utimes(destFile, srcStat.atime, srcStat.mtime).catch(() => {});
        copiedOrUpdated++;
      }
    } catch {
      const srcStat = await fs.stat(srcFile).catch(() => null);
      await fs.copyFile(srcFile, destFile);
      if (srcStat) {
        await fs.utimes(destFile, srcStat.atime, srcStat.mtime).catch(() => {});
      }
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
    try {
      const destStat = await fs.stat(destPath);
      if (isProtected) continue;
      const srcStat = await fs.stat(srcPath);
      const srcIsNewer = srcStat.mtimeMs > destStat.mtimeMs + 50;
      const sameTimeBigger = Math.abs(srcStat.mtimeMs - destStat.mtimeMs) <= 50 && srcStat.size > destStat.size;
      if (forceNewer || srcIsNewer || sameTimeBigger) {
        await fs.copyFile(srcPath, destPath);
        await fs.utimes(destPath, srcStat.atime, srcStat.mtime).catch(() => {});
      }
    } catch {
      const srcStat = await fs.stat(srcPath).catch(() => null);
      await fs.copyFile(srcPath, destPath);
      if (srcStat) {
        await fs.utimes(destPath, srcStat.atime, srcStat.mtime).catch(() => {});
      }
    }
  }
}

async function mergeBrainDirs(
  srcBrainDir: string,
  destBrainDir: string,
  protectedIds: Set<string> = new Set(),
  newerIds: Set<string> = new Set()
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
async function mergeSummaryDbs(
  destDb: string,
  srcDb: string,
  opts: {
    preservePatterns?: string[];
    clearCliSourceWhenTitled?: boolean;
    pathMappings?: WorkspacePathMapping[];
  } = {}
): Promise<void> {
  try {
    await fs.access(srcDb);
  } catch {
    return;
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
import json, os, re, sqlite3, sys

dest_db, src_db, clear_cli, local_home, mappings_json = sys.argv[1], sys.argv[2], sys.argv[3] == '1', sys.argv[4], sys.argv[5]
pats = [p for p in sys.argv[6:] if p]
path_mappings = []
try:
    for item in json.loads(mappings_json):
        f_p = (item.get('from') or '').replace('\\\\', '/').rstrip('/')
        t_p = (item.get('to') or '').replace('\\\\', '/').rstrip('/')
        if f_p and t_p and f_p != t_p:
            path_mappings.append((f_p, t_p))
except Exception:
    pass

_HOME_URI_RE = re.compile(r'file:///(?:home/[^/"\\x27\\x5d]+|Users/[^/"\\x27\\x5d]+|root)(?=[/"\\x27\\x5d]|$)')

def _remap_ws(ws):
    if not ws:
        return ws
    out = ws
    for src_p, dst_p in path_mappings:
        src_uri = 'file://' + (src_p if src_p.startswith('/') else '/' + src_p)
        dst_uri = 'file://' + (dst_p if dst_p.startswith('/') else '/' + dst_p)
        out = re.sub(re.escape(src_uri) + r'(?=[/"\\x27\\x5d]|$)', lambda _m: dst_uri, out)
    if local_home:
        out = _HOME_URI_RE.sub(f'file://{local_home}', out)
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
    sub_name = os.path.basename(os.path.dirname(dest_db))
    proto_name = 'agyhub_summaries_proto.pb' if sub_name == 'antigravity' else ('jetbox_summaries_proto.pb' if sub_name == 'antigravity-cli' else '')
    if proto_name:
        buf = bytearray()
        for cid, raw in conn.execute("SELECT conversation_id, raw_summary FROM main.conversation_summaries WHERE raw_summary IS NOT NULL AND length(raw_summary) > 0").fetchall():
            cid_b = cid.encode('utf-8')
            raw_b = bytes(raw)
            entry = b'\\x0a' + _varint(len(cid_b)) + cid_b + b'\\x12' + _varint(len(raw_b)) + raw_b
            buf.extend(b'\\x0a' + _varint(len(entry)) + entry)
        conv_dir = os.path.join(os.path.dirname(dest_db), 'conversations')
        if os.path.isdir(conv_dir):
            for fname in os.listdir(conv_dir):
                if fname.endswith('.db'):
                    cid = fname[:-3]
                    try:
                        mtime_sec = int(os.stat(os.path.join(conv_dir, fname)).st_mtime)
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

conn.close()
`.trim();

  await execCmd('python3', ['-c', pyMerge, destDb, effectiveSrcDb, clearCliSource, localHome, mappingsJson, ...patterns]);
}

async function mergeStagedGeminiIntoLocal(
  geminiDir: string,
  stageDir: string,
  workspaces: string[],
  pathMappings: WorkspacePathMapping[],
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void
): Promise<void> {
  const patterns = workspaces.map((w) => w.replace(/[^a-zA-Z0-9._-]/g, '')).filter(Boolean);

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
    const ideProtected = await getProtectedConversationIds(path.join(geminiDir, 'antigravity', 'conversation_summaries.db'), patterns);
    const cliProtected = await getProtectedConversationIds(path.join(geminiDir, 'antigravity-cli', 'conversation_summaries.db'), patterns);
    const protectedIds = new Set([...ideProtected, ...cliProtected]);
    const newerIds = await getNewerConversationIds(stageDb, localDb, protectedIds);

    await mergeConversationFiles(
      path.join(stageSub, 'conversations'),
      path.join(localSub, 'conversations'),
      protectedIds,
      newerIds
    );
    await mergeBrainDirs(
      path.join(stageSub, 'brain'),
      path.join(localSub, 'brain'),
      protectedIds,
      newerIds
    );
    await mergeSummaryDbs(localDb, stageDb, {
      preservePatterns: patterns,
      clearCliSourceWhenTitled: sub === 'antigravity',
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
): Promise<void> {
  const geminiDir = getGeminiDir();
  const ideDir = path.join(geminiDir, 'antigravity');
  const cliDir = path.join(geminiDir, 'antigravity-cli');

  const hasIde = await fs.access(ideDir).then(() => true, () => false);
  const hasCli = await fs.access(cliDir).then(() => true, () => false);
  if (!hasIde && !hasCli) return;

  await fs.mkdir(ideDir, { recursive: true });
  await fs.mkdir(cliDir, { recursive: true });

  const ideDb = path.join(ideDir, 'conversation_summaries.db');
  const cliDb = path.join(cliDir, 'conversation_summaries.db');

  const patterns = preserveWorkspaces.map((w) => w.replace(/[^a-zA-Z0-9._-]/g, '')).filter(Boolean);
  const ideProtected = await getProtectedConversationIds(ideDb, patterns);
  const cliProtected = await getProtectedConversationIds(cliDb, patterns);

  const cliNewerForIde = await getNewerConversationIds(cliDb, ideDb, ideProtected);
  const ideNewerForCli = await getNewerConversationIds(ideDb, cliDb, cliProtected);

  const ideCopied = await mergeConversationFiles(
    path.join(cliDir, 'conversations'),
    path.join(ideDir, 'conversations'),
    ideProtected,
    cliNewerForIde
  );
  const cliCopied = await mergeConversationFiles(
    path.join(ideDir, 'conversations'),
    path.join(cliDir, 'conversations'),
    cliProtected,
    ideNewerForCli
  );

  await mergeBrainDirs(path.join(cliDir, 'brain'), path.join(ideDir, 'brain'), ideProtected, cliNewerForIde);
  await mergeBrainDirs(path.join(ideDir, 'brain'), path.join(cliDir, 'brain'), cliProtected, ideNewerForCli);

  await mergeSummaryDbs(ideDb, cliDb, {
    preservePatterns: patterns,
    clearCliSourceWhenTitled: true,
    pathMappings,
  });
  await mergeSummaryDbs(cliDb, ideDb, {
    preservePatterns: patterns,
    pathMappings,
  });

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
