import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { commandExists, execCmd } from './exec.js';

export const UNISON_VERSION = '2.53.7';

export type PackageManager = 'apt-get' | 'pacman' | 'dnf' | 'apk' | 'brew';

export interface PrereqResult {
  name: 'restic' | 'rsync' | 'unison' | 'freestyle';
  status: 'already-installed' | 'installed' | 'skipped-dry-run' | 'failed';
  detail: string;
}

export interface EnsurePrereqsDeps {
  commandExists?: (cmd: string) => Promise<boolean>;
  fileExists?: (filePath: string) => Promise<boolean>;
  execCmd?: typeof execCmd;
  isRoot?: () => boolean;
  onLog?: (message: string) => void;
  fetchFn?: typeof fetch;
  platform?: NodeJS.Platform;
  arch?: string;
  localBinDir?: string;
}

const PACKAGE_MANAGERS: readonly PackageManager[] = [
  'apt-get',
  'pacman',
  'dnf',
  'apk',
  'brew',
];

async function installPackageWithPm(
  pkg: string,
  pm: PackageManager,
  useSudo: boolean,
  runExec: typeof execCmd,
  aptUpdated: boolean
): Promise<{ ok: boolean; exitCode: number; aptUpdated: boolean }> {
  const run = (cmd: string, args: readonly string[], allowSudo: boolean) =>
    allowSudo && useSudo ? runExec('sudo', [cmd, ...args]) : runExec(cmd, args);

  switch (pm) {
    case 'apt-get': {
      if (!aptUpdated) {
        await run('apt-get', ['update', '-qq'], true);
      }
      const res = await run('apt-get', ['install', '-y', '-qq', pkg], true);
      return { ok: res.exitCode === 0, exitCode: res.exitCode, aptUpdated: true };
    }
    case 'pacman': {
      const res = await run('pacman', ['-S', '--noconfirm', '--needed', pkg], true);
      return { ok: res.exitCode === 0, exitCode: res.exitCode, aptUpdated };
    }
    case 'dnf': {
      const res = await run('dnf', ['install', '-y', pkg], true);
      return { ok: res.exitCode === 0, exitCode: res.exitCode, aptUpdated };
    }
    case 'apk': {
      const res = await run('apk', ['add', '--no-cache', pkg], true);
      return { ok: res.exitCode === 0, exitCode: res.exitCode, aptUpdated };
    }
    case 'brew': {
      const res = await run('brew', ['install', pkg], false);
      return { ok: res.exitCode === 0, exitCode: res.exitCode, aptUpdated };
    }
  }
}

export function parseUnisonVersion(output: string): string | null {
  const match = output.match(/unison\s+version\s+([0-9]+\.[0-9]+\.[0-9]+)/i);
  return match?.[1] ?? null;
}

export function getUnisonReleaseAsset(
  platform: NodeJS.Platform,
  arch: string,
  version: string = UNISON_VERSION
): { asset: string; url: string } | null {
  const normalizedArch = arch === 'x86_64' ? 'x64' : arch === 'aarch64' ? 'arm64' : arch;
  let asset: string | null = null;

  if (platform === 'linux' && normalizedArch === 'x64') {
    asset = `unison-${version}-ubuntu-x86_64-static.tar.gz`;
  } else if (platform === 'darwin' && normalizedArch === 'x64') {
    asset = `unison-${version}-macos-x86_64.tar.gz`;
  } else if (platform === 'darwin' && normalizedArch === 'arm64') {
    asset = `unison-${version}-macos-arm64.tar.gz`;
  }

  if (!asset) return null;
  return {
    asset,
    url: `https://github.com/bcpierce00/unison/releases/download/v${version}/${asset}`,
  };
}

/**
 * Installs the pinned `UNISON_VERSION` prebuilt binary from `bcpierce00/unison` GitHub Releases
 * directly into `~/.local/bin/unison` so client and VM versions always match exactly.
 */
export async function ensureUnisonBinary(
  deps: EnsurePrereqsDeps = {}
): Promise<PrereqResult> {
  const localBinDir = deps.localBinDir ?? path.join(os.homedir(), '.local', 'bin');
  const localUnison = path.join(localBinDir, 'unison');
  const hasFile = deps.fileExists ?? defaultHasFile;
  const runExec = deps.execCmd ?? execCmd;
  const fetchFn = deps.fetchFn ?? fetch;
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const onLog = deps.onLog;

  if (await hasFile(localUnison)) {
    const verRes = await runExec(localUnison, ['-version']).catch(() => ({
      exitCode: 1,
      stdout: '',
      stderr: '',
    }));
    const foundVersion = verRes.exitCode === 0 ? parseUnisonVersion(verRes.stdout) : null;
    if (foundVersion === UNISON_VERSION) {
      return {
        name: 'unison',
        status: 'already-installed',
        detail: `already installed (v${UNISON_VERSION})`,
      };
    }
    onLog?.(
      `[*] Unison at ${localUnison} has version '${foundVersion ?? 'unknown'}' (expected v${UNISON_VERSION}); reinstalling...`
    );
  } else {
    onLog?.(`[*] Installing Unison v${UNISON_VERSION} from GitHub Releases into ${localUnison}...`);
  }

  const release = getUnisonReleaseAsset(platform, arch, UNISON_VERSION);
  if (!release) {
    onLog?.(`[!] Could not auto-install unison: unsupported platform/arch (${platform}/${arch}).`);
    return {
      name: 'unison',
      status: 'failed',
      detail: `unsupported platform/arch for prebuilt Unison v${UNISON_VERSION}: ${platform}/${arch}`,
    };
  }

  let tmpDir: string | undefined;
  try {
    const res = await fetchFn(release.url);
    if (!res.ok) {
      onLog?.(`[!] Failed to download Unison v${UNISON_VERSION} (HTTP ${res.status}).`);
      return {
        name: 'unison',
        status: 'failed',
        detail: `download failed (HTTP ${res.status})`,
      };
    }

    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ragy-unison-'));
    const tarPath = path.join(tmpDir, release.asset);
    await fs.writeFile(tarPath, Buffer.from(await res.arrayBuffer()));

    const tarRes = await runExec('tar', ['-xzf', tarPath, '-C', tmpDir, 'bin/unison']);
    if (tarRes.exitCode !== 0) {
      onLog?.(`[!] Failed to extract ${release.asset} (exit ${tarRes.exitCode}).`);
      return {
        name: 'unison',
        status: 'failed',
        detail: `failed to extract ${release.asset} (exit ${tarRes.exitCode})`,
      };
    }

    await fs.mkdir(localBinDir, { recursive: true });
    const stagedPath = `${localUnison}.tmp-${process.pid}-${Date.now()}`;
    await fs.copyFile(path.join(tmpDir, 'bin', 'unison'), stagedPath);
    await fs.chmod(stagedPath, 0o755);
    await fs.rename(stagedPath, localUnison);

    onLog?.(`[+] unison v${UNISON_VERSION} installed at ${localUnison}.`);
    return {
      name: 'unison',
      status: 'installed',
      detail: `installed v${UNISON_VERSION} at ${localUnison}`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    onLog?.(`[!] Failed to install Unison v${UNISON_VERSION}: ${message}`);
    return {
      name: 'unison',
      status: 'failed',
      detail: message,
    };
  } finally {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Checks and auto-installs essential client prerequisites (`restic`, `rsync`, `unison`, and `freestyle`).
 * `tmux` and `agy` remain optional on the client machine (only required on VMs).
 */
export async function ensureClientPrerequisites(
  options: { dryRun?: boolean } = {},
  deps: EnsurePrereqsDeps = {}
): Promise<PrereqResult[]> {
  if (options.dryRun) {
    return [
      { name: 'restic', status: 'skipped-dry-run', detail: 'skipped (--dry-run)' },
      { name: 'rsync', status: 'skipped-dry-run', detail: 'skipped (--dry-run)' },
      { name: 'unison', status: 'skipped-dry-run', detail: 'skipped (--dry-run)' },
      { name: 'freestyle', status: 'skipped-dry-run', detail: 'skipped (--dry-run)' },
    ];
  }

  const hasCmd = deps.commandExists ?? commandExists;
  const hasFile = deps.fileExists ?? defaultHasFile;
  const runExec = deps.execCmd ?? execCmd;
  const isRoot = deps.isRoot ?? (() => typeof process.getuid === 'function' && process.getuid() === 0);
  const onLog = deps.onLog;

  const results: PrereqResult[] = [];
  let detectedPm: PackageManager | null | undefined;
  let aptUpdated = false;

  // 1 & 2. Ensure restic and rsync are installed via system package manager
  for (const pkg of ['restic', 'rsync'] as const) {
    if (await hasCmd(pkg)) {
      results.push({ name: pkg, status: 'already-installed', detail: 'already installed' });
      continue;
    }

    if (detectedPm === undefined) {
      detectedPm = null;
      for (const pm of PACKAGE_MANAGERS) {
        if (await hasCmd(pm)) {
          detectedPm = pm;
          break;
        }
      }
    }

    if (!detectedPm) {
      onLog?.(`[!] Could not auto-install ${pkg}: no supported package manager found (apt-get, pacman, dnf, apk, brew).`);
      results.push({
        name: pkg,
        status: 'failed',
        detail: 'no supported package manager found',
      });
    } else {
      onLog?.(`[*] Installing missing prerequisite '${pkg}' via ${detectedPm}...`);
      const useSudo = !isRoot() && (await hasCmd('sudo'));
      const res = await installPackageWithPm(pkg, detectedPm, useSudo, runExec, aptUpdated);
      aptUpdated = res.aptUpdated;
      if (res.ok) {
        onLog?.(`[+] ${pkg} installed via ${detectedPm}.`);
        results.push({
          name: pkg,
          status: 'installed',
          detail: `installed via ${detectedPm}`,
        });
      } else {
        onLog?.(`[!] Failed to auto-install ${pkg} via ${detectedPm} (exit ${res.exitCode}).`);
        results.push({
          name: pkg,
          status: 'failed',
          detail: `install via ${detectedPm} failed (exit ${res.exitCode})`,
        });
      }
    }
  }

  // 3. Ensure pinned Unison version is installed at ~/.local/bin/unison
  results.push(await ensureUnisonBinary(deps));

  // 4. Ensure freestyle CLI is installed globally via npm
  let freestyleFound = await hasCmd('freestyle');
  if (!freestyleFound) {
    const localBinFreestyle = path.join(deps.localBinDir ?? path.join(os.homedir(), '.local', 'bin'), 'freestyle');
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

  if (os.platform() === 'darwin') {
    dirs.add('/opt/homebrew/bin');
    dirs.add('/opt/homebrew/sbin');
    dirs.add('/usr/local/bin');
  }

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

/**
 * Resolves `~/.local/bin/unison` pinned to `UNISON_VERSION`.
 * Automatically installs or upgrades from GitHub Releases if missing or mismatched.
 */
export async function resolveUnisonBinary(
  deps: EnsurePrereqsDeps = {}
): Promise<string> {
  const localBinDir = deps.localBinDir ?? path.join(os.homedir(), '.local', 'bin');
  const localUnison = path.join(localBinDir, 'unison');
  const hasFile = deps.fileExists ?? defaultHasFile;
  const runExec = deps.execCmd ?? execCmd;

  if (await hasFile(localUnison)) {
    const verRes = await runExec(localUnison, ['-version']).catch(() => ({
      exitCode: 1,
      stdout: '',
      stderr: '',
    }));
    if (verRes.exitCode === 0 && parseUnisonVersion(verRes.stdout) === UNISON_VERSION) {
      return localUnison;
    }
  }

  const res = await ensureUnisonBinary(deps);
  if (res.status === 'installed' || res.status === 'already-installed') {
    return localUnison;
  }

  return 'unison';
}
