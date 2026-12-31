import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { R2BucketCredentials } from '@remote-agy/core';
import { getRagyDir } from './config.js';
import { execCmd } from './exec.js';
import { resticBackup, resticListSnapshots, resticRestore } from './restic.js';

export const VM_PACKAGES_TAG = 'vm-packages';

const SAFE_APT_PKG_RE = /^[a-z0-9][a-z0-9+._-]*$/i;
const SAFE_NPM_PKG_RE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(@[a-z0-9._-]+)?$/i;
const IGNORED_GLOBAL_NPM_PACKAGES = new Set(['npm', 'corepack', '@remote-agy/agent']);

export interface VmPackagesManifest {
  version: 1;
  apt: string[];
  pinnedApt: string[];
  removedApt: string[];
  npmGlobal: string[];
  updatedAt: string;
}

export function getVmPackagesDir(ragyDir: string = getRagyDir()): string {
  return path.join(ragyDir, 'vm-packages');
}

export function getVmPackagesManifestPath(ragyDir: string = getRagyDir()): string {
  return path.join(getVmPackagesDir(ragyDir), 'manifest.json');
}

export function getVmPostProvisionScriptPath(ragyDir: string = getRagyDir()): string {
  return path.join(getVmPackagesDir(ragyDir), 'post-provision.sh');
}

export function getBaseAptPackagesPath(ragyDir: string = getRagyDir()): string {
  return path.join(ragyDir, 'base-apt-packages.txt');
}

export function getAppliedPostProvisionHashPath(ragyDir: string = getRagyDir()): string {
  return path.join(ragyDir, 'vm-packages-applied.sha256');
}

export function isValidAptPackageName(name: string): boolean {
  return SAFE_APT_PKG_RE.test(name);
}

export function isValidNpmPackageName(name: string): boolean {
  return SAFE_NPM_PKG_RE.test(name);
}

export function sanitizePackageList(names: string[], validator: (n: string) => boolean): string[] {
  const out = new Set<string>();
  for (const raw of names) {
    const trimmed = raw.trim();
    if (trimmed && validator(trimmed)) {
      out.add(trimmed);
    }
  }
  return Array.from(out).sort();
}

/**
 * Computes the effective list of custom apt packages to sync:
 * `(manual - baseline - removed) U pinned`, sorted and deduplicated.
 */
export function computeCustomAptPackages(params: {
  manual: string[];
  baseline: string[];
  pinned?: string[];
  removed?: string[];
}): string[] {
  const baselineSet = new Set(params.baseline);
  const removedSet = new Set(params.removed ?? []);
  const result = new Set<string>();

  for (const pkg of params.manual) {
    if (!isValidAptPackageName(pkg)) continue;
    if (!baselineSet.has(pkg) && !removedSet.has(pkg)) {
      result.add(pkg);
    }
  }
  for (const pkg of params.pinned ?? []) {
    if (isValidAptPackageName(pkg) && !removedSet.has(pkg)) {
      result.add(pkg);
    }
  }

  return Array.from(result).sort();
}

export function emptyManifest(): VmPackagesManifest {
  return {
    version: 1,
    apt: [],
    pinnedApt: [],
    removedApt: [],
    npmGlobal: [],
    updatedAt: new Date(0).toISOString(),
  };
}

export async function readVmPackagesManifest(
  ragyDir: string = getRagyDir()
): Promise<VmPackagesManifest> {
  try {
    const raw = await fs.readFile(getVmPackagesManifestPath(ragyDir), 'utf8');
    const parsed = JSON.parse(raw) as Partial<VmPackagesManifest>;
    return {
      version: 1,
      apt: sanitizePackageList(Array.isArray(parsed.apt) ? parsed.apt : [], isValidAptPackageName),
      pinnedApt: sanitizePackageList(
        Array.isArray(parsed.pinnedApt) ? parsed.pinnedApt : [],
        isValidAptPackageName
      ),
      removedApt: sanitizePackageList(
        Array.isArray(parsed.removedApt) ? parsed.removedApt : [],
        isValidAptPackageName
      ),
      npmGlobal: sanitizePackageList(
        Array.isArray(parsed.npmGlobal) ? parsed.npmGlobal : [],
        isValidNpmPackageName
      ),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return emptyManifest();
  }
}

export async function writeVmPackagesManifest(
  manifest: VmPackagesManifest,
  ragyDir: string = getRagyDir()
): Promise<void> {
  const dir = getVmPackagesDir(ragyDir);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    getVmPackagesManifestPath(ragyDir),
    JSON.stringify(manifest, null, 2) + '\n',
    'utf8'
  );
}

export async function readBaseAptPackages(ragyDir: string = getRagyDir()): Promise<string[]> {
  try {
    const raw = await fs.readFile(getBaseAptPackagesPath(ragyDir), 'utf8');
    return sanitizePackageList(raw.split(/\r?\n/), isValidAptPackageName);
  } catch {
    return [];
  }
}

export async function detectManualAptPackages(signal?: AbortSignal): Promise<string[] | null> {
  const res = await execCmd('apt-mark', ['showmanual'], { signal }).catch(() => null);
  if (!res || res.exitCode !== 0) return null;
  return sanitizePackageList(res.stdout.split(/\r?\n/), isValidAptPackageName);
}

export async function detectGlobalNpmPackages(signal?: AbortSignal): Promise<string[] | null> {
  const res = await execCmd('npm', ['list', '-g', '--depth=0', '--json'], { signal }).catch(
    () => null
  );
  if (!res || !res.stdout.trim()) return null;
  try {
    const parsed = JSON.parse(res.stdout) as { dependencies?: Record<string, unknown> };
    const names = Object.keys(parsed.dependencies ?? {}).filter(
      (n) => !IGNORED_GLOBAL_NPM_PACKAGES.has(n)
    );
    return sanitizePackageList(names, isValidNpmPackageName);
  } catch {
    return null;
  }
}

/**
 * Refreshes ~/.ragy/vm-packages/manifest.json on the VM by diffing current
 * manually-installed apt packages against ~/.ragy/base-apt-packages.txt and
 * capturing global npm packages.
 */
export async function refreshVmPackagesManifest(
  ragyDir: string = getRagyDir(),
  signal?: AbortSignal
): Promise<VmPackagesManifest> {
  const existing = await readVmPackagesManifest(ragyDir);
  const baseline = await readBaseAptPackages(ragyDir);
  const manual = await detectManualAptPackages(signal);
  const npmGlobal = await detectGlobalNpmPackages(signal);

  const nextApt =
    manual !== null
      ? computeCustomAptPackages({
          manual,
          baseline,
          pinned: existing.pinnedApt,
          removed: existing.removedApt,
        })
      : existing.apt;

  const nextNpm =
    npmGlobal !== null
      ? sanitizePackageList([...existing.npmGlobal, ...npmGlobal], isValidNpmPackageName)
      : existing.npmGlobal;

  const updated: VmPackagesManifest = {
    version: 1,
    apt: nextApt,
    pinnedApt: existing.pinnedApt,
    removedApt: existing.removedApt,
    npmGlobal: nextNpm,
    updatedAt: new Date().toISOString(),
  };
  await writeVmPackagesManifest(updated, ragyDir);
  return updated;
}

export async function filterMissingAptPackages(
  packages: string[],
  signal?: AbortSignal
): Promise<string[]> {
  if (packages.length === 0) return [];
  const res = await execCmd(
    'dpkg-query',
    ['-W', '-f=${db:Status-Abbrev}\t${Package}\n', ...packages],
    { signal }
  ).catch(() => null);
  if (!res) return packages;

  const installed = new Set<string>();
  for (const line of res.stdout.split(/\r?\n/)) {
    const [status, pkg] = line.split('\t');
    if (status && status.startsWith('ii') && pkg) {
      installed.add(pkg.trim());
    }
  }
  return packages.filter((p) => !installed.has(p));
}

async function runWithOptionalSudo(
  cmd: string,
  args: string[],
  opts: {
    env?: Record<string, string>;
    signal?: AbortSignal;
    onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
  }
) {
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (isRoot) {
    return execCmd(cmd, args, opts);
  }
  return execCmd('sudo', ['-n', cmd, ...args], opts);
}

export async function pushVmPackages(params: {
  bucket: R2BucketCredentials;
  resticPassword: string;
  ragyDir?: string;
  dryRun?: boolean;
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
  signal?: AbortSignal;
}): Promise<void> {
  const ragyDir = params.ragyDir ?? getRagyDir();
  const pkgDir = getVmPackagesDir(ragyDir);
  await fs.mkdir(pkgDir, { recursive: true });

  if (!params.dryRun) {
    const manifest = await refreshVmPackagesManifest(ragyDir, params.signal);
    params.onLine?.(
      'system',
      `[pkg] Tracked custom VM packages: ${manifest.apt.length} apt, ${manifest.npmGlobal.length} npm-global.`
    );
  }

  await resticBackup({
    bucket: params.bucket,
    resticPassword: params.resticPassword,
    sourcePath: pkgDir,
    tags: [VM_PACKAGES_TAG],
    dryRun: params.dryRun,
    onLine: params.onLine,
    signal: params.signal,
  });
}

export async function applyVmPackagesManifest(params: {
  ragyDir?: string;
  dryRun?: boolean;
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
  signal?: AbortSignal;
}): Promise<void> {
  const ragyDir = params.ragyDir ?? getRagyDir();
  const manifest = await readVmPackagesManifest(ragyDir);

  if (manifest.apt.length > 0) {
    const missingApt = await filterMissingAptPackages(manifest.apt, params.signal);
    if (missingApt.length > 0) {
      params.onLine?.('system', `[pkg] Installing missing apt packages: ${missingApt.join(', ')}...`);
      if (!params.dryRun) {
        const env = { DEBIAN_FRONTEND: 'noninteractive' };
        const upd = await runWithOptionalSudo('apt-get', ['update', '-qq'], {
          env,
          signal: params.signal,
          onLine: params.onLine,
        });
        if (upd.exitCode !== 0) {
          params.onLine?.('stderr', `[pkg] Warning: apt-get update exited with ${upd.exitCode}.`);
        }
        const inst = await runWithOptionalSudo(
          'apt-get',
          ['install', '-y', '-qq', ...missingApt],
          { env, signal: params.signal, onLine: params.onLine }
        );
        if (inst.exitCode !== 0) {
          params.onLine?.(
            'stderr',
            `[pkg] Warning: Failed to install some apt packages (${missingApt.join(', ')}).`
          );
        } else {
          params.onLine?.('system', `[pkg] Installed apt packages: ${missingApt.join(', ')}.`);
        }
      }
    }
  }

  if (manifest.npmGlobal.length > 0) {
    const installedNpm = new Set((await detectGlobalNpmPackages(params.signal)) ?? []);
    const missingNpm = manifest.npmGlobal.filter((p) => !installedNpm.has(p));
    if (missingNpm.length > 0) {
      params.onLine?.(
        'system',
        `[pkg] Installing missing global npm packages: ${missingNpm.join(', ')}...`
      );
      if (!params.dryRun) {
        const res = await execCmd('npm', ['install', '-g', ...missingNpm], {
          signal: params.signal,
          onLine: params.onLine,
        });
        if (res.exitCode !== 0) {
          params.onLine?.(
            'stderr',
            `[pkg] Warning: Failed to install some global npm packages (${missingNpm.join(', ')}).`
          );
        }
      }
    }
  }

  const postScriptPath = getVmPostProvisionScriptPath(ragyDir);
  let scriptContent: string | null = null;
  try {
    scriptContent = await fs.readFile(postScriptPath, 'utf8');
  } catch {
    scriptContent = null;
  }

  if (scriptContent && scriptContent.trim().length > 0) {
    const hash = createHash('sha256').update(scriptContent).digest('hex');
    const hashPath = getAppliedPostProvisionHashPath(ragyDir);
    let appliedHash = '';
    try {
      appliedHash = (await fs.readFile(hashPath, 'utf8')).trim();
    } catch {
      appliedHash = '';
    }
    if (hash !== appliedHash) {
      params.onLine?.('system', '[pkg] Running ~/.ragy/vm-packages/post-provision.sh...');
      if (!params.dryRun) {
        await fs.chmod(postScriptPath, 0o700).catch(() => {});
        const res = await execCmd('bash', [postScriptPath], {
          signal: params.signal,
          onLine: params.onLine,
        });
        if (res.exitCode === 0) {
          await fs.writeFile(hashPath, hash + '\n', 'utf8');
          params.onLine?.('system', '[pkg] post-provision.sh completed.');
        } else {
          params.onLine?.(
            'stderr',
            `[pkg] Warning: post-provision.sh exited with ${res.exitCode}.`
          );
        }
      }
    }
  }
}

export async function pullVmPackages(params: {
  bucket: R2BucketCredentials;
  resticPassword: string;
  ragyDir?: string;
  dryRun?: boolean;
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
  signal?: AbortSignal;
}): Promise<void> {
  const ragyDir = params.ragyDir ?? getRagyDir();
  const pkgDir = getVmPackagesDir(ragyDir);
  await fs.mkdir(pkgDir, { recursive: true });

  const snapshots = await resticListSnapshots(params.bucket, params.resticPassword);
  const hasSnapshot = snapshots.some((s) => s.tags.includes(VM_PACKAGES_TAG));
  if (!hasSnapshot) {
    params.onLine?.('system', '[pkg] No vm-packages snapshot in R2 yet; skipping.');
    return;
  }

  if (params.dryRun) {
    params.onLine?.('system', '[pkg] Dry-run: would restore vm-packages snapshot from R2.');
    return;
  }

  await resticRestore({
    bucket: params.bucket,
    resticPassword: params.resticPassword,
    targetDir: pkgDir,
    tags: [VM_PACKAGES_TAG],
    onLine: params.onLine,
    signal: params.signal,
  });

  await applyVmPackagesManifest({
    ragyDir,
    dryRun: params.dryRun,
    onLine: params.onLine,
    signal: params.signal,
  });
}

export function buildCaptureAptBaselineScript(): string {
  return [
    'mkdir -p "$HOME/.ragy"',
    'if [ ! -f "$HOME/.ragy/base-apt-packages.txt" ] && command -v apt-mark >/dev/null 2>&1; then',
    '  apt-mark showmanual | sort -u > "$HOME/.ragy/base-apt-packages.txt"',
    'fi',
  ].join('\n');
}
