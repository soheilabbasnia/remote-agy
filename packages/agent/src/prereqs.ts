import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { commandExists, execCmd } from './exec.js';

export type PackageManager = 'apt-get' | 'pacman' | 'dnf' | 'apk' | 'brew';

export interface PrereqResult {
  name: 'restic' | 'freestyle';
  status: 'already-installed' | 'installed' | 'skipped-dry-run' | 'failed';
  detail: string;
}

export interface EnsurePrereqsDeps {
  commandExists?: (cmd: string) => Promise<boolean>;
  fileExists?: (filePath: string) => Promise<boolean>;
  execCmd?: typeof execCmd;
  isRoot?: () => boolean;
  onLog?: (message: string) => void;
}

const PACKAGE_MANAGERS: readonly PackageManager[] = [
  'apt-get',
  'pacman',
  'dnf',
  'apk',
  'brew',
];

async function installResticWithPm(
  pm: PackageManager,
  useSudo: boolean,
  runExec: typeof execCmd
): Promise<{ ok: boolean; exitCode: number }> {
  const run = (cmd: string, args: readonly string[], allowSudo: boolean) =>
    allowSudo && useSudo ? runExec('sudo', [cmd, ...args]) : runExec(cmd, args);

  switch (pm) {
    case 'apt-get': {
      await run('apt-get', ['update', '-qq'], true);
      const res = await run('apt-get', ['install', '-y', '-qq', 'restic'], true);
      return { ok: res.exitCode === 0, exitCode: res.exitCode };
    }
    case 'pacman': {
      const res = await run('pacman', ['-S', '--noconfirm', '--needed', 'restic'], true);
      return { ok: res.exitCode === 0, exitCode: res.exitCode };
    }
    case 'dnf': {
      const res = await run('dnf', ['install', '-y', 'restic'], true);
      return { ok: res.exitCode === 0, exitCode: res.exitCode };
    }
    case 'apk': {
      const res = await run('apk', ['add', '--no-cache', 'restic'], true);
      return { ok: res.exitCode === 0, exitCode: res.exitCode };
    }
    case 'brew': {
      const res = await run('brew', ['install', 'restic'], false);
      return { ok: res.exitCode === 0, exitCode: res.exitCode };
    }
  }
}

/**
 * Checks and auto-installs essential client prerequisites (`restic` and `freestyle`).
 * `tmux` and `agy` remain optional on the client machine (only required on VMs).
 */
export async function ensureClientPrerequisites(
  options: { dryRun?: boolean } = {},
  deps: EnsurePrereqsDeps = {}
): Promise<PrereqResult[]> {
  if (options.dryRun) {
    return [
      { name: 'restic', status: 'skipped-dry-run', detail: 'skipped (--dry-run)' },
      { name: 'freestyle', status: 'skipped-dry-run', detail: 'skipped (--dry-run)' },
    ];
  }

  const hasCmd = deps.commandExists ?? commandExists;
  const hasFile =
    deps.fileExists ??
    (async (filePath: string) => {
      try {
        await fs.access(filePath, fsConstants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  const runExec = deps.execCmd ?? execCmd;
  const isRoot = deps.isRoot ?? (() => typeof process.getuid === 'function' && process.getuid() === 0);
  const onLog = deps.onLog;

  const results: PrereqResult[] = [];

  // 1. Ensure restic is installed
  if (await hasCmd('restic')) {
    results.push({ name: 'restic', status: 'already-installed', detail: 'already installed' });
  } else {
    let detectedPm: PackageManager | undefined;
    for (const pm of PACKAGE_MANAGERS) {
      if (await hasCmd(pm)) {
        detectedPm = pm;
        break;
      }
    }

    if (!detectedPm) {
      onLog?.('[!] Could not auto-install restic: no supported package manager found (apt-get, pacman, dnf, apk, brew).');
      results.push({
        name: 'restic',
        status: 'failed',
        detail: 'no supported package manager found',
      });
    } else {
      onLog?.(`[*] Installing missing prerequisite 'restic' via ${detectedPm}...`);
      const useSudo = !isRoot() && (await hasCmd('sudo'));
      const res = await installResticWithPm(detectedPm, useSudo, runExec);
      if (res.ok) {
        onLog?.(`[+] restic installed via ${detectedPm}.`);
        results.push({
          name: 'restic',
          status: 'installed',
          detail: `installed via ${detectedPm}`,
        });
      } else {
        onLog?.(`[!] Failed to auto-install restic via ${detectedPm} (exit ${res.exitCode}).`);
        results.push({
          name: 'restic',
          status: 'failed',
          detail: `install via ${detectedPm} failed (exit ${res.exitCode})`,
        });
      }
    }
  }

  // 2. Ensure freestyle CLI is installed globally via npm
  let freestyleFound = await hasCmd('freestyle');
  if (!freestyleFound) {
    const localBinFreestyle = path.join(os.homedir(), '.local', 'bin', 'freestyle');
    freestyleFound = await hasFile(localBinFreestyle);
  }
  const hasNpm = await hasCmd('npm');
  if (!freestyleFound && hasNpm) {
    const prefixRes = await runExec('npm', ['prefix', '-g']).catch(() => ({
      exitCode: 1,
      stdout: '',
      stderr: '',
    }));
    const prefix = prefixRes.stdout.trim();
    if (prefixRes.exitCode === 0 && prefix) {
      const npmBinFreestyle = path.join(prefix, 'bin', 'freestyle');
      const npmRootFreestyle = path.join(prefix, 'freestyle');
      freestyleFound = (await hasFile(npmBinFreestyle)) || (await hasFile(npmRootFreestyle));
    }
  }

  if (freestyleFound) {
    results.push({ name: 'freestyle', status: 'already-installed', detail: 'already installed' });
  } else if (hasNpm) {
    onLog?.("[*] Installing missing prerequisite 'freestyle' via npm install -g freestyle...");
    const res = await runExec('npm', ['install', '-g', 'freestyle']);
    if (res.exitCode === 0) {
      onLog?.('[+] freestyle installed via npm.');
      results.push({
        name: 'freestyle',
        status: 'installed',
        detail: 'installed via npm install -g freestyle',
      });
    } else {
      onLog?.(`[!] Failed to auto-install freestyle via npm (exit ${res.exitCode}).`);
      results.push({
        name: 'freestyle',
        status: 'failed',
        detail: `npm install -g freestyle failed (exit ${res.exitCode})`,
      });
    }
  } else {
    onLog?.('[!] Could not auto-install freestyle: npm not found in PATH.');
    results.push({
      name: 'freestyle',
      status: 'failed',
      detail: 'npm not found in PATH',
    });
  }

  return results;
}

async function defaultHasFile(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function buildExpandedPath(runExec: typeof execCmd = execCmd): Promise<string> {
  const dirs = new Set<string>();
  dirs.add(path.dirname(process.execPath));
  dirs.add(path.join(os.homedir(), '.local', 'bin'));

  const npmBin = path.join(path.dirname(process.execPath), 'npm');
  const npmCmd = (await defaultHasFile(npmBin)) ? npmBin : 'npm';
  try {
    const prefixRes = await runExec(npmCmd, ['prefix', '-g']);
    const prefix = prefixRes.stdout.trim();
    if (prefixRes.exitCode === 0 && prefix) {
      dirs.add(path.join(prefix, 'bin'));
    }
  } catch {
    // ignore
  }

  for (const part of (process.env.PATH || '').split(path.delimiter)) {
    if (part) dirs.add(part);
  }
  return Array.from(dirs).join(path.delimiter);
}

async function findFreestyleInKnownLocations(
  hasCmd: (cmd: string) => Promise<boolean>,
  runExec: typeof execCmd
): Promise<string | null> {
  if (await hasCmd('freestyle')) return 'freestyle';

  const nodeSibling = path.join(path.dirname(process.execPath), 'freestyle');
  if (await defaultHasFile(nodeSibling)) return nodeSibling;

  const localBin = path.join(os.homedir(), '.local', 'bin', 'freestyle');
  if (await defaultHasFile(localBin)) return localBin;

  const npmBin = path.join(path.dirname(process.execPath), 'npm');
  const npmCmd = (await defaultHasFile(npmBin)) ? npmBin : 'npm';
  try {
    const prefixRes = await runExec(npmCmd, ['prefix', '-g']);
    const prefix = prefixRes.stdout.trim();
    if (prefixRes.exitCode === 0 && prefix) {
      const npmBinFreestyle = path.join(prefix, 'bin', 'freestyle');
      if (await defaultHasFile(npmBinFreestyle)) return npmBinFreestyle;
      const npmRootFreestyle = path.join(prefix, 'freestyle');
      if (await defaultHasFile(npmRootFreestyle)) return npmRootFreestyle;
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Resolves the `freestyle` binary across PATH, ~/.local/bin, Node's bin dir, and `npm prefix -g`.
 * Automatically installs `freestyle` via `npm install -g freestyle` if missing.
 */
export async function resolveFreestyleBinary(
  deps: EnsurePrereqsDeps = {}
): Promise<string> {
  const hasCmd = deps.commandExists ?? commandExists;
  const runExec = deps.execCmd ?? execCmd;

  const existing = await findFreestyleInKnownLocations(hasCmd, runExec);
  if (existing) return existing;

  await ensureClientPrerequisites({ dryRun: false }, deps);
  const installed = await findFreestyleInKnownLocations(hasCmd, runExec);
  if (installed) return installed;

  return 'freestyle';
}
