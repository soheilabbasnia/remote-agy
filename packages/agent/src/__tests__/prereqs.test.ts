import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureClientPrerequisites } from '../prereqs.js';
import { buildVmDependencyInstallScript, buildVmReadyCheckScript } from '../vm-provisioner.js';

describe('ensureClientPrerequisites', () => {
  it('skips checks and installs when dryRun is true', async () => {
    let called = false;
    const res = await ensureClientPrerequisites(
      { dryRun: true },
      {
        commandExists: async () => {
          called = true;
          return false;
        },
      }
    );
    expect(called).toBe(false);
    expect(res).toEqual([
      { name: 'restic', status: 'skipped-dry-run', detail: 'skipped (--dry-run)' },
      { name: 'freestyle', status: 'skipped-dry-run', detail: 'skipped (--dry-run)' },
    ]);
  });

  it('auto-installs restic via apt-get and freestyle via npm when missing', async () => {
    const commands: Array<{ cmd: string; args: readonly string[] }> = [];
    const available = new Set(['apt-get', 'sudo', 'npm']);

    const res = await ensureClientPrerequisites(
      { dryRun: false },
      {
        commandExists: async (c) => available.has(c),
        fileExists: async () => false,
        isRoot: () => false,
        execCmd: async (cmd, args) => {
          commands.push({ cmd, args });
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      }
    );

    expect(res).toEqual([
      { name: 'restic', status: 'installed', detail: 'installed via apt-get' },
      { name: 'freestyle', status: 'installed', detail: 'installed via npm install -g freestyle' },
    ]);
    expect(commands).toEqual([
      { cmd: 'sudo', args: ['apt-get', 'update', '-qq'] },
      { cmd: 'sudo', args: ['apt-get', 'install', '-y', '-qq', 'restic'] },
      { cmd: 'npm', args: ['prefix', '-g'] },
      { cmd: 'npm', args: ['install', '-g', 'freestyle'] },
    ]);
  });

  it('detects freestyle in ~/.local/bin/freestyle or npm prefix -g bin path without reinstalling', async () => {
    const localBinPath = path.join(os.homedir(), '.local', 'bin', 'freestyle');
    const resLocal = await ensureClientPrerequisites(
      {},
      {
        commandExists: async (c) => c === 'restic',
        fileExists: async (p) => p === localBinPath,
      }
    );
    expect(resLocal[1]).toEqual({
      name: 'freestyle',
      status: 'already-installed',
      detail: 'already installed',
    });

    const commands: Array<{ cmd: string; args: readonly string[] }> = [];
    const resNpmPrefix = await ensureClientPrerequisites(
      {},
      {
        commandExists: async (c) => c === 'restic' || c === 'npm',
        fileExists: async (p) => p === '/home/user/.npm-global/bin/freestyle',
        execCmd: async (cmd, args) => {
          commands.push({ cmd, args });
          if (cmd === 'npm' && args[0] === 'prefix') {
            return { exitCode: 0, stdout: '/home/user/.npm-global\n', stderr: '' };
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      }
    );
    expect(resNpmPrefix[1]).toEqual({
      name: 'freestyle',
      status: 'already-installed',
      detail: 'already installed',
    });
    expect(commands).toEqual([{ cmd: 'npm', args: ['prefix', '-g'] }]);
  });

  it('supports pacman, dnf, apk, and brew (without sudo for brew)', async () => {
    for (const [pm, expectedArgs] of [
      ['pacman', ['pacman', '-S', '--noconfirm', '--needed', 'restic']],
      ['dnf', ['dnf', 'install', '-y', 'restic']],
      ['apk', ['apk', 'add', '--no-cache', 'restic']],
      ['brew', ['brew', 'install', 'restic']],
    ] as const) {
      const commands: Array<{ cmd: string; args: readonly string[] }> = [];
      const available = new Set([pm, 'sudo', 'freestyle']);
      const res = await ensureClientPrerequisites(
        {},
        {
          commandExists: async (c) => available.has(c),
          isRoot: () => false,
          execCmd: async (cmd, args) => {
            commands.push({ cmd, args });
            return { exitCode: 0, stdout: '', stderr: '' };
          },
        }
      );

      expect(res[0]).toEqual({ name: 'restic', status: 'installed', detail: `installed via ${pm}` });
      expect(res[1]).toEqual({ name: 'freestyle', status: 'already-installed', detail: 'already installed' });
      if (pm === 'brew') {
        expect(commands).toEqual([{ cmd: 'brew', args: ['install', 'restic'] }]);
      } else {
        expect(commands).toEqual([{ cmd: 'sudo', args: expectedArgs }]);
      }
    }
  });

  it('reports failure cleanly when no package manager or npm is available', async () => {
    const res = await ensureClientPrerequisites(
      {},
      {
        commandExists: async () => false,
        execCmd: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
      }
    );

    expect(res).toEqual([
      { name: 'restic', status: 'failed', detail: 'no supported package manager found' },
      { name: 'freestyle', status: 'failed', detail: 'npm not found in PATH' },
    ]);
  });
});

describe('VM provisioning scripts', () => {
  it('installs and checks all VM essentials non-interactively', () => {
    const installScript = buildVmDependencyInstallScript();
    const readyScript = buildVmReadyCheckScript();

    for (const essential of ['git', 'tmux', 'curl', 'unzip', 'cron', 'python3', 'restic', 'gh', 'agy']) {
      expect(installScript).toContain(essential);
      expect(readyScript).toContain(essential);
    }
    expect(installScript).toContain('DEBIAN_FRONTEND=noninteractive');
    expect(installScript).toContain('${NODE_MAJOR:-0}');
    expect(readyScript).toContain('${NODE_MAJOR:-0}');
  });
});
