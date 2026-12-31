import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { COMMON_PROJECT_EXCLUDES, Project, RagyError } from '@remote-agy/core';
import { describe, expect, it } from 'vitest';
import {
  buildUnisonArgs,
  buildUnisonRemoteRoot,
  ensureUnisonSshWrapper,
  syncFolderWithUnison,
  toUnisonIgnoreArgs,
  UNISON_REMOTE_SERVER_CMD,
} from '../unison-sync.js';

const sampleProject: Project = {
  id: 'proj_folder_1',
  name: 'notes-folder',
  type: 'folder',
  localPath: '/home/client/Projects/notes-folder',
  vmPath: '/home/ubuntu/Projects/notes-folder',
  bucketId: 'bucket_1',
  syncStatus: 'uninitialized',
  envFiles: ['.env'],
};

describe('unison-sync helpers', () => {
  it('converts COMMON_PROJECT_EXCLUDES to Unison -ignore Name flags', () => {
    const args = toUnisonIgnoreArgs(COMMON_PROJECT_EXCLUDES);
    expect(args.length).toBe(COMMON_PROJECT_EXCLUDES.length * 2);
    expect(args.slice(0, 4)).toEqual(['-ignore', 'Name node_modules', '-ignore', 'Name .venv']);
    for (const pattern of COMMON_PROJECT_EXCLUDES) {
      const idx = args.indexOf(`Name ${pattern}`);
      expect(idx).toBeGreaterThan(0);
      expect(args[idx - 1]).toBe('-ignore');
    }

    expect(toUnisonIgnoreArgs(['foo/bar', ' *.tmp ', '# comment'])).toEqual([
      '-ignore',
      'Path foo/bar',
      '-ignore',
      'Name *.tmp',
    ]);
  });

  it('builds remote root and direction-specific Unison arguments', () => {
    const remoteRoot = buildUnisonRemoteRoot('ragy-vm', '/home/ubuntu/Projects/notes-folder');
    expect(remoteRoot).toBe('ssh://ragy-vm//home/ubuntu/Projects/notes-folder');

    const sshCmdPath = '/home/client/.ragy/unison-ssh.sh';

    const syncArgs = buildUnisonArgs({
      localPath: sampleProject.localPath,
      remoteRoot,
      direction: 'sync',
      sshCmdPath,
    });
    expect(syncArgs.slice(0, 11)).toEqual([
      sampleProject.localPath,
      remoteRoot,
      '-batch',
      '-auto',
      '-times',
      '-sshcmd',
      sshCmdPath,
      '-servercmd',
      UNISON_REMOTE_SERVER_CMD,
      '-prefer',
      'newer',
    ]);
    expect(syncArgs).toContain('Name node_modules');

    const pushArgs = buildUnisonArgs({
      localPath: sampleProject.localPath,
      remoteRoot,
      direction: 'push',
      sshCmdPath,
    });
    expect(pushArgs.slice(9, 11)).toEqual(['-force', sampleProject.localPath]);

    const pullArgs = buildUnisonArgs({
      localPath: sampleProject.localPath,
      remoteRoot,
      direction: 'pull',
      sshCmdPath,
    });
    expect(pullArgs.slice(9, 11)).toEqual(['-force', remoteRoot]);
  });

  it('creates ~/.ragy/unison-ssh.sh with mode 0700', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ragy-unison-wrapper-'));
    try {
      const wrapperPath = await ensureUnisonSshWrapper(tmpHome);
      expect(wrapperPath).toBe(path.join(tmpHome, 'unison-ssh.sh'));
      const stat = await fs.stat(wrapperPath);
      expect(stat.mode & 0o777).toBe(0o700);
      const content = await fs.readFile(wrapperPath, 'utf8');
      expect(content).toContain('vm exec -i');
      expect(content).toContain('stty raw -echo');
      expect(content).toContain('$HOME/.local/bin/unison" -server');
    } finally {
      await fs.rm(tmpHome, { recursive: true, force: true });
    }
  });
});

describe('syncFolderWithUnison', () => {
  it('enforces largeFileThresholdMB on push and sync unless force is true, and skips on pull', async () => {
    const scanFn = async () => [
      { path: '/home/client/Projects/notes-folder/big.bin', sizeBytes: 150 * 1024 * 1024, sizeMB: 150 },
    ];

    for (const direction of ['push', 'sync'] as const) {
      await expect(
        syncFolderWithUnison(
          { project: sampleProject, vmSlug: 'ragy-vm', direction, largeFileThresholdMB: 100 },
          { scanLargeFiles: scanFn }
        )
      ).rejects.toMatchObject({ code: 'ERR_LARGE_FILE_BLOCKED' });
    }

    const logs: string[] = [];
    await syncFolderWithUnison(
      { project: sampleProject, vmSlug: 'ragy-vm', direction: 'push', force: true, dryRun: true, onLine: (_s, l) => logs.push(l) },
      { scanLargeFiles: scanFn }
    );
    expect(logs[0]).toContain('[dry-run]');

    await syncFolderWithUnison(
      { project: sampleProject, vmSlug: 'ragy-vm', direction: 'pull', dryRun: true, onLine: (_s, l) => logs.push(l) },
      { scanLargeFiles: scanFn }
    );
    expect(logs[1]).toContain('[dry-run]');
  });

  it('logs dry-run without executing commands', async () => {
    let executed = false;
    const logs: string[] = [];

    await syncFolderWithUnison(
      {
        project: sampleProject,
        vmSlug: 'ragy-vm',
        direction: 'sync',
        dryRun: true,
        onLine: (_s, line) => logs.push(line),
      },
      {
        scanLargeFiles: async () => [],
        execCmd: async () => {
          executed = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      }
    );

    expect(executed).toBe(false);
    expect(logs[0]).toContain('[dry-run]');
    expect(logs[0]).toContain('ssh://ragy-vm//home/ubuntu/Projects/notes-folder');
  });

  it('prepares remote directory and invokes unison with FREESTYLE_API_KEY and PATH', async () => {
    const calls: Array<{ cmd: string; args: readonly string[]; env?: Record<string, string | undefined> }> = [];
    const sshWrapper = '/tmp/mock-ragy/unison-ssh.sh';

    await syncFolderWithUnison(
      {
        project: sampleProject,
        vmSlug: 'ragy-vm',
        direction: 'sync',
        freestyleApiKey: 'fs_secret_123',
      },
      {
        scanLargeFiles: async () => [],
        mkdir: async () => {},
        resolveUnisonBinary: async () => '/home/client/.local/bin/unison',
        resolveFreestyleBinary: async () => '/usr/local/bin/freestyle',
        buildExpandedPath: async () => '/home/client/.local/bin:/usr/bin',
        ensureWrapper: async () => sshWrapper,
        execCmd: async (cmd, args, opts) => {
          calls.push({ cmd, args, env: opts?.env });
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      }
    );

    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      cmd: '/usr/local/bin/freestyle',
      args: ['vm', 'exec', 'ragy-vm', '--', 'mkdir', '-p', '/home/ubuntu/Projects/notes-folder'],
    });
    expect(calls[1]?.cmd).toBe('/home/client/.local/bin/unison');
    expect(calls[1]?.args.slice(0, 11)).toEqual([
      sampleProject.localPath,
      'ssh://ragy-vm//home/ubuntu/Projects/notes-folder',
      '-batch',
      '-auto',
      '-times',
      '-sshcmd',
      sshWrapper,
      '-servercmd',
      '$HOME/.local/bin/unison',
      '-prefer',
      'newer',
    ]);
    expect(calls[1]?.env?.FREESTYLE_API_KEY).toBe('fs_secret_123');
    expect(calls[1]?.env?.RAGY_FREESTYLE_BIN).toBe('/usr/local/bin/freestyle');
    expect(calls[1]?.env?.PATH).toBe('/home/client/.local/bin:/usr/bin');
  });

  it('throws RagyError when unison exits non-zero', async () => {
    await expect(
      syncFolderWithUnison(
        { project: sampleProject, vmSlug: 'ragy-vm', direction: 'pull' },
        {
          scanLargeFiles: async () => [],
          mkdir: async () => {},
          sleep: async () => {},
          resolveUnisonBinary: async () => '/home/client/.local/bin/unison',
          resolveFreestyleBinary: async () => 'freestyle',
          buildExpandedPath: async () => '/usr/bin',
          ensureWrapper: async () => '/tmp/unison-ssh.sh',
          execCmd: async (cmd) => ({
            exitCode: cmd.endsWith('unison') ? 3 : 0,
            stdout: '',
            stderr: 'connection lost',
          }),
        }
      )
    ).rejects.toBeInstanceOf(RagyError);
  });

  it('retries transient unison connection failures up to 2 times and succeeds', async () => {
    let unisonCalls = 0;
    const logs: string[] = [];

    await syncFolderWithUnison(
      {
        project: sampleProject,
        vmSlug: 'ragy-vm',
        direction: 'sync',
        onLine: (_s, line) => logs.push(line),
      },
      {
        scanLargeFiles: async () => [],
        mkdir: async () => {},
        sleep: async () => {},
        resolveUnisonBinary: async () => '/home/client/.local/bin/unison',
        resolveFreestyleBinary: async () => 'freestyle',
        buildExpandedPath: async () => '/usr/bin',
        ensureWrapper: async () => '/tmp/unison-ssh.sh',
        execCmd: async (cmd) => {
          if (cmd.endsWith('unison')) {
            unisonCalls++;
            if (unisonCalls < 3) {
              return { exitCode: 3, stdout: '', stderr: 'Fatal error: Lost connection with the server' };
            }
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      }
    );

    expect(unisonCalls).toBe(3);
    expect(logs.some((l) => l.includes('retrying (1/2)'))).toBe(true);
    expect(logs.some((l) => l.includes('retrying (2/2)'))).toBe(true);
  });
});
