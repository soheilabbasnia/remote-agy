import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { execCmd } from '../exec.js';

const mockSyncFolderWithUnison = vi.fn();
const mockResticBackup = vi.fn();
const mockResticRestore = vi.fn();

vi.mock('../unison-sync.js', () => ({
  syncFolderWithUnison: (...args: unknown[]) => mockSyncFolderWithUnison(...args),
}));

vi.mock('../restic.js', () => ({
  resticBackup: (...args: unknown[]) => mockResticBackup(...args),
  resticRestore: (...args: unknown[]) => mockResticRestore(...args),
}));

const { syncFolderProject, syncGitProject } = await import('../git-sync.js');

describe('syncGitProject auto-clone', () => {
  it('clones from originUrl when target directory does not exist', async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'ragy-git-test-'));
    const bareDir = path.join(tmpBase, 'origin.git');
    const seedDir = path.join(tmpBase, 'seed');
    const cloneTarget = path.join(tmpBase, 'cloned-proj');

    try {
      await execCmd('git', ['init', '--bare', bareDir]);
      await execCmd('git', ['clone', bareDir, seedDir]);
      await execCmd('git', ['-C', seedDir, 'config', 'user.email', 'test@example.com']);
      await execCmd('git', ['-C', seedDir, 'config', 'user.name', 'Test']);
      await fs.writeFile(path.join(seedDir, 'README.md'), '# hello\n');
      await execCmd('git', ['-C', seedDir, 'add', '.']);
      await execCmd('git', ['-C', seedDir, 'commit', '-m', 'init']);
      await execCmd('git', ['-C', seedDir, 'push', 'origin', 'HEAD']);

      await syncGitProject({
        project: {
          id: 'prj_test',
          name: 'test-proj',
          type: 'git',
          localPath: cloneTarget,
          vmPath: '/home/ubuntu/projects/test-proj',
          originUrl: bareDir,
          bucketId: 'r2_1',
          syncStatus: 'uninitialized',
          envFiles: ['.env'],
        },
        direction: 'pull',
      });

      const clonedReadme = await fs.readFile(path.join(cloneTarget, 'README.md'), 'utf8');
      expect(clonedReadme).toBe('# hello\n');
    } finally {
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  });

  it('skips pull cleanly when local branch does not exist on origin', async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'ragy-git-local-branch-'));
    const bareDir = path.join(tmpBase, 'origin.git');
    const seedDir = path.join(tmpBase, 'seed');

    try {
      await execCmd('git', ['init', '--bare', bareDir]);
      await execCmd('git', ['clone', bareDir, seedDir]);
      await execCmd('git', ['-C', seedDir, 'config', 'user.email', 'test@example.com']);
      await execCmd('git', ['-C', seedDir, 'config', 'user.name', 'Test']);
      await fs.writeFile(path.join(seedDir, 'README.md'), '# hello\n');
      await execCmd('git', ['-C', seedDir, 'add', '.']);
      await execCmd('git', ['-C', seedDir, 'commit', '-m', 'init']);
      await execCmd('git', ['-C', seedDir, 'push', 'origin', 'HEAD']);
      await execCmd('git', ['-C', seedDir, 'checkout', '-b', 'local-only']);

      const logs: string[] = [];
      await syncGitProject({
        project: {
          id: 'prj_local',
          name: 'local-branch-proj',
          type: 'git',
          localPath: seedDir,
          vmPath: '/home/ubuntu/projects/local-branch-proj',
          originUrl: bareDir,
          bucketId: 'r2_1',
          syncStatus: 'synced',
          envFiles: ['.env'],
        },
        direction: 'pull',
        onLine: (_stream, line) => logs.push(line),
      });

      expect(logs.some((l) => l.includes("Remote branch 'origin/local-only' does not exist yet"))).toBe(true);
    } finally {
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  });

  it('auto-fetches, stashes, rebases, and retries push when remote is ahead (fetch first)', async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'ragy-git-ff-'));
    const bareDir = path.join(tmpBase, 'origin.git');
    const vmDir = path.join(tmpBase, 'vm');
    const clientDir = path.join(tmpBase, 'client');

    try {
      await execCmd('git', ['init', '--bare', bareDir]);
      await execCmd('git', ['clone', bareDir, vmDir]);
      await execCmd('git', ['-C', vmDir, 'config', 'user.email', 'test@example.com']);
      await execCmd('git', ['-C', vmDir, 'config', 'user.name', 'Test']);
      await fs.writeFile(path.join(vmDir, 'README.md'), '# init\n');
      await execCmd('git', ['-C', vmDir, 'add', '.']);
      await execCmd('git', ['-C', vmDir, 'commit', '-m', 'init']);
      await execCmd('git', ['-C', vmDir, 'branch', '-M', 'main']);
      await execCmd('git', ['-C', vmDir, 'push', '-u', 'origin', 'main']);

      await execCmd('git', ['clone', bareDir, clientDir]);
      await execCmd('git', ['-C', clientDir, 'config', 'user.email', 'test@example.com']);
      await execCmd('git', ['-C', clientDir, 'config', 'user.name', 'Test']);

      // Client pushes a new commit so origin/main moves ahead of vmDir
      await fs.writeFile(path.join(clientDir, 'client.txt'), 'from client\n');
      await execCmd('git', ['-C', clientDir, 'add', '.']);
      await execCmd('git', ['-C', clientDir, 'commit', '-m', 'client commit']);
      await execCmd('git', ['-C', clientDir, 'push', 'origin', 'main']);

      // VM makes a separate commit AND leaves an uncommitted file
      await fs.writeFile(path.join(vmDir, 'vm.txt'), 'from vm\n');
      await execCmd('git', ['-C', vmDir, 'add', 'vm.txt']);
      await execCmd('git', ['-C', vmDir, 'commit', '-m', 'vm commit']);
      await fs.writeFile(path.join(vmDir, 'dirty.txt'), 'uncommitted\n');

      const logs: string[] = [];
      await syncGitProject({
        project: {
          id: 'prj_ff',
          name: 'remote-agy',
          type: 'git',
          localPath: vmDir,
          vmPath: vmDir,
          originUrl: bareDir,
          bucketId: 'r2_1',
          syncStatus: 'synced',
          envFiles: ['.env'],
        },
        direction: 'push',
        onLine: (_s, l) => logs.push(l),
      });

      expect(logs.some((l) => l.includes('rejected (fetch first / non-fast-forward)'))).toBe(true);
      expect(await fs.readFile(path.join(vmDir, 'client.txt'), 'utf8')).toBe('from client\n');
      expect(await fs.readFile(path.join(vmDir, 'dirty.txt'), 'utf8')).toBe('uncommitted\n');

      // Verify client can pull VM's commit cleanly
      await execCmd('git', ['-C', clientDir, 'pull', '--ff-only', 'origin', 'main']);
      expect(await fs.readFile(path.join(clientDir, 'vm.txt'), 'utf8')).toBe('from vm\n');
    } finally {
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  });

  it('aborts rebase cleanly and restores stash on real conflict', async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'ragy-git-conflict-'));
    const bareDir = path.join(tmpBase, 'origin.git');
    const vmDir = path.join(tmpBase, 'vm');
    const clientDir = path.join(tmpBase, 'client');

    try {
      await execCmd('git', ['init', '--bare', bareDir]);
      await execCmd('git', ['clone', bareDir, vmDir]);
      await execCmd('git', ['-C', vmDir, 'config', 'user.email', 'test@example.com']);
      await execCmd('git', ['-C', vmDir, 'config', 'user.name', 'Test']);
      await fs.writeFile(path.join(vmDir, 'shared.txt'), 'line 1\n');
      await execCmd('git', ['-C', vmDir, 'add', '.']);
      await execCmd('git', ['-C', vmDir, 'commit', '-m', 'init']);
      await execCmd('git', ['-C', vmDir, 'branch', '-M', 'main']);
      await execCmd('git', ['-C', vmDir, 'push', '-u', 'origin', 'main']);

      await execCmd('git', ['clone', bareDir, clientDir]);
      await execCmd('git', ['-C', clientDir, 'config', 'user.email', 'test@example.com']);
      await execCmd('git', ['-C', clientDir, 'config', 'user.name', 'Test']);

      await fs.writeFile(path.join(clientDir, 'shared.txt'), 'client edit\n');
      await execCmd('git', ['-C', clientDir, 'add', '.']);
      await execCmd('git', ['-C', clientDir, 'commit', '-m', 'client edit']);
      await execCmd('git', ['-C', clientDir, 'push', 'origin', 'main']);

      await fs.writeFile(path.join(vmDir, 'shared.txt'), 'vm edit\n');
      await execCmd('git', ['-C', vmDir, 'add', '.']);
      await execCmd('git', ['-C', vmDir, 'commit', '-m', 'vm edit']);
      await fs.writeFile(path.join(vmDir, 'local-untracked.txt'), 'keep me\n');

      await expect(
        syncGitProject({
          project: {
            id: 'prj_conf',
            name: 'conflict-proj',
            type: 'git',
            localPath: vmDir,
            vmPath: vmDir,
            originUrl: bareDir,
            bucketId: 'r2_1',
            syncStatus: 'synced',
            envFiles: ['.env'],
          },
          direction: 'push',
        })
      ).rejects.toThrow(/Rebase conflict/);

      // Ensure repo is NOT left in half-rebased state and untracked file was restored
      const rebaseMergeExists = await fs
        .access(path.join(vmDir, '.git', 'rebase-merge'))
        .then(() => true, () => false);
      expect(rebaseMergeExists).toBe(false);
      expect(await fs.readFile(path.join(vmDir, 'local-untracked.txt'), 'utf8')).toBe('keep me\n');
    } finally {
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  });
});

describe('syncFolderProject role separation (Unison vs Restic)', () => {
  const folderProject = {
    id: 'prj_folder',
    name: 'assets-folder',
    type: 'folder' as const,
    localPath: '/home/client/Projects/assets-folder',
    vmPath: '/home/ubuntu/Projects/assets-folder',
    bucketId: 'r2_1',
    syncStatus: 'uninitialized' as const,
    envFiles: ['.env'],
  };

  const dummyBucket = {
    id: 'r2_1',
    createdAt: '2026-12-06T00:00:00Z',
    label: 'primary',
    accountId: 'acc',
    endpoint: 'https://acc.r2.cloudflarestorage.com',
    bucketName: 'ragy-primary',
    accessKeyId: 'key',
    secretAccessKey: 'secret',
    quotaLimitGB: 10,
    priority: 0,
    isPrimary: true,
    softThresholdPct: 80,
    retentionPolicy: { keepLast: 5, keepDaily: 7, keepWeekly: 4 },
    usedBytes: 0,
  };

  beforeEach(() => {
    mockSyncFolderWithUnison.mockReset();
    mockResticBackup.mockReset();
    mockResticRestore.mockReset();
  });

  it('uses Unison on client without requiring an R2 bucket for sync, push, and pull', async () => {
    mockSyncFolderWithUnison.mockResolvedValue(undefined);

    for (const direction of ['sync', 'push', 'pull'] as const) {
      await syncFolderProject({
        project: folderProject,
        role: 'client',
        vmSlug: 'ragy-vm',
        freestyleApiKey: 'fs_key',
        direction,
        dryRun: true,
      });
    }

    expect(mockSyncFolderWithUnison).toHaveBeenCalledTimes(3);
    expect(mockSyncFolderWithUnison).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ project: folderProject, vmSlug: 'ragy-vm', direction: 'sync', dryRun: true })
    );
    expect(mockSyncFolderWithUnison).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ direction: 'push' })
    );
    expect(mockSyncFolderWithUnison).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ direction: 'pull' })
    );
    expect(mockResticBackup).not.toHaveBeenCalled();
    expect(mockResticRestore).not.toHaveBeenCalled();
  });

  it('uses Restic on VM for one-way storage backup (push/sync) and snapshot restore (pull)', async () => {
    mockResticBackup.mockResolvedValue(undefined);
    mockResticRestore.mockResolvedValue(undefined);

    await syncFolderProject({
      project: folderProject,
      role: 'vm',
      bucket: dummyBucket,
      resticPassword: 'pw',
      direction: 'push',
      dryRun: true,
    });
    expect(mockResticBackup).toHaveBeenCalledTimes(1);
    expect(mockSyncFolderWithUnison).not.toHaveBeenCalled();

    const logs: string[] = [];
    await syncFolderProject({
      project: folderProject,
      role: 'vm',
      bucket: dummyBucket,
      resticPassword: 'pw',
      direction: 'pull',
      dryRun: true,
      onLine: (_s, l) => logs.push(l),
    });
    expect(logs[0]).toContain('[dry-run] Would restore folder');
  });
});
