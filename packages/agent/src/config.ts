import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DeviceIdentity,
  DeviceIdentitySchema,
  LocalConfig,
  LocalConfigSchema,
  RagyError,
  randomBytes,
  toHex,
} from '@remote-agy/core';

export function getRagyDir(): string {
  return process.env.RAGY_HOME || path.join(os.homedir(), '.ragy');
}

export function getConfigPath(): string {
  return path.join(getRagyDir(), 'config.json');
}

export function getDevicePath(): string {
  return path.join(getRagyDir(), 'device.json');
}

export function getSocketPath(): string {
  return path.join(getRagyDir(), 'daemon.sock');
}

export function getLocksDir(): string {
  return path.join(getRagyDir(), 'locks');
}

export async function ensureRagyDirs(): Promise<void> {
  const dir = getRagyDir();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.chmod(dir, 0o700).catch(() => {});
  await fs.mkdir(getLocksDir(), { recursive: true, mode: 0o700 });
}

/**
 * Atomic file write (temp-file + rename) with strict 0600 permissions for secrets.
 */
export async function atomicWriteFile(filePath: string, content: string, mode = 0o600): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.tmp-${path.basename(filePath)}-${toHex(randomBytes(6))}`);
  await fs.writeFile(tmpPath, content, { encoding: 'utf8', mode });
  await fs.chmod(tmpPath, mode);
  await fs.rename(tmpPath, filePath);
}

export async function readLocalConfig(): Promise<LocalConfig> {
  try {
    const raw = await fs.readFile(getConfigPath(), 'utf8');
    return LocalConfigSchema.parse(JSON.parse(raw));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return LocalConfigSchema.parse({});
    }
    throw err;
  }
}

export async function writeLocalConfig(config: LocalConfig): Promise<void> {
  await ensureRagyDirs();
  const validated = LocalConfigSchema.parse(config);
  await atomicWriteFile(getConfigPath(), JSON.stringify(validated, null, 2) + '\n', 0o600);
}

export async function readDeviceIdentity(): Promise<DeviceIdentity | null> {
  try {
    const raw = await fs.readFile(getDevicePath(), 'utf8');
    return DeviceIdentitySchema.parse(JSON.parse(raw));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export async function writeDeviceIdentity(identity: DeviceIdentity): Promise<void> {
  await ensureRagyDirs();
  const validated = DeviceIdentitySchema.parse(identity);
  await atomicWriteFile(getDevicePath(), JSON.stringify(validated, null, 2) + '\n', 0o600);
}

export async function withFileLock<T>(lockName: string, fn: () => Promise<T>): Promise<T> {
  await ensureRagyDirs();
  const safeName = lockName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const lockPath = path.join(getLocksDir(), `${safeName}.lock`);

  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(lockPath, 'wx', 0o600);
    await handle.writeFile(String(process.pid));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new RagyError({
        code: 'ERR_LOCK_CONTENTION',
        message: `Another operation holds lock '${safeName}'.`,
        remediation: `Wait for the active job to complete, or remove '${lockPath}' if the previous process crashed.`,
      });
    }
    throw err;
  } finally {
    await handle?.close().catch(() => {});
  }

  try {
    return await fn();
  } finally {
    await fs.unlink(lockPath).catch(() => {});
  }
}
