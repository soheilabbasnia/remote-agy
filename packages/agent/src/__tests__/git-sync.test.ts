import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { execCmd } from '../exec.js';
import { syncGitProject } from '../git-sync.js';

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
});
