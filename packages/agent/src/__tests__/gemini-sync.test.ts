import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execCmd } from '../exec.js';

const mockResticBackup = vi.fn();
const mockResticRestore = vi.fn();

vi.mock('../restic.js', () => ({
  resticBackup: (...args: unknown[]) => mockResticBackup(...args),
  resticRestore: (...args: unknown[]) => mockResticRestore(...args),
}));

const { pushGeminiState, pullGeminiState } = await import('../gemini-sync.js');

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
    const localIdeChat = path.join(ideDir, 'conversations', 'laptop-chat-1.db');

    await runPy(
      `
import sqlite3, sys
s_db, c_db = sys.argv[1], sys.argv[2]
c1 = sqlite3.connect(s_db)
c1.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, source TEXT, last_modified_time TEXT)")
c1.execute("INSERT INTO conversation_summaries VALUES ('laptop-chat-1', 'Laptop Chrono Chat', 'p-chrono', '[\\"file:///home/soheil/Projects/chrono\\"]', 40, '', '2026-12-06 08:00:00')")
c1.commit()
c1.close()

c2 = sqlite3.connect(c_db)
c2.execute("CREATE TABLE messages (id INT PRIMARY KEY, body TEXT)")
c2.execute("INSERT INTO messages VALUES (1, 'laptop message')")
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

# Server IDE has stale untitled CLI-tagged entry for laptop-chat-1 with newer timestamp
c1 = sqlite3.connect(ide_s)
c1.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, project_id TEXT, workspace_uris TEXT, step_count INT, source TEXT, last_modified_time TEXT)")
c1.execute("INSERT INTO conversation_summaries VALUES ('laptop-chat-1', '', 'p-chrono', '[\\"file:///home/soheil/Projects/chrono\\"]', 40, 'CORTEX_TRAJECTORY_SOURCE_CLI', '2026-12-06 09:00:00')")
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
c4.execute("INSERT INTO messages VALUES (1, 'laptop message')")
c4.commit()
c4.close()
`,
        path.join(stageIde, 'conversation_summaries.db'),
        path.join(stageCli, 'conversation_summaries.db'),
        path.join(stageCli, 'conversations', 'vm-cli-chat-1.db'),
        path.join(stageIde, 'conversations', 'laptop-chat-1.db')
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
print("IDE_LAPTOP:", ide_rows.get('laptop-chat-1'))
print("IDE_VM:", ide_rows.get('vm-cli-chat-1'))
print("CLI_VM:", cli_rows.get('vm-cli-chat-1'))
print("IDE_VM_FILE_EXISTS:", os.path.isfile(ide_vm_db))
`,
      ideSummaries,
      path.join(cliDir, 'conversation_summaries.db'),
      path.join(ideDir, 'conversations', 'vm-cli-chat-1.db')
    );

    expect(out).toContain("IDE_LAPTOP: ('Laptop Chrono Chat', '')");
    expect(out).toContain("IDE_VM: ('Sevenstyle Website Feature Comparison', '')");
    expect(out).toContain("CLI_VM: ('Sevenstyle Website Feature Comparison', '')");
    expect(out).toContain('IDE_VM_FILE_EXISTS: True');
  });
});
