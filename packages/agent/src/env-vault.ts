import fs from 'node:fs/promises';
import path from 'node:path';
import {
  decryptString,
  EncryptedEnvelope,
  encryptString,
  EnvEntry,
  EnvFileBlobMetadata,
  Project,
  RagyError,
  sha256Hex,
} from '@remote-agy/core';
import { atomicWriteFile } from './config.js';

export const DEFAULT_ENV_FILENAMES = [
  '.env',
  '.env.local',
  '.env.development',
  '.env.production',
] as const;

export async function discoverEnvFiles(projectDir: string, extraFiles: readonly string[] = []): Promise<string[]> {
  const candidates = new Set<string>([...DEFAULT_ENV_FILENAMES, ...extraFiles]);
  const found: string[] = [];
  for (const name of candidates) {
    try {
      const st = await fs.stat(path.join(projectDir, name));
      if (st.isFile()) found.push(name);
    } catch {
      // Ignore missing
    }
  }
  return found;
}

export function parseEnvContent(content: string): EnvEntry[] {
  const entries: EnvEntry[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    entries.push({ key, value: val });
  }
  return entries;
}

export interface EnvDiffItem {
  key: string;
  status: 'added' | 'removed' | 'changed' | 'unchanged';
  localValue?: string;
  vaultValue?: string;
}

export function diffEnvContent(localRaw: string, vaultRaw: string): EnvDiffItem[] {
  const localMap = new Map(parseEnvContent(localRaw).map((e) => [e.key, e.value]));
  const vaultMap = new Map(parseEnvContent(vaultRaw).map((e) => [e.key, e.value]));
  const allKeys = new Set([...localMap.keys(), ...vaultMap.keys()]);
  const diffs: EnvDiffItem[] = [];

  for (const key of Array.from(allKeys).sort()) {
    const lv = localMap.get(key);
    const vv = vaultMap.get(key);
    if (lv !== undefined && vv === undefined) {
      diffs.push({ key, status: 'added', localValue: lv });
    } else if (lv === undefined && vv !== undefined) {
      diffs.push({ key, status: 'removed', vaultValue: vv });
    } else if (lv !== vv) {
      diffs.push({ key, status: 'changed', localValue: lv, vaultValue: vv });
    } else {
      diffs.push({ key, status: 'unchanged', localValue: lv, vaultValue: vv });
    }
  }
  return diffs;
}

export async function sealEnvFile(params: {
  projectId: string;
  projectDir: string;
  filename: string;
  vaultMasterKey: string;
  deviceId: string;
}): Promise<EnvFileBlobMetadata> {
  if (!params.vaultMasterKey) {
    throw new RagyError({
      code: 'ERR_CRYPTO_FAILED',
      message: 'Vault Master Key is not set.',
      remediation: 'Set your Vault Master Key via `ragy init` or in ~/.ragy/config.json.',
    });
  }
  const fullPath = path.join(params.projectDir, params.filename);
  const content = await fs.readFile(fullPath, 'utf8');
  const sha256 = await sha256Hex(content);
  const envelope = await encryptString(content, params.vaultMasterKey);

  return {
    projectId: params.projectId,
    filename: params.filename,
    sha256,
    updatedAt: new Date().toISOString(),
    updatedByDeviceId: params.deviceId,
    ciphertext: JSON.stringify(envelope),
  };
}

export async function unsealEnvBlob(
  blob: EnvFileBlobMetadata,
  vaultMasterKey: string
): Promise<string> {
  const envelope = JSON.parse(blob.ciphertext) as EncryptedEnvelope;
  return decryptString(envelope, vaultMasterKey);
}

export async function writeRestoredEnvFile(
  projectDir: string,
  filename: string,
  plaintext: string
): Promise<void> {
  const safeName = path.basename(filename);
  const target = path.join(projectDir, safeName);
  await atomicWriteFile(target, plaintext, 0o600);
}

/**
 * Merges two `.env` file contents: `primaryRaw` values win on conflicting keys,
 * while keys present only in `secondaryRaw` are appended so neither side loses keys.
 */
export function mergeEnvContent(primaryRaw: string, secondaryRaw: string): { merged: string; addedFromSecondary: number } {
  const primaryEntries = parseEnvContent(primaryRaw);
  const secondaryEntries = parseEnvContent(secondaryRaw);
  const primaryKeys = new Set(primaryEntries.map((e) => e.key));
  const missingEntries = secondaryEntries.filter((e) => !primaryKeys.has(e.key));
  if (missingEntries.length === 0) {
    return { merged: primaryRaw, addedFromSecondary: 0 };
  }
  const base = primaryRaw.endsWith('\n') || primaryRaw.length === 0 ? primaryRaw : `${primaryRaw}\n`;
  const extra = missingEntries
    .map((e) => {
      const needsQuotes = /[\s#'"]/.test(e.value);
      const val = needsQuotes ? `"${e.value.replace(/"/g, '\\"')}"` : e.value;
      return `${e.key}=${val}`;
    })
    .join('\n');
  return { merged: `${base}${extra}\n`, addedFromSecondary: missingEntries.length };
}

export async function syncProjectEnvFiles(params: {
  project: Project;
  projectDir: string;
  direction: 'push' | 'pull' | 'sync';
  role?: 'client' | 'vm';
  workerUrl: string;
  deviceToken: string;
  deviceId: string;
  vaultMasterKey: string;
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
}): Promise<void> {
  const { project, projectDir, direction, role, workerUrl, deviceToken, deviceId, vaultMasterKey, onLine } = params;
  const baseUrl = workerUrl.replace(/\/$/, '');

  const putBlob = async (filename: string, contentOverride?: string) => {
    const content = contentOverride ?? (await fs.readFile(path.join(projectDir, filename), 'utf8'));
    const sha256 = await sha256Hex(content);
    const envelope = await encryptString(content, vaultMasterKey);
    const blob: EnvFileBlobMetadata = {
      projectId: project.id,
      filename,
      sha256,
      updatedAt: new Date().toISOString(),
      updatedByDeviceId: deviceId,
      ciphertext: JSON.stringify(envelope),
    };
    const res = await fetch(`${baseUrl}/api/env/${project.id}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${deviceToken}`,
      },
      body: JSON.stringify(blob),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} pushing ${filename}`);
    }
  };

  if (direction === 'push') {
    const files = await discoverEnvFiles(projectDir, project.envFiles);
    for (const fn of files) {
      await putBlob(fn);
    }
    return;
  }

  const envRes = await fetch(`${baseUrl}/api/env/${project.id}`, {
    headers: { Authorization: `Bearer ${deviceToken}` },
  });
  const vaultBlobs = envRes.ok
    ? ((await envRes.json()) as { blobs: EnvFileBlobMetadata[] }).blobs ?? []
    : [];
  const vaultByName = new Map(vaultBlobs.map((b) => [path.basename(b.filename), b]));

  if (direction === 'pull') {
    for (const b of vaultBlobs) {
      const plain = await unsealEnvBlob(b, vaultMasterKey);
      await writeRestoredEnvFile(projectDir, b.filename, plain);
    }
    return;
  }

  // direction === 'sync': bidirectional timestamp + key-preserving merge
  const localFiles = await discoverEnvFiles(projectDir, project.envFiles);
  const localSet = new Set(localFiles.map((f) => path.basename(f)));
  const allNames = new Set([...localSet, ...vaultByName.keys()]);

  for (const name of allNames) {
    const hasLocal = localSet.has(name);
    const blob = vaultByName.get(name);

    if (hasLocal && !blob) {
      await putBlob(name);
      onLine?.('system', `[env] Pushed local-only '${name}' for '${project.name}' to Vault.`);
      continue;
    }
    if (!hasLocal && blob) {
      const plain = await unsealEnvBlob(blob, vaultMasterKey);
      await writeRestoredEnvFile(projectDir, name, plain);
      onLine?.('system', `[env] Pulled '${name}' for '${project.name}' from Vault.`);
      continue;
    }
    if (!hasLocal || !blob) continue;

    const fullPath = path.join(projectDir, name);
    const [localRaw, st, vaultPlain] = await Promise.all([
      fs.readFile(fullPath, 'utf8'),
      fs.stat(fullPath),
      unsealEnvBlob(blob, vaultMasterKey),
    ]);
    const localSha = await sha256Hex(localRaw);
    if (localSha === blob.sha256) continue;

    const vaultTime = Date.parse(blob.updatedAt) || 0;
    const localNewer = st.mtimeMs > vaultTime + 2000 || (Math.abs(st.mtimeMs - vaultTime) <= 2000 && role === 'vm');

    if (localNewer) {
      const { merged, addedFromSecondary } = mergeEnvContent(localRaw, vaultPlain);
      if (addedFromSecondary > 0) {
        await writeRestoredEnvFile(projectDir, name, merged);
      }
      await putBlob(name, merged);
      onLine?.('system', `[env] Synced '${name}' for '${project.name}' (local -> Vault, merged ${addedFromSecondary} vault key(s)).`);
    } else {
      const { merged, addedFromSecondary } = mergeEnvContent(vaultPlain, localRaw);
      await writeRestoredEnvFile(projectDir, name, merged);
      if (addedFromSecondary > 0) {
        await putBlob(name, merged);
      }
      onLine?.('system', `[env] Synced '${name}' for '${project.name}' (Vault -> local, preserved ${addedFromSecondary} local key(s)).`);
    }
  }
}
