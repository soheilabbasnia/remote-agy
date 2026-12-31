import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ensureClientPrerequisites,
  getUnisonReleaseAsset,
  parseUnisonVersion,
  resolveUnisonBinary,
  UNISON_VERSION,
} from '../prereqs.js';
import {
  buildVmDependencyInstallScript,
  buildVmReadyCheckScript,
  buildVmStartServicesScript,
} from '../vm-provisioner.js';

function createFakeUnisonExec(opts: {
  installedVersion?: string | null;
  commands?: Array<{ cmd: string; args: readonly string[] }>;
  npmPrefix?: string;
} = {}) {
  return async (cmd: string, args: readonly string[]) => {
    opts.commands?.push({ cmd, args });
    if (cmd.endsWith('unison') && args[0] === '-version') {
      if (opts.installedVersion) {
        return {
          exitCode: 0,
          stdout: `unison version ${opts.installedVersion} (ocaml 4.14.2)\n`,
          stderr: '',
        };
      }
      return { exitCode: 1, stdout: '', stderr: '' };
    }
    if (cmd === 'tar' && args[0] === '-xzf') {
      const cIdx = args.indexOf('-C');
      const targetDir = cIdx >= 0 ? args[cIdx + 1] : undefined;
      if (targetDir) {
        await fs.mkdir(path.join(targetDir, 'bin'), { recursive: true });
        await fs.writeFile(path.join(targetDir, 'bin', 'unison'), '#!/bin/sh\necho fake-unison\n', {
          mode: 0o755,
        });
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (cmd === 'npm' && args[0] === 'prefix' && opts.npmPrefix) {
      return { exitCode: 0, stdout: `${opts.npmPrefix}\n`, stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };
}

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
      { name: 'rsync', status: 'skipped-dry-run', detail: 'skipped (--dry-run)' },
      { name: 'unison', status: 'skipped-dry-run', detail: 'skipped (--dry-run)' },
      { name: 'freestyle', status: 'skipped-dry-run', detail: 'skipped (--dry-run)' },
    ]);
  });

  it('auto-installs restic & rsync via apt-get, unison from GitHub Releases, and freestyle via npm when missing', async () => {
    const tmpLocalBin = await fs.mkdtemp(path.join(os.tmpdir(), 'ragy-bin-test-'));
    try {
      const commands: Array<{ cmd: string; args: readonly string[] }> = [];
      const fetchedUrls: string[] = [];
      const available = new Set(['apt-get', 'sudo', 'npm']);

      const res = await ensureClientPrerequisites(
        { dryRun: false },
        {
          commandExists: async (c) => available.has(c),
          fileExists: async () => false,
          isRoot: () => false,
          platform: 'linux',
          arch: 'x64',
          localBinDir: tmpLocalBin,
          fetchFn: async (input) => {
            fetchedUrls.push(String(input));
            return new Response(Buffer.from('fake-tar-gz'), { status: 200 });
          },
          execCmd: createFakeUnisonExec({ commands }),
        }
      );

      const expectedUnisonPath = path.join(tmpLocalBin, 'unison');
      expect(res).toEqual([
        { name: 'restic', status: 'installed', detail: 'installed via apt-get' },
        { name: 'rsync', status: 'installed', detail: 'installed via apt-get' },
        { name: 'unison', status: 'installed', detail: `installed v${UNISON_VERSION} at ${expectedUnisonPath}` },
        { name: 'freestyle', status: 'installed', detail: 'installed via npm install -g freestyle' },
      ]);
      expect(fetchedUrls).toEqual([
        `https://github.com/bcpierce00/unison/releases/download/v${UNISON_VERSION}/unison-${UNISON_VERSION}-ubuntu-x86_64-static.tar.gz`,
      ]);
      expect(commands.filter((c) => c.cmd === 'sudo')).toEqual([
        { cmd: 'sudo', args: ['apt-get', 'update', '-qq'] },
        { cmd: 'sudo', args: ['apt-get', 'install', '-y', '-qq', 'restic'] },
        { cmd: 'sudo', args: ['apt-get', 'install', '-y', '-qq', 'rsync'] },
      ]);
      expect(commands.some((c) => c.cmd === 'tar' && c.args.includes('bin/unison'))).toBe(true);
      expect(commands.some((c) => c.cmd === 'npm' && c.args[0] === 'install')).toBe(true);
      const installedStat = await fs.stat(expectedUnisonPath);
      expect(installedStat.isFile()).toBe(true);
    } finally {
      await fs.rm(tmpLocalBin, { recursive: true, force: true });
    }
  });

  it('skips unison download when ~/.local/bin/unison matches UNISON_VERSION and reinstalls on mismatch', async () => {
    const tmpLocalBin = await fs.mkdtemp(path.join(os.tmpdir(), 'ragy-unison-ver-'));
    try {
      const localUnison = path.join(tmpLocalBin, 'unison');
      let fetchCalls = 0;

      const matchingRes = await ensureClientPrerequisites(
        {},
        {
          commandExists: async (c) => c === 'restic' || c === 'rsync' || c === 'freestyle',
          fileExists: async (p) => p === localUnison,
          localBinDir: tmpLocalBin,
          fetchFn: async () => {
            fetchCalls += 1;
            return new Response(Buffer.from('fake'), { status: 200 });
          },
          execCmd: createFakeUnisonExec({ installedVersion: UNISON_VERSION }),
        }
      );
      expect(matchingRes.find((r) => r.name === 'unison')).toEqual({
        name: 'unison',
        status: 'already-installed',
        detail: `already installed (v${UNISON_VERSION})`,
      });
      expect(fetchCalls).toBe(0);

      const mismatchedRes = await ensureClientPrerequisites(
        {},
        {
          commandExists: async (c) => c === 'restic' || c === 'rsync' || c === 'freestyle',
          fileExists: async (p) => p === localUnison,
          platform: 'darwin',
          arch: 'arm64',
          localBinDir: tmpLocalBin,
          fetchFn: async (url) => {
            fetchCalls += 1;
            expect(String(url)).toContain(`unison-${UNISON_VERSION}-macos-arm64.tar.gz`);
            return new Response(Buffer.from('fake'), { status: 200 });
          },
          execCmd: createFakeUnisonExec({ installedVersion: '2.51.5' }),
        }
      );
      expect(mismatchedRes.find((r) => r.name === 'unison')).toEqual({
        name: 'unison',
        status: 'installed',
        detail: `installed v${UNISON_VERSION} at ${localUnison}`,
      });
      expect(fetchCalls).toBe(1);
    } finally {
      await fs.rm(tmpLocalBin, { recursive: true, force: true });
    }
  });

  it('detects freestyle in ~/.local/bin/freestyle or npm prefix -g bin path without reinstalling', async () => {
    const localBinDir = path.join(os.homedir(), '.local', 'bin');
    const localFreestyle = path.join(localBinDir, 'freestyle');
    const localUnison = path.join(localBinDir, 'unison');

    const resLocal = await ensureClientPrerequisites(
      {},
      {
        commandExists: async (c) => c === 'restic' || c === 'rsync',
        fileExists: async (p) => p === localFreestyle || p === localUnison,
        execCmd: createFakeUnisonExec({ installedVersion: UNISON_VERSION }),
      }
    );
    expect(resLocal.find((r) => r.name === 'freestyle')).toEqual({
      name: 'freestyle',
      status: 'already-installed',
      detail: 'already installed',
    });

    const commands: Array<{ cmd: string; args: readonly string[] }> = [];
    const resNpmPrefix = await ensureClientPrerequisites(
      {},
      {
        commandExists: async (c) => c === 'restic' || c === 'rsync' || c === 'npm',
        fileExists: async (p) => p === '/home/user/.npm-global/bin/freestyle' || p === localUnison,
        execCmd: createFakeUnisonExec({
          installedVersion: UNISON_VERSION,
          commands,
          npmPrefix: '/home/user/.npm-global',
        }),
      }
    );
    expect(resNpmPrefix.find((r) => r.name === 'freestyle')).toEqual({
      name: 'freestyle',
      status: 'already-installed',
      detail: 'already installed',
    });
    expect(commands.filter((c) => c.cmd === 'npm')).toEqual([{ cmd: 'npm', args: ['prefix', '-g'] }]);
  });

  it('supports pacman, dnf, apk, and brew (without sudo for brew)', async () => {
    const localUnison = path.join(os.homedir(), '.local', 'bin', 'unison');
    for (const [pm, expectedArgs] of [
      ['pacman', ['pacman', '-S', '--noconfirm', '--needed', 'restic']],
      ['dnf', ['dnf', 'install', '-y', 'restic']],
      ['apk', ['apk', 'add', '--no-cache', 'restic']],
      ['brew', ['brew', 'install', 'restic']],
    ] as const) {
      const commands: Array<{ cmd: string; args: readonly string[] }> = [];
      const available = new Set([pm, 'sudo', 'rsync', 'freestyle']);
      const res = await ensureClientPrerequisites(
        {},
        {
          commandExists: async (c) => available.has(c),
          fileExists: async (p) => p === localUnison,
          isRoot: () => false,
          execCmd: createFakeUnisonExec({ installedVersion: UNISON_VERSION, commands }),
        }
      );

      expect(res[0]).toEqual({ name: 'restic', status: 'installed', detail: `installed via ${pm}` });
      expect(res[1]).toEqual({ name: 'rsync', status: 'already-installed', detail: 'already installed' });
      expect(res[2]).toEqual({ name: 'unison', status: 'already-installed', detail: `already installed (v${UNISON_VERSION})` });
      expect(res[3]).toEqual({ name: 'freestyle', status: 'already-installed', detail: 'already installed' });
      const pmCommands = commands.filter((c) => c.cmd !== localUnison);
      if (pm === 'brew') {
        expect(pmCommands).toEqual([{ cmd: 'brew', args: ['install', 'restic'] }]);
      } else {
        expect(pmCommands).toEqual([{ cmd: 'sudo', args: expectedArgs }]);
      }
    }
  });

  it('reports failure cleanly when no package manager, npm, or supported unison release is available', async () => {
    const res = await ensureClientPrerequisites(
      {},
      {
        commandExists: async () => false,
        fileExists: async () => false,
        platform: 'linux',
        arch: 'arm64',
        execCmd: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
      }
    );

    expect(res).toEqual([
      { name: 'restic', status: 'failed', detail: 'no supported package manager found' },
      { name: 'rsync', status: 'failed', detail: 'no supported package manager found' },
      {
        name: 'unison',
        status: 'failed',
        detail: `unsupported platform/arch for prebuilt Unison v${UNISON_VERSION}: linux/arm64`,
      },
      { name: 'freestyle', status: 'failed', detail: 'npm not found in PATH' },
    ]);
  });
});

describe('Unison helpers', () => {
  it('parses unison -version output and maps platform/arch release URLs', () => {
    expect(parseUnisonVersion('unison version 2.53.7 (ocaml 4.14.2)\n')).toBe('2.53.7');
    expect(parseUnisonVersion('invalid output')).toBeNull();

    expect(getUnisonReleaseAsset('linux', 'x64')?.asset).toBe(`unison-${UNISON_VERSION}-ubuntu-x86_64-static.tar.gz`);
    expect(getUnisonReleaseAsset('darwin', 'arm64')?.asset).toBe(`unison-${UNISON_VERSION}-macos-arm64.tar.gz`);
    expect(getUnisonReleaseAsset('darwin', 'x64')?.asset).toBe(`unison-${UNISON_VERSION}-macos-x86_64.tar.gz`);
    expect(getUnisonReleaseAsset('linux', 'arm64')).toBeNull();
  });

  it('resolveUnisonBinary returns ~/.local/bin/unison and auto-installs if missing', async () => {
    const tmpLocalBin = await fs.mkdtemp(path.join(os.tmpdir(), 'ragy-resolve-unison-'));
    try {
      const resolved = await resolveUnisonBinary({
        localBinDir: tmpLocalBin,
        fileExists: async () => false,
        platform: 'linux',
        arch: 'x64',
        fetchFn: async () => new Response(Buffer.from('fake'), { status: 200 }),
        execCmd: createFakeUnisonExec(),
      });
      expect(resolved).toBe(path.join(tmpLocalBin, 'unison'));
    } finally {
      await fs.rm(tmpLocalBin, { recursive: true, force: true });
    }
  });
});

describe('VM provisioning scripts', () => {
  it('installs and checks all VM essentials non-interactively', () => {
    const installScript = buildVmDependencyInstallScript();
    const readyScript = buildVmReadyCheckScript();

    for (const essential of ['git', 'tmux', 'curl', 'unzip', 'cron', 'python3', 'restic', 'rsync', 'unison', 'gh', 'agy']) {
      expect(installScript).toContain(essential);
      expect(readyScript).toContain(essential);
    }
    expect(installScript).toContain(UNISON_VERSION);
    expect(readyScript).toContain(UNISON_VERSION);
    expect(installScript).toContain('DEBIAN_FRONTEND=noninteractive');
    expect(installScript).toContain('${NODE_MAJOR:-0}');
    expect(readyScript).toContain('${NODE_MAJOR:-0}');
  });

  it('configures VM backup cron to run one-way ragy push instead of ragy sync', () => {
    const startScript30 = buildVmStartServicesScript(30);
    const startScript60 = buildVmStartServicesScript(60);
    const startScript180 = buildVmStartServicesScript(180);

    expect(startScript30).toContain('*/30 * * * * flock -n /tmp/ragy-backup.lock $HOME/.local/bin/ragy push --non-interactive');
    expect(startScript60).toContain('0 * * * * flock -n /tmp/ragy-backup.lock $HOME/.local/bin/ragy push --non-interactive');
    expect(startScript180).toContain('0 */3 * * * flock -n /tmp/ragy-backup.lock $HOME/.local/bin/ragy push --non-interactive');
    expect(startScript30).not.toContain('ragy sync --non-interactive');
    expect(startScript30).toContain('grep -vE "ragy (sync|push)"');
  });
});
