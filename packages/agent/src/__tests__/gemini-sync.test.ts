import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GEMINI_SPECIFIC_EXCLUDES, RagyError } from '@remote-agy/core';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execCmd } from '../exec.js';

const mockResticBackup = vi.fn();
const mockResticRestore = vi.fn();

vi.mock('../restic.js', () => ({
  resticBackup: (...args: unknown[]) => mockResticBackup(...args),
  resticRestore: (...args: unknown[]) => mockResticRestore(...args),
}));

const {
  buildGeminiRsyncArgs,
  ensureRsyncSshWrapper,
  mergeBrainDirs,
  mergeConversationFiles,
  pushGeminiState,
  pullGeminiState,
  stopAntigravityLanguageServer,
  syncAndPurgeGeminiTombstones,
  syncGeminiWithVm,
} = await import('../gemini-sync.js');

const dummyBucket = {
  id: 'b1',
  createdAt: '2026-12-06T00:00:00Z',
  label: 'test-r2',
  accountId: 'acc',
  endpoint: 'https://acc.r2.cloudflarestorage.com',
  bucketName: 'bucket',
  accessKeyId: 'key',
  secretAccessKey: 'secret',
  quotaLimitGB: 10,
  priority: 1,
  isPrimary: true,
  softThresholdPct: 80,
  retentionPolicy: { keepLast: 5, keepDaily: 7, keepWeekly: 4 },
  usedBytes: 0,
};

async function runPy(script: string, ...args: string[]): Promise<string> {
  const res = await execCmd('python3', ['-c', script, ...args]);
  if (res.exitCode !== 0) {
    throw new Error(`python3 failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

describe('gemini-sync WAL & .db preservation', () => {
  let tmpHome: string;
  let homedirSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ragy-gemini-test-'));
    homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    mockResticBackup.mockReset();
    mockResticRestore.mockReset();
  });

  afterEach(async () => {
    homedirSpy.mockRestore();
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it('checkpoints WAL databases before resticBackup in pushGeminiState', async () => {
    const ideDir = path.join(tmpHome, '.gemini', 'antigravity');
    const convDir = path.join(ideDir, 'conversations');
    await fs.mkdir(convDir, { recursive: true });

    const summariesDb = path.join(ideDir, 'conversation_summaries.db');
    const chatDb = path.join(convDir, 'srv-chat-1.db');

    // Create WAL-mode DBs and keep an open WAL write via wal_autocheckpoint=0
    await runPy(
      `
import sqlite3, sys
s_db, c_db = sys.argv[1], sys.argv[2]
for p, sql in [
    (s_db, "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, last_modified_time TEXT)"),
    (c_db, "CREATE TABLE messages (id INT PRIMARY KEY, body TEXT)")
]:
    conn = sqlite3.connect(p)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA wal_autocheckpoint=0")
    conn.execute(sql)
    conn.commit()
    conn.close()

# Write new rows into WAL without checkpointing
c1 = sqlite3.connect(s_db)
c1.execute("PRAGMA wal_autocheckpoint=0")
c1.execute("INSERT INTO conversation_summaries VALUES ('srv-chat-1', 'Server Chat', 'p1', '[]', 5, '2026-12-06 10:00:00')")
c1.commit()
c1.close()

c2 = sqlite3.connect(c_db)
c2.execute("PRAGMA wal_autocheckpoint=0")
c2.execute("INSERT INTO messages VALUES (1, 'hello from server')")
c2.commit()
c2.close()
`,
      summariesDb,
      chatDb
    );

    mockResticBackup.mockImplementation(async () => {
      // Simulate resticBackup ignoring *.db-wal: verify main .db already has the rows
      const out = await runPy(
        `
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
print(conn.execute("SELECT title FROM conversation_summaries WHERE conversation_id='srv-chat-1'").fetchone()[0])
conn2 = sqlite3.connect(sys.argv[2])
print(conn2.execute("SELECT body FROM messages WHERE id=1").fetchone()[0])
`,
        summariesDb,
        chatDb
      );
      expect(out.split('\n')).toEqual(['Server Chat', 'hello from server']);
    });

    await pushGeminiState({
      bucket: dummyBucket,
      resticPassword: 'pw',
    });

    expect(mockResticBackup).toHaveBeenCalledTimes(1);
  });

  it('preserves protected workspace .db chats (even in WAL) and merges server chats on pullGeminiState', async () => {
    const ideDir = path.join(tmpHome, '.gemini', 'antigravity');
    const convDir = path.join(ideDir, 'conversations');
    await fs.mkdir(convDir, { recursive: true });

    const summariesDb = path.join(ideDir, 'conversation_summaries.db');
    const localChatDb = path.join(convDir, 'local-ragy-1.db');

    // Setup local DBs in WAL mode with protected workspace 'remote-agy'
    await runPy(
      `
import sqlite3, sys
s_db, c_db = sys.argv[1], sys.argv[2]
c1 = sqlite3.connect(s_db)
c1.execute("PRAGMA journal_mode=WAL")
c1.execute("PRAGMA wal_autocheckpoint=0")
c1.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, last_modified_time TEXT)")
c1.execute("INSERT INTO conversation_summaries VALUES ('local-ragy-1', 'Local Remote-Agy Chat', 'pid-1', '[\\"file:///home/soheil/Projects/remote-agy/\\"]', 120, '2026-12-06 09:00:00')")
c1.commit()
c1.close()

c2 = sqlite3.connect(c_db)
c2.execute("PRAGMA journal_mode=WAL")
c2.execute("PRAGMA wal_autocheckpoint=0")
c2.execute("CREATE TABLE messages (id INT PRIMARY KEY, body TEXT)")
c2.execute("INSERT INTO messages VALUES (1, 'latest local message in WAL')")
c2.commit()
c2.close()
`,
      summariesDb,
      localChatDb
    );

    // Mock resticRestore overwriting ideDir with server snapshot (older local-ragy-1 + new srv-chat-2)
    mockResticRestore.mockImplementation(async ({ targetDir }: { targetDir: string }) => {
      const targetIde = path.join(targetDir, 'antigravity');
      const targetConv = path.join(targetIde, 'conversations');
      await fs.mkdir(targetConv, { recursive: true });
      const srvSummaries = path.join(targetIde, 'conversation_summaries.db');
      const srvOlderLocal = path.join(targetConv, 'local-ragy-1.db');
      const srvNewChat = path.join(targetConv, 'srv-chat-2.db');

      await runPy(
        `
import sqlite3, sys, os
s_db, old_c_db, new_c_db = sys.argv[1], sys.argv[2], sys.argv[3]
for p in (s_db, old_c_db, new_c_db):
    if os.path.exists(p):
        os.remove(p)

c1 = sqlite3.connect(s_db)
c1.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, last_modified_time TEXT)")
c1.execute("INSERT INTO conversation_summaries VALUES ('local-ragy-1', '', 'pid-1', '[\\"file:///home/soheil/Projects/remote-agy/\\"]', 50, '2026-12-06 07:00:00')")
c1.execute("INSERT INTO conversation_summaries VALUES ('srv-chat-2', 'New Server Chat', 'pid-2', '[\\"file:///home/ubuntu/Projects/app/\\"]', 10, '2026-12-06 08:30:00')")
c1.commit()
c1.close()

c2 = sqlite3.connect(old_c_db)
c2.execute("CREATE TABLE messages (id INT PRIMARY KEY, body TEXT)")
c2.execute("INSERT INTO messages VALUES (1, 'stale server version of local chat')")
c2.commit()
c2.close()

c3 = sqlite3.connect(new_c_db)
c3.execute("CREATE TABLE messages (id INT PRIMARY KEY, body TEXT)")
c3.execute("INSERT INTO messages VALUES (1, 'new server chat body')")
c3.commit()
c3.close()
`,
        srvSummaries,
        srvOlderLocal,
        srvNewChat
      );
    });

    await pullGeminiState({
      bucket: dummyBucket,
      resticPassword: 'pw',
      preserveWorkspaces: ['remote-agy'],
    });

    // Verify both server chat and preserved local remote-agy chat + WAL body are intact
    const result = await runPy(
      `
import sqlite3, sys
s_db, local_c_db, srv_c_db = sys.argv[1], sys.argv[2], sys.argv[3]
c1 = sqlite3.connect(s_db)
rows = dict((r[0], (r[1], r[2])) for r in c1.execute("SELECT conversation_id, title, step_count FROM conversation_summaries").fetchall())
print("SUMMARY_LOCAL:", rows.get('local-ragy-1'))
print("SUMMARY_SRV:", rows.get('srv-chat-2'))
c2 = sqlite3.connect(local_c_db)
print("LOCAL_BODY:", c2.execute("SELECT body FROM messages WHERE id=1").fetchone()[0])
c3 = sqlite3.connect(srv_c_db)
print("SRV_BODY:", c3.execute("SELECT body FROM messages WHERE id=1").fetchone()[0])
`,
      summariesDb,
      localChatDb,
      path.join(convDir, 'srv-chat-2.db')
    );

    expect(result).toContain("SUMMARY_LOCAL: ('Local Remote-Agy Chat', 120)");
    expect(result).toContain("SUMMARY_SRV: ('New Server Chat', 10)");
    expect(result).toContain('LOCAL_BODY: latest local message in WAL');
    expect(result).toContain('SRV_BODY: new server chat body');
  });

  it('merges VM antigravity-cli chats into local antigravity IDE and preserves titles against CORTEX_TRAJECTORY_SOURCE_CLI', async () => {
    const ideDir = path.join(tmpHome, '.gemini', 'antigravity');
    const cliDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
    await fs.mkdir(path.join(ideDir, 'conversations'), { recursive: true });
    await fs.mkdir(path.join(cliDir, 'conversations'), { recursive: true });

    const ideSummaries = path.join(ideDir, 'conversation_summaries.db');
    const localIdeChat = path.join(ideDir, 'conversations', 'client-chat-1.db');

    await runPy(
      `
import sqlite3, sys
s_db, c_db = sys.argv[1], sys.argv[2]
c1 = sqlite3.connect(s_db)
c1.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, source TEXT, last_modified_time TEXT)")
c1.execute("INSERT INTO conversation_summaries VALUES ('client-chat-1', 'Client Chrono Chat', 'p-chrono', '[\\"file:///home/soheil/Projects/chrono\\"]', 40, '', '2026-12-06 08:00:00')")
c1.commit()
c1.close()

c2 = sqlite3.connect(c_db)
c2.execute("CREATE TABLE messages (id INT PRIMARY KEY, body TEXT)")
c2.execute("INSERT INTO messages VALUES (1, 'client message')")
c2.commit()
c2.close()
`,
      ideSummaries,
      localIdeChat
    );

    mockResticRestore.mockImplementation(async ({ targetDir }: { targetDir: string }) => {
      const stageIde = path.join(targetDir, 'antigravity');
      const stageCli = path.join(targetDir, 'antigravity-cli');
      await fs.mkdir(path.join(stageIde, 'conversations'), { recursive: true });
      await fs.mkdir(path.join(stageCli, 'conversations'), { recursive: true });

      await runPy(
        `
import sqlite3, sys
ide_s, cli_s, cli_c, ide_c = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]

# Server IDE has stale untitled CLI-tagged entry for client-chat-1 with newer timestamp
c1 = sqlite3.connect(ide_s)
c1.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, source TEXT, last_modified_time TEXT)")
c1.execute("INSERT INTO conversation_summaries VALUES ('client-chat-1', '', 'p-chrono', '[\\"file:///home/soheil/Projects/chrono\\"]', 40, 'CORTEX_TRAJECTORY_SOURCE_CLI', '2026-12-06 09:00:00')")
c1.commit()
c1.close()

# Server CLI has a brand new VM chat created in Web UI
c2 = sqlite3.connect(cli_s)
c2.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, source TEXT, last_modified_time TEXT)")
c2.execute("INSERT INTO conversation_summaries VALUES ('vm-cli-chat-1', 'Sevenstyle Website Feature Comparison', 'p-seven', '[\\"file:///home/soheil/Projects/new-sevenstyle/\\"]', 540, '', '2026-12-06 10:00:00')")
c2.commit()
c2.close()

c3 = sqlite3.connect(cli_c)
c3.execute("CREATE TABLE messages (id INT PRIMARY KEY, body TEXT)")
c3.execute("INSERT INTO messages VALUES (1, 'vm web ui chat')")
c3.commit()
c3.close()

c4 = sqlite3.connect(ide_c)
c4.execute("CREATE TABLE messages (id INT PRIMARY KEY, body TEXT)")
c4.execute("INSERT INTO messages VALUES (1, 'client message')")
c4.commit()
c4.close()
`,
        path.join(stageIde, 'conversation_summaries.db'),
        path.join(stageCli, 'conversation_summaries.db'),
        path.join(stageCli, 'conversations', 'vm-cli-chat-1.db'),
        path.join(stageIde, 'conversations', 'client-chat-1.db')
      );
    });

    await pullGeminiState({
      bucket: dummyBucket,
      resticPassword: 'pw',
      preserveWorkspaces: ['remote-agy'],
    });

    const out = await runPy(
      `
import sqlite3, sys, os
ide_s, cli_s, ide_vm_db = sys.argv[1], sys.argv[2], sys.argv[3]
c1 = sqlite3.connect(ide_s)
ide_rows = dict((r[0], (r[1], r[2])) for r in c1.execute("SELECT conversation_id, title, source FROM conversation_summaries").fetchall())
c2 = sqlite3.connect(cli_s)
cli_rows = dict((r[0], (r[1], r[2])) for r in c2.execute("SELECT conversation_id, title, source FROM conversation_summaries").fetchall())
print("IDE_CLIENT:", ide_rows.get('client-chat-1'))
print("IDE_VM:", ide_rows.get('vm-cli-chat-1'))
print("CLI_VM:", cli_rows.get('vm-cli-chat-1'))
print("IDE_VM_FILE_EXISTS:", os.path.isfile(ide_vm_db))
`,
      ideSummaries,
      path.join(cliDir, 'conversation_summaries.db'),
      path.join(ideDir, 'conversations', 'vm-cli-chat-1.db')
    );

    expect(out).toContain("IDE_CLIENT: ('Client Chrono Chat', '')");
    expect(out).toContain("IDE_VM: ('Sevenstyle Website Feature Comparison', '')");
    expect(out).toContain("CLI_VM: ('Sevenstyle Website Feature Comparison', '')");
    expect(out).toContain('IDE_VM_FILE_EXISTS: True');
  });

  it('rebuilds agyhub_summaries_proto.pb with field 2 file_mtimes and recovers raw_summary from CLI store', async () => {
    const geminiDir = path.join(tmpHome, '.gemini');
    const ideDir = path.join(geminiDir, 'antigravity');
    const cliDir = path.join(geminiDir, 'antigravity-cli');
    await fs.mkdir(path.join(ideDir, 'conversations'), { recursive: true });
    await fs.mkdir(path.join(cliDir, 'conversations'), { recursive: true });

    const { bridgeIdeAndCli } = await import('../gemini-sync.js');
    const ideSummaries = path.join(ideDir, 'conversation_summaries.db');
    const cliSummaries = path.join(cliDir, 'conversation_summaries.db');
    const ideChatDb = path.join(ideDir, 'conversations', 'chat-reconciled.db');

    await runPy(
      `
import sqlite3, sys
ide_s, cli_s, chat_db = sys.argv[1], sys.argv[2], sys.argv[3]

c1 = sqlite3.connect(ide_s)
c1.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, source TEXT, last_modified_time TEXT, raw_summary BLOB)")
c1.execute("INSERT INTO conversation_summaries VALUES ('chat-reconciled', '', 'p1', '[]', 50, 'CORTEX_TRAJECTORY_SOURCE_CLI', '2026-12-06 10:30:00', ?)", (b'bad-cli-raw',))
c1.commit()
c1.close()

c2 = sqlite3.connect(cli_s)
c2.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, source TEXT, last_modified_time TEXT, raw_summary BLOB)")
c2.execute("INSERT INTO conversation_summaries VALUES ('chat-reconciled', '', 'p1', '[]', 50, '', '2026-12-06 10:30:00', ?)", (b'good-ide-raw',))
c2.commit()
c2.close()

c3 = sqlite3.connect(chat_db)
c3.execute("CREATE TABLE messages (id INT PRIMARY KEY)")
c3.commit()
c3.close()
`,
      ideSummaries,
      cliSummaries,
      ideChatDb
    );

    await bridgeIdeAndCli();

    const out = await runPy(
      `
import sqlite3, sys, os
ide_s, proto_p, chat_db = sys.argv[1], sys.argv[2], sys.argv[3]

c = sqlite3.connect(ide_s)
row = c.execute("SELECT title, source, raw_summary FROM conversation_summaries WHERE conversation_id='chat-reconciled'").fetchone()
c.close()
print("ROW:", row[0], row[1], bytes(row[2]))

def read_varint(b, i):
    res = 0; shift = 0
    while True:
        byte = b[i]; i += 1
        res |= (byte & 0x7f) << shift
        if not (byte & 0x80): return res, i
        shift += 7

data = open(proto_p, 'rb').read()
i = 0; f1 = []; f2 = []
while i < len(data):
    tag = data[i]; i += 1
    ln, i = read_varint(data, i)
    entry = data[i:i+ln]; i += ln
    if tag == 0x0a: f1.append(entry)
    elif tag == 0x12: f2.append(entry)

expected_mtime = int(os.stat(chat_db).st_mtime)
print("F1_COUNT:", len(f1), "F2_COUNT:", len(f2), "HAS_MTIME:", f2[0].endswith(b'\\x10' + bytes([expected_mtime & 0x7f]) if expected_mtime < 128 else b''))
print("F2_CONTAINS_CID:", b'chat-reconciled' in f2[0])
`,
      ideSummaries,
      path.join(ideDir, 'agyhub_summaries_proto.pb'),
      ideChatDb
    );

    expect(out).toContain("ROW:   b'good-ide-raw'");
    expect(out).toContain('F1_COUNT: 1 F2_COUNT: 1');
    expect(out).toContain('F2_CONTAINS_CID: True');
  });

  it('dynamically remaps foreign home workspace_uris to local os.homedir() on pullGeminiState', async () => {
    const ideDir = path.join(tmpHome, '.gemini', 'antigravity');
    await fs.mkdir(ideDir, { recursive: true });
    const ideSummaries = path.join(ideDir, 'conversation_summaries.db');

    await runPy(
      `
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, source TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, last_modified_time TEXT, raw_summary BLOB)")
conn.commit()
conn.close()
`,
      ideSummaries
    );

    mockResticRestore.mockImplementation(async (opts: { targetDir: string }) => {
      const stageCli = path.join(opts.targetDir, 'antigravity-cli');
      await fs.mkdir(stageCli, { recursive: true });
      await runPy(
        `
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, source TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, last_modified_time TEXT, raw_summary BLOB)")
conn.execute("INSERT INTO conversation_summaries VALUES ('vm-chat-ws', 'VM Workspace Chat', '', 'p1', '[\\"file:///home/ubuntu/Projects/app\\"]', 4, '2026-12-06 12:00:00', X'0102')")
conn.execute("INSERT INTO conversation_summaries VALUES ('vm-chat-root', 'VM Root Chat', '', 'p1', '[\\"file:///home/ubuntu\\"]', 2, '2026-12-06 11:00:00', X'0102')")
conn.commit()
conn.close()
`,
        path.join(stageCli, 'conversation_summaries.db')
      );
    });

    await pullGeminiState({
      bucket: dummyBucket,
      resticPassword: 'pw',
    });

    const out = await runPy(
      `
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
for r in conn.execute("SELECT conversation_id, workspace_uris FROM conversation_summaries ORDER BY conversation_id").fetchall():
    print(r[0], r[1])
conn.close()
`,
      ideSummaries
    );

    const normalizedHome = tmpHome.replace(/\\/g, '/');
    expect(out).toContain(`vm-chat-root ["file://${normalizedHome}"]`);
    expect(out).toContain(`vm-chat-ws ["file://${normalizedHome}/Projects/app"]`);
  });

  it('transfers multi-project chats (AtreMashhad, SevenStyle, chrono), strips f20 CLI tag & remaps raw_summary + pathMappings, and updates brain/', async () => {
    const ideDir = path.join(tmpHome, '.gemini', 'antigravity');
    const ideConvDir = path.join(ideDir, 'conversations');
    const ideBrainChrono = path.join(ideDir, 'brain', 'chrono-chat-1');
    const ideBrainProtected = path.join(ideDir, 'brain', 'local-ragy-1');
    await fs.mkdir(ideConvDir, { recursive: true });
    await fs.mkdir(ideBrainChrono, { recursive: true });
    await fs.mkdir(ideBrainProtected, { recursive: true });

    const ideSummaries = path.join(ideDir, 'conversation_summaries.db');
    const localChronoDb = path.join(ideConvDir, 'chrono-chat-1.db');
    const localChronoTask = path.join(ideBrainChrono, 'task.md');
    const localProtectedTask = path.join(ideBrainProtected, 'task.md');

    await fs.writeFile(localChronoTask, 'old chrono task');
    await fs.writeFile(localProtectedTask, 'protected local task');
    const oldTime = new Date(Date.now() - 60_000);
    await fs.utimes(localChronoTask, oldTime, oldTime);

    await runPy(
      `
import sqlite3, sys
s_db, c_db = sys.argv[1], sys.argv[2]
c1 = sqlite3.connect(s_db)
c1.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, source TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, last_modified_time TEXT, raw_summary BLOB)")
c1.execute("INSERT INTO conversation_summaries VALUES ('local-ragy-1', 'Local Ragy', '', 'p-ragy', '[\\"file:///home/soheil/Projects/remote-agy\\"]', 10, '2026-12-06 08:00:00+00:00', X'0102')")
c1.execute("INSERT INTO conversation_summaries VALUES ('chrono-chat-1', '', 'CORTEX_TRAJECTORY_SOURCE_CLI', 'p-chrono', '[\\"file:///home/ubuntu/Projects/chrono\\"]', 20, '2026-12-06 09:00:00+00:00', X'')")
c1.commit()
c1.close()

c2 = sqlite3.connect(c_db)
c2.execute("CREATE TABLE messages (id INT PRIMARY KEY, body TEXT)")
c2.execute("INSERT INTO messages VALUES (1, 'older chrono msg')")
c2.commit()
c2.close()
`,
      ideSummaries,
      localChronoDb
    );

    // Simulate local WAL checkpoint touching localChronoDb mtime to future/now
    const nowTime = new Date(Date.now() + 5_000);
    await fs.utimes(localChronoDb, nowTime, nowTime);

    mockResticRestore.mockImplementation(async ({ targetDir }: { targetDir: string }) => {
      const stageCli = path.join(targetDir, 'antigravity-cli');
      const stageConv = path.join(stageCli, 'conversations');
      const stageBrainChrono = path.join(stageCli, 'brain', 'chrono-chat-1');
      const stageBrainAtre = path.join(stageCli, 'brain', 'atre-chat-1');
      const stageBrainProtected = path.join(stageCli, 'brain', 'local-ragy-1');
      await fs.mkdir(stageConv, { recursive: true });
      await fs.mkdir(stageBrainChrono, { recursive: true });
      await fs.mkdir(stageBrainAtre, { recursive: true });
      await fs.mkdir(stageBrainProtected, { recursive: true });

      await fs.writeFile(path.join(stageBrainChrono, 'task.md'), 'updated chrono task from server');
      await fs.writeFile(path.join(stageBrainAtre, 'walkthrough.md'), 'atre walkthrough');
      await fs.writeFile(path.join(stageBrainProtected, 'task.md'), 'stale server task');

      await runPy(
        `
import sqlite3, sys

def varint(n):
    out = bytearray()
    while True:
        b = n & 0x7f
        n >>= 7
        if n: out.append(b | 0x80)
        else: out.append(b); break
    return bytes(out)

def pb_str(fn, s):
    b = s.encode('utf-8')
    return varint((fn << 3) | 2) + varint(len(b)) + b

def pb_msg(fn, body):
    return varint((fn << 3) | 2) + varint(len(body)) + body

def pb_varint(fn, v):
    return varint((fn << 3) | 0) + varint(v)

def make_raw(title, ws_uri, pid, cli_source=True):
    f9 = pb_str(1, ws_uri) + pb_str(2, ws_uri)
    f17 = pb_msg(1, f9) + pb_str(7, ws_uri + '/') + pb_str(18, pid)
    raw = pb_str(1, title) + pb_msg(9, f9) + pb_msg(17, f17)
    if cli_source:
        raw += pb_varint(20, 17)
    return raw

conn = sqlite3.connect(sys.argv[1])
conn.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, source TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, last_modified_time TEXT, raw_summary BLOB)")
conn.execute("INSERT INTO conversation_summaries VALUES ('chrono-chat-1', '', 'CORTEX_TRAJECTORY_SOURCE_CLI', 'p-chrono', '[\\"file:///home/ubuntu/Projects/chrono\\"]', 45, '2026-12-06T10:00:00Z', ?)", (make_raw('Chrono Fix', 'file:///home/ubuntu/Projects/chrono', 'p-chrono', True),))
conn.execute("INSERT INTO conversation_summaries VALUES ('atre-chat-1', '', 'CORTEX_TRAJECTORY_SOURCE_CLI', 'p-atre', '[\\"file:///home/ubuntu/projects/AtreMashhad\\"]', 80, '2026-12-06 11:00:00+00:00', ?)", (make_raw('AtreMashhad SEO', 'file:///home/ubuntu/projects/AtreMashhad', 'p-atre', True),))
conn.execute("INSERT INTO conversation_summaries VALUES ('seven-chat-1', 'SevenStyle Sync', '', 'p-seven', '[\\"file:///home/ubuntu/Projects/new-sevenstyle\\"]', 120, '2026-12-06 12:00:00+00:00', ?)", (make_raw('SevenStyle Sync', 'file:///home/ubuntu/Projects/new-sevenstyle', 'p-seven', False),))
conn.commit()
conn.close()

for path_db, msg in [(sys.argv[2], 'updated chrono msg from server'), (sys.argv[3], 'atre msg'), (sys.argv[4], 'seven msg')]:
    c = sqlite3.connect(path_db)
    c.execute("CREATE TABLE messages (id INT PRIMARY KEY, body TEXT)")
    c.execute("INSERT INTO messages VALUES (1, ?)", (msg,))
    c.commit()
    c.close()
`,
        path.join(stageCli, 'conversation_summaries.db'),
        path.join(stageConv, 'chrono-chat-1.db'),
        path.join(stageConv, 'atre-chat-1.db'),
        path.join(stageConv, 'seven-chat-1.db')
      );

      // Make server chrono db mtime older than localChronoDb to verify newerIds overrides mtime
      await fs.utimes(path.join(stageConv, 'chrono-chat-1.db'), oldTime, oldTime);
    });

    await pullGeminiState({
      bucket: dummyBucket,
      resticPassword: 'pw',
      preserveWorkspaces: ['remote-agy'],
      pathMappings: [{ from: '/home/ubuntu/projects/AtreMashhad', to: '/mnt/dream_drive/Work/AtreMashhad' }],
    });

    const out = await runPy(
      `
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
for r in c.execute("SELECT conversation_id, source, workspace_uris, step_count, raw_summary FROM conversation_summaries ORDER BY conversation_id").fetchall():
    raw = bytes(r[4] or b'')
    has_f20 = b'\\xa0\\x01\\x11' in raw
    has_atre_local = b'file:///mnt/dream_drive/Work/AtreMashhad' in raw
    has_ubuntu = b'home/ubuntu' in raw
    print(f"{r[0]}|src={r[1]!r}|ws={r[2]}|steps={r[3]}|f20={has_f20}|atre_local={has_atre_local}|ubuntu={has_ubuntu}")
c.close()

c_chrono = sqlite3.connect(sys.argv[2])
print("CHRONO_MSG:", c_chrono.execute("SELECT body FROM messages WHERE id=1").fetchone()[0])
c_chrono.close()

proto = open(sys.argv[3], 'rb').read()
print("PROTO_HAS_ATRE_LOCAL:", b'file:///mnt/dream_drive/Work/AtreMashhad' in proto)
print("PROTO_HAS_UBUNTU:", b'home/ubuntu' in proto)
`,
      ideSummaries,
      localChronoDb,
      path.join(ideDir, 'agyhub_summaries_proto.pb')
    );

    const normalizedHome = tmpHome.replace(/\\/g, '/');
    expect(out).toContain(`atre-chat-1|src=''|ws=["file:///mnt/dream_drive/Work/AtreMashhad"]|steps=80|f20=False|atre_local=True|ubuntu=False`);
    expect(out).toContain(`chrono-chat-1|src=''|ws=["file://${normalizedHome}/Projects/chrono"]|steps=45|f20=False|atre_local=False|ubuntu=False`);
    expect(out).toContain(`seven-chat-1|src=''|ws=["file://${normalizedHome}/Projects/new-sevenstyle"]|steps=120|f20=False|atre_local=False|ubuntu=False`);
    expect(out).toContain('CHRONO_MSG: updated chrono msg from server');
    expect(out).toContain('PROTO_HAS_ATRE_LOCAL: True');
    expect(out).toContain('PROTO_HAS_UBUNTU: False');

    expect(await fs.readFile(localChronoTask, 'utf8')).toBe('updated chrono task from server');
    expect(await fs.readFile(path.join(ideDir, 'brain', 'atre-chat-1', 'walkthrough.md'), 'utf8')).toBe('atre walkthrough');
    expect(await fs.readFile(localProtectedTask, 'utf8')).toBe('protected local task');
  });

  it('normalizes workspace_uris, strips CLI source, and builds proto even on a fresh client without local DB', async () => {
    const ideDir = path.join(tmpHome, '.gemini', 'antigravity');

    mockResticRestore.mockImplementation(async ({ targetDir }: { targetDir: string }) => {
      const stageIde = path.join(targetDir, 'antigravity');
      await fs.mkdir(path.join(stageIde, 'conversations'), { recursive: true });
      await runPy(
        `
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, source TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, last_modified_time TEXT, raw_summary BLOB)")
conn.execute("INSERT INTO conversation_summaries VALUES ('fresh-1', '', 'CORTEX_TRAJECTORY_SOURCE_CLI', 'p1', '[\\"file:///home/ubuntu/Projects/chrono\\"]', 5, '2026-12-06 10:00:00+00:00', X'0a0548656c6c6fa00111')")
conn.commit()
conn.close()
`,
        path.join(stageIde, 'conversation_summaries.db')
      );
    });

    await pullGeminiState({
      bucket: dummyBucket,
      resticPassword: 'pw',
    });

    const out = await runPy(
      `
import sqlite3, sys, os
c = sqlite3.connect(sys.argv[1])
row = c.execute("SELECT source, workspace_uris, raw_summary FROM conversation_summaries WHERE conversation_id='fresh-1'").fetchone()
c.close()
print("SRC:", repr(row[0]))
print("WS:", row[1])
print("F20_STRIPPED:", b'\\xa0\\x01\\x11' not in bytes(row[2]))
print("PROTO_EXISTS:", os.path.isfile(sys.argv[2]))
`,
      path.join(ideDir, 'conversation_summaries.db'),
      path.join(ideDir, 'agyhub_summaries_proto.pb')
    );

    const normalizedHome = tmpHome.replace(/\\/g, '/');
    expect(out).toContain("SRC: ''");
    expect(out).toContain(`WS: ["file://${normalizedHome}/Projects/chrono"]`);
    expect(out).toContain('F20_STRIPPED: True');
    expect(out).toContain('PROTO_EXISTS: True');
  });

  it('merges staged lessons-learned.md sections and bullets into existing local lessons-learned.md', async () => {
    const geminiDir = path.join(tmpHome, '.gemini');
    await fs.mkdir(geminiDir, { recursive: true });
    await fs.writeFile(
      path.join(geminiDir, 'lessons-learned.md'),
      '# Lessons\n\n## Section A\n- local bullet 1\n\n## Local Only\n- keep me\n',
      'utf-8'
    );

    mockResticRestore.mockImplementation(async ({ targetDir }: { targetDir: string }) => {
      await fs.mkdir(targetDir, { recursive: true });
      await fs.writeFile(
        path.join(targetDir, 'lessons-learned.md'),
        '# Lessons\n\n## Section A\n- local bullet 1\n- server bullet 2\n\n## Server Only\n- new server lesson\n',
        'utf-8'
      );
    });

    await pullGeminiState({
      bucket: dummyBucket,
      resticPassword: 'pw',
    });

    const merged = await fs.readFile(path.join(geminiDir, 'lessons-learned.md'), 'utf-8');
    expect(merged).toContain('## Section A');
    expect(merged).toContain('- local bullet 1');
    expect(merged).toContain('- server bullet 2');
    expect(merged).toContain('## Local Only');
    expect(merged).toContain('- keep me');
    expect(merged).toContain('## Server Only');
    expect(merged).toContain('- new server lesson');
  });

  it('tracks deleted chats via tombstones so pullGeminiState and restarts do not resurrect them', async () => {
    const cliDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
    const convDir = path.join(cliDir, 'conversations');
    const brainKeep = path.join(cliDir, 'brain', 'chat-keep');
    const brainDel = path.join(cliDir, 'brain', 'chat-delete');
    await fs.mkdir(convDir, { recursive: true });
    await fs.mkdir(brainKeep, { recursive: true });
    await fs.mkdir(brainDel, { recursive: true });

    const cliDb = path.join(cliDir, 'conversation_summaries.db');
    await runPy(
      `
import sqlite3, sys
db_path = sys.argv[1]
conn = sqlite3.connect(db_path)
conn.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, last_modified_time TEXT)")
conn.execute("INSERT INTO conversation_summaries VALUES ('chat-keep', 'Keep Me', 'p1', '[]', 2, '2026-12-07 10:00:00')")
conn.execute("INSERT INTO conversation_summaries VALUES ('chat-delete', 'Delete Me', 'p1', '[]', 2, '2026-12-07 10:00:00')")
conn.commit()
conn.close()
`,
      cliDb
    );
    await fs.writeFile(path.join(convDir, 'chat-keep.db'), 'keep-db');
    await fs.writeFile(path.join(convDir, 'chat-delete.db'), 'del-db');

    // 1. Initial push records both chats in known-ids manifest
    mockResticBackup.mockResolvedValue(undefined);
    await pushGeminiState({ bucket: dummyBucket, resticPassword: 'pw' });

    // 2. User deletes 'chat-delete' from summary DB (leaving orphan .db file as agy sometimes does)
    await runPy(
      `
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("DELETE FROM conversation_summaries WHERE conversation_id = 'chat-delete'")
conn.commit()
conn.close()
`,
      cliDb
    );

    // 3. On restart/syncAndPurgeGeminiTombstones, orphan .db + brain are purged and tombstoned
    await syncAndPurgeGeminiTombstones();
    await expect(fs.access(path.join(convDir, 'chat-delete.db'))).rejects.toThrow();
    await expect(fs.access(brainDel)).rejects.toThrow();

    // 4. Subsequent pullGeminiState from an older R2 snapshot that still has 'chat-delete' must NOT resurrect it
    mockResticRestore.mockImplementation(async ({ targetDir }: { targetDir: string }) => {
      const stCli = path.join(targetDir, 'antigravity-cli');
      await fs.mkdir(path.join(stCli, 'conversations'), { recursive: true });
      await fs.mkdir(path.join(stCli, 'brain', 'chat-delete'), { recursive: true });
      await fs.writeFile(path.join(stCli, 'conversations', 'chat-delete.db'), 'old-server-del-db');
      await runPy(
        `
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, last_modified_time TEXT)")
conn.execute("INSERT INTO conversation_summaries VALUES ('chat-delete', 'Delete Me', 'p1', '[]', 2, '2026-12-07 10:00:00')")
conn.commit()
conn.close()
`,
        path.join(stCli, 'conversation_summaries.db')
      );
    });

    await pullGeminiState({ bucket: dummyBucket, resticPassword: 'pw' });

    await expect(fs.access(path.join(convDir, 'chat-delete.db'))).rejects.toThrow();
    await expect(fs.access(path.join(convDir, 'chat-keep.db'))).resolves.toBeUndefined();
    const remainingIds = await runPy(
      `
import sqlite3, json, sys
conn = sqlite3.connect(sys.argv[1])
print(json.dumps([r[0] for r in conn.execute("SELECT conversation_id FROM conversation_summaries").fetchall()]))
conn.close()
`,
      cliDb
    );
    expect(JSON.parse(remainingIds)).toEqual(['chat-keep']);
  }, 15_000);

  it('stopAntigravityLanguageServer throws ERR_LOCK_CONTENTION if language_server refuses to exit within 3s', async () => {
    // 1. Not running -> returns false
    const notRunning = await stopAntigravityLanguageServer(undefined, {
      forceRunInTest: true,
      sleep: async () => {},
      execCmd: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
    });
    expect(notRunning).toBe(false);

    // 2. Exits cleanly after SIGTERM -> returns true
    let pgrepCount = 0;
    let pkillCalled = false;
    const exitedCleanly = await stopAntigravityLanguageServer(undefined, {
      forceRunInTest: true,
      sleep: async () => {},
      execCmd: async (cmd) => {
        if (cmd === 'pgrep') {
          pgrepCount += 1;
          return pgrepCount === 1
            ? { exitCode: 0, stdout: '12345\n', stderr: '' }
            : { exitCode: 1, stdout: '', stderr: '' };
        }
        if (cmd === 'pkill') {
          pkillCalled = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    expect(pkillCalled).toBe(true);
    expect(exitedCleanly).toBe(true);

    // 3. Stays running past 3s -> throws ERR_LOCK_CONTENTION
    await expect(
      stopAntigravityLanguageServer(undefined, {
        forceRunInTest: true,
        sleep: async () => {},
        execCmd: async (cmd) => {
          if (cmd === 'pgrep') return { exitCode: 0, stdout: '99999\n', stderr: '' };
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      })
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof RagyError &&
        err.code === 'ERR_LOCK_CONTENTION' &&
        err.message.includes('ابتدا Antigravity IDE را ببندید و دوباره تلاش کنید')
      );
    });
  });

  it('mergeConversationFiles and mergeBrainDirs ignore mtime and only overwrite when cid is in newerIds', async () => {
    const srcConv = path.join(tmpHome, 'src-conv');
    const destConv = path.join(tmpHome, 'dest-conv');
    const srcBrain = path.join(tmpHome, 'src-brain');
    const destBrain = path.join(tmpHome, 'dest-brain');
    await fs.mkdir(srcConv, { recursive: true });
    await fs.mkdir(destConv, { recursive: true });
    await fs.mkdir(path.join(srcBrain, 'chat-stale'), { recursive: true });
    await fs.mkdir(path.join(destBrain, 'chat-stale'), { recursive: true });
    await fs.mkdir(path.join(srcBrain, 'chat-newer'), { recursive: true });
    await fs.mkdir(path.join(destBrain, 'chat-newer'), { recursive: true });

    // chat-stale: src has MUCH NEWER mtime and larger size, but is NOT in newerIds -> must NOT overwrite dest
    await fs.writeFile(path.join(destConv, 'chat-stale.db'), 'dest-keep-me');
    await fs.writeFile(path.join(srcConv, 'chat-stale.db'), 'src-newer-mtime-but-older-db-and-larger-size');
    await fs.writeFile(path.join(destBrain, 'chat-stale', 'task.md'), 'dest-brain-keep');
    await fs.writeFile(path.join(srcBrain, 'chat-stale', 'task.md'), 'src-brain-newer-mtime-overwrite-attempt');

    // chat-newer: src has OLDER mtime, but IS in newerIds -> MUST overwrite dest
    await fs.writeFile(path.join(destConv, 'chat-newer.db'), 'dest-older-db');
    await fs.writeFile(path.join(srcConv, 'chat-newer.db'), 'src-newer-db');
    await fs.writeFile(path.join(destBrain, 'chat-newer', 'task.md'), 'dest-brain-old');
    await fs.writeFile(path.join(srcBrain, 'chat-newer', 'task.md'), 'src-brain-new');

    // chat-missing: does not exist in dest -> MUST be copied even without newerIds
    await fs.writeFile(path.join(srcConv, 'chat-missing.db'), 'brand-new-chat');

    const past = new Date(Date.now() - 120_000);
    const future = new Date(Date.now() + 120_000);
    await fs.utimes(path.join(srcConv, 'chat-stale.db'), future, future);
    await fs.utimes(path.join(destConv, 'chat-stale.db'), past, past);
    await fs.utimes(path.join(srcBrain, 'chat-stale', 'task.md'), future, future);
    await fs.utimes(path.join(destBrain, 'chat-stale', 'task.md'), past, past);
    await fs.utimes(path.join(srcConv, 'chat-newer.db'), past, past);
    await fs.utimes(path.join(destConv, 'chat-newer.db'), future, future);
    await fs.utimes(path.join(srcBrain, 'chat-newer', 'task.md'), past, past);
    await fs.utimes(path.join(destBrain, 'chat-newer', 'task.md'), future, future);

    const newerIds = new Set(['chat-newer']);
    const copied = await mergeConversationFiles(srcConv, destConv, new Set(), newerIds, new Set());
    await mergeBrainDirs(srcBrain, destBrain, new Set(), newerIds, new Set());

    expect(copied).toBe(2);
    expect(await fs.readFile(path.join(destConv, 'chat-stale.db'), 'utf8')).toBe('dest-keep-me');
    expect(await fs.readFile(path.join(destConv, 'chat-newer.db'), 'utf8')).toBe('src-newer-db');
    expect(await fs.readFile(path.join(destConv, 'chat-missing.db'), 'utf8')).toBe('brand-new-chat');
    expect(await fs.readFile(path.join(destBrain, 'chat-stale', 'task.md'), 'utf8')).toBe('dest-brain-keep');
    expect(await fs.readFile(path.join(destBrain, 'chat-newer', 'task.md'), 'utf8')).toBe('src-brain-new');
  });

  it('builds rsync arguments with GEMINI_SPECIFIC_EXCLUDES, creates 0700 rsync-ssh.sh, and drives syncGeminiWithVm', async () => {
    const wrapperPath = await ensureRsyncSshWrapper(path.join(tmpHome, '.ragy'));
    const stat = await fs.stat(wrapperPath);
    expect(stat.mode & 0o777).toBe(0o700);
    const script = await fs.readFile(wrapperPath, 'utf8');
    expect(script).toContain('vm exec -i');
    expect(script).toContain('stty raw -echo');

    const args = buildGeminiRsyncArgs({
      source: 'ragy-vm:.gemini/',
      destination: `${tmpHome}/.ragy/gemini-stage/`,
      sshCmdPath: wrapperPath,
    });
    expect(args.slice(0, 6)).toEqual(['-az', '--delete', '--partial', '--timeout=60', '-e', wrapperPath]);
    expect(args.slice(-2)).toEqual(['ragy-vm:.gemini/', `${tmpHome}/.ragy/gemini-stage/`]);
    for (const pat of GEMINI_SPECIFIC_EXCLUDES) {
      const idx = args.indexOf(pat);
      expect(idx).toBeGreaterThan(5);
      expect(args[idx - 1]).toBe('--exclude');
    }

    const pushArgs = buildGeminiRsyncArgs({
      source: `${tmpHome}/.gemini/`,
      destination: 'ragy-vm:.ragy/gemini-stage/',
      sshCmdPath: wrapperPath,
      direction: 'push',
    });
    expect(pushArgs).toContain('antigravity-cli/conversations');
    expect(pushArgs).toContain('antigravity-cli/brain');
    expect(pushArgs).not.toContain('antigravity/conversations');
    expect(pushArgs).not.toContain('antigravity/brain');

    const pullArgs = buildGeminiRsyncArgs({
      source: 'ragy-vm:.gemini/',
      destination: `${tmpHome}/.ragy/gemini-stage/`,
      sshCmdPath: wrapperPath,
      direction: 'pull',
    });
    expect(pullArgs).toContain('antigravity/conversations');
    expect(pullArgs).toContain('antigravity/brain');
    expect(pullArgs).not.toContain('antigravity-cli/conversations');
    expect(pullArgs).not.toContain('antigravity-cli/brain');

    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    await syncGeminiWithVm(
      {
        vmSlug: 'ragy-vm',
        direction: 'sync',
        freestyleApiKey: 'fs_key_abc',
        preserveWorkspaces: ['remote-agy'],
        pathMappings: [{ from: '/home/ubuntu/Projects/app', to: '/home/soheil/Projects/app' }],
      },
      {
        resolveFreestyleBinary: async () => '/usr/local/bin/freestyle',
        buildExpandedPath: async () => '/usr/local/bin:/usr/bin',
        ensureWrapper: async () => wrapperPath,
        execCmd: async (cmd, cmdArgs) => {
          calls.push({ cmd, args: cmdArgs });
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      }
    );

    const rsyncCalls = calls.filter((c) => c.cmd === 'rsync');
    expect(rsyncCalls).toHaveLength(2);
    expect(rsyncCalls[0]?.args.slice(-2)).toEqual(['ragy-vm:.gemini/', path.join(tmpHome, '.ragy', 'gemini-stage') + '/']);
    expect(rsyncCalls[0]?.args).toContain('antigravity/conversations');
    expect(rsyncCalls[0]?.args).toContain('antigravity/brain');
    expect(rsyncCalls[1]?.args.slice(-2)).toEqual([path.join(tmpHome, '.gemini') + '/', 'ragy-vm:.ragy/gemini-stage/']);
    expect(rsyncCalls[1]?.args).toContain('antigravity-cli/conversations');
    expect(rsyncCalls[1]?.args).toContain('antigravity-cli/brain');
    expect(calls.some((c) => c.cmd === '/usr/local/bin/freestyle' && c.args.join(' ').includes('gemini-bridge'))).toBe(
      true
    );
    expect(calls.some((c) => c.cmd === '/usr/local/bin/freestyle' && c.args.join(' ').includes('gemini-merge-stage'))).toBe(
      true
    );
  });

  it('extracts missing title from raw_summary field 1 during mergeSummaryDbs', async () => {
    const { bridgeIdeAndCli } = await import('../gemini-sync.js');
    const ideDir = path.join(tmpHome, '.gemini', 'antigravity');
    const cliDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
    await fs.mkdir(path.join(ideDir, 'conversations'), { recursive: true });
    await fs.mkdir(path.join(cliDir, 'conversations'), { recursive: true });

    const ideDb = path.join(ideDir, 'conversation_summaries.db');
    const cliDb = path.join(cliDir, 'conversation_summaries.db');

    await execCmd('python3', [
      '-c',
      `
import sqlite3
c1 = sqlite3.connect(${JSON.stringify(ideDb)})
c1.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, source TEXT, last_modified_time TEXT, raw_summary BLOB)")
c1.commit()
c1.close()

def encode_raw(title_str):
    tb = title_str.encode('utf-8')
    # field 1 (tag 0x0a) + length + title + field 20 (tag 0xa0 0x01) + varint 17
    return bytes([0x0a, len(tb)]) + tb + bytes([0xa0, 0x01, 17])

c2 = sqlite3.connect(${JSON.stringify(cliDb)})
c2.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, source TEXT, last_modified_time TEXT, raw_summary BLOB)")
c2.execute("INSERT INTO conversation_summaries VALUES ('cli-null-title', NULL, 'proj', 'file:///home/user/proj', 3, 'CORTEX_TRAJECTORY_SOURCE_CLI', '2026-06-01T10:00:00Z', ?)", (encode_raw('CLI Chat Title One'),))
c2.execute("INSERT INTO conversation_summaries VALUES ('cli-blank-title', '   ', 'proj', 'file:///home/user/proj', 2, 'CORTEX_TRAJECTORY_SOURCE_CLI', '2026-06-01T09:00:00Z', ?)", (encode_raw('  CLI Chat Title Two  '),))
c2.commit()
c2.close()
`,
    ]);

    await bridgeIdeAndCli();

    const checkRes = await execCmd('python3', [
      '-c',
      `
import json, sqlite3
c = sqlite3.connect(${JSON.stringify(ideDb)})
rows = dict(c.execute("SELECT conversation_id, title FROM conversation_summaries").fetchall())
print(json.dumps(rows))
`,
    ]);
    const rows = JSON.parse(checkRes.stdout.trim()) as Record<string, string>;
    expect(rows['cli-null-title']).toBe('CLI Chat Title One');
    expect(rows['cli-blank-title']).toBe('CLI Chat Title Two');
  });

  it('patches per-conversation trajectory_meta.source and trajectory_metadata_blob and clears CLI source in both IDE and CLI stores', async () => {
    const { applyStagedGeminiState } = await import('../gemini-sync.js');
    const stageDir = path.join(tmpHome, '.ragy', 'gemini-stage');
    const stageCliDir = path.join(stageDir, 'antigravity-cli');
    await fs.mkdir(path.join(stageCliDir, 'conversations'), { recursive: true });

    const convId = 'conv-server-cli-1';
    const stageCliDb = path.join(stageCliDir, 'conversation_summaries.db');
    const stageConvDb = path.join(stageCliDir, 'conversations', `${convId}.db`);

    await execCmd('python3', [
      '-c',
      `
import sqlite3, sys

sum_db, conv_db, cid = sys.argv[1], sys.argv[2], sys.argv[3]

def _varint(n):
    out = bytearray()
    while True:
        b = n & 0x7f; n >>= 7
        if n: out.append(b | 0x80)
        else: out.append(b); break
    return bytes(out)

def _str_f(fn, s):
    b = s.encode('utf-8')
    return _varint((fn << 3) | 2) + _varint(len(b)) + b

def _msg_f(fn, b):
    return _varint((fn << 3) | 2) + _varint(len(b)) + b

ws_uri = 'file:///home/ubuntu/Projects/demo-app'
ws_msg = _str_f(1, ws_uri) + _str_f(2, ws_uri)
tmb = _msg_f(1, ws_msg) + _str_f(7, ws_uri)
raw_summary = _str_f(1, 'Ubuntu Server Chat') + _msg_f(9, ws_msg) + _msg_f(17, tmb) + _varint((20 << 3) | 0) + _varint(17)

c1 = sqlite3.connect(sum_db)
c1.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, source TEXT, last_modified_time TEXT, raw_summary BLOB)")
c1.execute("INSERT INTO conversation_summaries VALUES (?, 'Ubuntu Server Chat', 'p1', ?, 12, 'CORTEX_TRAJECTORY_SOURCE_CLI', '2026-12-14T10:00:00Z', ?)", (cid, f'["{ws_uri}"]', raw_summary))
c1.commit()
c1.close()

c2 = sqlite3.connect(conv_db)
c2.execute("CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INT, source INT, PRIMARY KEY (trajectory_id))")
c2.execute("INSERT INTO trajectory_meta VALUES ('traj-1', ?, 4, 17)", (cid,))
c2.execute("CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)")
c2.execute("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)", (tmb,))
c2.commit()
c2.close()
`,
      stageCliDb,
      stageConvDb,
      convId,
    ]);

    const localProjectDir = `${tmpHome}/Projects/demo-app`;
    const logs: string[] = [];
    await applyStagedGeminiState({
      stageDir,
      pathMappings: [{ from: '/home/ubuntu/Projects/demo-app', to: localProjectDir }],
      onLine: (_stream, line) => logs.push(line),
    });

    const verifyRes = await execCmd('python3', [
      '-c',
      `
import json, os, sqlite3, sys
gemini_dir, cid, local_proj = sys.argv[1], sys.argv[2], sys.argv[3]
out = {}
for sub, pfile in [('antigravity', 'agyhub_summaries_proto.pb'), ('antigravity-cli', 'jetbox_summaries_proto.pb')]:
    sdb = os.path.join(gemini_dir, sub, 'conversation_summaries.db')
    cdb = os.path.join(gemini_dir, sub, 'conversations', f'{cid}.db')
    pbp = os.path.join(gemini_dir, sub, pfile)
    c1 = sqlite3.connect(sdb)
    row = c1.execute("SELECT source, workspace_uris, raw_summary FROM conversation_summaries WHERE conversation_id=?", (cid,)).fetchone()
    c1.close()
    c2 = sqlite3.connect(cdb)
    tm_src = c2.execute("SELECT source FROM trajectory_meta").fetchone()[0]
    tmb = bytes(c2.execute("SELECT data FROM trajectory_metadata_blob WHERE id='main'").fetchone()[0])
    c2.close()
    pb = open(pbp, 'rb').read()
    local_b = local_proj.encode('utf-8')
    out[sub] = {
        'dbSource': row[0],
        'dbWs': row[1],
        'rawHasUbuntu': b'ubuntu' in bytes(row[2]),
        'rawHasLocal': local_b in bytes(row[2]),
        'tmSource': tm_src,
        'tmbHasUbuntu': b'ubuntu' in tmb,
        'tmbHasLocal': local_b in tmb,
        'pbHasUbuntu': b'ubuntu' in pb,
        'pbHasLocal': local_b in pb,
    }
print(json.dumps(out))
`,
      path.join(tmpHome, '.gemini'),
      convId,
      localProjectDir,
    ]);

    const parsed = JSON.parse(verifyRes.stdout.trim()) as Record<string, Record<string, unknown>>;
    for (const sub of ['antigravity', 'antigravity-cli']) {
      const entry = parsed[sub];
      expect(entry).toBeDefined();
      expect(entry?.dbSource).toBe('');
      expect(entry?.dbWs).toBe(`["file://${localProjectDir}"]`);
      expect(entry?.rawHasUbuntu).toBe(false);
      expect(entry?.rawHasLocal).toBe(true);
      expect(entry?.tmSource).toBe(1);
      expect(entry?.tmbHasUbuntu).toBe(false);
      expect(entry?.tmbHasLocal).toBe(true);
      expect(entry?.pbHasUbuntu).toBe(false);
      expect(entry?.pbHasLocal).toBe(true);
    }
    expect(logs.some((l) => l.includes('[gemini] Merge diagnostics:') && l.includes('cliSrc=0, ubuntuWs=0'))).toBe(true);
  });

  it('remaps case-insensitive /home/ubuntu/projects vs Projects with trailing slash and preserves valid fn=17.1 protobuf lengths & ceil mtime in .pb', async () => {
    const { applyStagedGeminiState } = await import('../gemini-sync.js');
    const stageDir = path.join(tmpHome, '.ragy', 'gemini-stage');
    const stageIdeDir = path.join(stageDir, 'antigravity');
    const stageConvDir = path.join(stageIdeDir, 'conversations');
    await fs.mkdir(stageConvDir, { recursive: true });

    const convId = 'case-map-chat-1';
    const stageDb = path.join(stageIdeDir, 'conversation_summaries.db');
    const stageConvDb = path.join(stageConvDir, `${convId}.db`);
    const localProjectDir = '/mnt/dream_drive/Work/AtreMashhad';

    await execCmd('python3', [
      '-c',
      `
import sqlite3, sys
sdb, cdb, cid = sys.argv[1], sys.argv[2], sys.argv[3]
def varint(n):
    out = bytearray()
    while True:
        b = n & 0x7F; n >>= 7
        if n: out.append(b | 0x80)
        else: out.append(b); break
    return bytes(out)
def ld(fn, data):
    return varint((fn << 3) | 2) + varint(len(data)) + data

vm_uri = b'file:///home/ubuntu/projects/AtreMashhad'
vm_uri_slash = b'file:///home/ubuntu/projects/AtreMashhad/'
# Build realistic fn=17 -> fn=1 submessage (starts with 0x0a, not file://) + fn=17 -> fn=7
f17_1 = ld(1, vm_uri) + ld(2, vm_uri) + ld(3, b'')
f17 = ld(1, f17_1) + ld(7, vm_uri_slash)
raw = ld(1, b'Case Mapping Chat') + ld(17, f17)

c1 = sqlite3.connect(sdb)
c1.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, source TEXT, last_modified_time TEXT, raw_summary BLOB)")
c1.execute("INSERT INTO conversation_summaries VALUES (?, ?, 'proj', ?, 5, '', '2026-06-01T10:00:00Z', ?)", (cid, 'Case Mapping Chat', '["file:///home/ubuntu/projects/AtreMashhad/"]', raw))
c1.commit()
c1.close()

c2 = sqlite3.connect(cdb)
c2.execute("CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INT, source INT, PRIMARY KEY (trajectory_id))")
c2.execute("INSERT INTO trajectory_meta VALUES ('t-1', ?, 4, 1)", (cid,))
c2.commit()
c2.close()
`,
      stageDb,
      stageConvDb,
      convId,
    ]);

    await applyStagedGeminiState({
      stageDir,
      pathMappings: [{ from: '/home/ubuntu/Projects/AtreMashhad/', to: `${localProjectDir}/` }],
    });

    const checkRes = await execCmd('python3', [
      '-c',
      `
import json, math, os, sqlite3, sys
gemini_dir, cid, local_proj = sys.argv[1], sys.argv[2], sys.argv[3]
sdb = os.path.join(gemini_dir, 'antigravity', 'conversation_summaries.db')
cdb = os.path.join(gemini_dir, 'antigravity', 'conversations', f'{cid}.db')
pbp = os.path.join(gemini_dir, 'antigravity', 'agyhub_summaries_proto.pb')
c = sqlite3.connect(sdb)
ws, raw = c.execute("SELECT workspace_uris, raw_summary FROM conversation_summaries WHERE conversation_id=?", (cid,)).fetchone()
c.close()

def rv(b, i):
    r=0; s=0
    while True:
        x=b[i]; i+=1; r|=(x&0x7f)<<s
        if not (x&0x80): return r, i
        s+=7
def parse_msg(b):
    i=0; fields=[]
    while i < len(b):
        tag, i = rv(b, i); fn, wt = tag>>3, tag&7
        if wt == 0:
            v, i = rv(b, i); fields.append((fn, v))
        elif wt == 2:
            ln, i = rv(b, i); fields.append((fn, b[i:i+ln])); i += ln
        else:
            raise ValueError(f'unexpected wt {wt}')
    assert i == len(b)
    return fields

top = dict(parse_msg(bytes(raw)))
f17 = dict(parse_msg(top[17]))
f17_1 = dict(parse_msg(f17[1]))

pb = open(pbp, 'rb').read()
pb_top = parse_msg(pb)
pb_ts = None
for fn, val in pb_top:
    if fn == 2:
        f2 = dict(parse_msg(val))
        if f2[1].decode() == cid:
            pb_ts = f2[2]

disk_mtime = os.stat(cdb).st_mtime
print(json.dumps({
    'ws': ws,
    'f17_1_uri': f17_1[1].decode(),
    'f17_7_uri': f17[7].decode(),
    'pb_ts': pb_ts,
    'ceil_mtime': math.ceil(disk_mtime),
}))
`,
      path.join(tmpHome, '.gemini'),
      convId,
      localProjectDir,
    ]);

    const res = JSON.parse(checkRes.stdout.trim()) as {
      ws: string;
      f17_1_uri: string;
      f17_7_uri: string;
      pb_ts: number;
      ceil_mtime: number;
    };
    expect(res.ws).toBe(`["file://${localProjectDir}/"]`);
    expect(res.f17_1_uri).toBe(`file://${localProjectDir}`);
    expect(res.f17_7_uri).toBe(`file://${localProjectDir}/`);
    expect(res.pb_ts).toBeGreaterThanOrEqual(res.ceil_mtime);
  });
});
