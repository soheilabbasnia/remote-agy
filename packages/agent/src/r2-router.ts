import fs from 'node:fs/promises';
import path from 'node:path';
import { R2BucketCredentials, RagyError } from '@remote-agy/core';

export function resolveBucket(
  buckets: readonly R2BucketCredentials[],
  bucketId?: string
): R2BucketCredentials {
  if (buckets.length === 0) {
    throw new RagyError({
      code: 'ERR_R2_CONNECTION',
      message: 'No Cloudflare R2 buckets configured.',
      remediation: 'Add a primary R2 bucket in the Web UI or via `ragy storage add`.',
    });
  }
  if (bucketId) {
    const found = buckets.find((b) => b.id === bucketId);
    if (found) return found;
  }
  return buckets.find((b) => b.isPrimary) ?? buckets[0]!;
}

export interface LargeFileFinding {
  path: string;
  sizeBytes: number;
  sizeMB: number;
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', 'venv', 'dist', 'build', '.next', '.cache']);

export async function scanLargeFiles(
  rootDir: string,
  thresholdMB = 100
): Promise<LargeFileFinding[]> {
  const thresholdBytes = thresholdMB * 1024 * 1024;
  const findings: LargeFileFinding[] = [];

  async function walk(dir: string) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        try {
          const st = await fs.stat(full);
          if (st.size > thresholdBytes) {
            findings.push({
              path: full,
              sizeBytes: st.size,
              sizeMB: Math.round((st.size / (1024 * 1024)) * 10) / 10,
            });
          }
        } catch {
          // Ignore unreadable files
        }
      }
    }
  }

  await walk(rootDir);
  return findings;
}
