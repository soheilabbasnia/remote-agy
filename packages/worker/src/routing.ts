import type { R2BucketPublic } from '@remote-agy/core';

const BYTES_PER_GB = 1024 * 1024 * 1024;

export function resolveR2Endpoint(accountId?: string, explicitEndpoint?: string): string {
  if (explicitEndpoint?.trim()) return explicitEndpoint.trim().replace(/\/$/, '');
  if (accountId?.trim()) return `https://${accountId.trim()}.r2.cloudflarestorage.com`;
  throw new Error('Either accountId or endpoint is required');
}

export function bucketUsagePct(bucket: Pick<R2BucketPublic, 'usedBytes' | 'quotaLimitGB'>): number {
  const limitBytes = bucket.quotaLimitGB * BYTES_PER_GB;
  if (limitBytes <= 0) return 100;
  return Math.min(100, (bucket.usedBytes / limitBytes) * 100);
}

export interface BucketSelectionResult {
  bucket: R2BucketPublic;
  overflowed: boolean;
  reason: string;
}

export function selectBucketForNewProject(buckets: readonly R2BucketPublic[]): BucketSelectionResult | null {
  if (buckets.length === 0) return null;

  const sorted = [...buckets].sort((a, b) => {
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    return a.priority - b.priority;
  });

  const primary = sorted[0]!;
  const primaryPct = bucketUsagePct(primary);
  if (primaryPct < primary.softThresholdPct) {
    return {
      bucket: primary,
      overflowed: false,
      reason: `Primary bucket '${primary.label}' is at ${primaryPct.toFixed(1)}% (< ${primary.softThresholdPct}%).`,
    };
  }

  for (let i = 1; i < sorted.length; i++) {
    const candidate = sorted[i]!;
    const pct = bucketUsagePct(candidate);
    if (pct < candidate.softThresholdPct) {
      return {
        bucket: candidate,
        overflowed: true,
        reason: `Primary bucket '${primary.label}' reached ${primaryPct.toFixed(1)}%. Auto-overflowed to '${candidate.label}' (${pct.toFixed(1)}%).`,
      };
    }
  }

  // Fallback: pick the bucket with the most free bytes
  const byFreeSpace = [...sorted].sort((a, b) => {
    const freeA = a.quotaLimitGB * BYTES_PER_GB - a.usedBytes;
    const freeB = b.quotaLimitGB * BYTES_PER_GB - b.usedBytes;
    return freeB - freeA;
  });

  const best = byFreeSpace[0]!;
  return {
    bucket: best,
    overflowed: best.id !== primary.id,
    reason: `All buckets above soft threshold; selected '${best.label}' with most remaining space.`,
  };
}
