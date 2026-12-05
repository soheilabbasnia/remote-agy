import fs from 'node:fs/promises';
import path from 'node:path';
import {
  decryptString,
  EncryptedEnvelope,
  encryptString,
  EnvEntry,
  EnvFileBlobMetadata,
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
