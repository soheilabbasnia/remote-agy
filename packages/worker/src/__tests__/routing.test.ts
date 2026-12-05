import { describe, it, expect } from 'vitest';
import { selectBucketForNewProject, resolveR2Endpoint } from '../routing.js';
import type { R2BucketPublic } from '@remote-agy/core';

const makeBucket = (overrides: Partial<R2BucketPublic>): R2BucketPublic => ({
  id: 'b1',
  label: 'Primary',
  accountId: 'acc1',
  endpoint: 'https://acc1.r2.cloudflarestorage.com',
  bucketName: 'ragy-1',
  quotaLimitGB: 10,
  usedBytes: 0,
  priority: 0,
  isPrimary: true,
  softThresholdPct: 85,
  retentionPolicy: { keepLast: 10, keepDaily: 7, keepWeekly: 4 },
  createdAt: new Date().toISOString(),
  ...overrides,
});

describe('R2 auto-overflow routing', () => {
  it('resolves default Cloudflare R2 S3 endpoint', () => {
    expect(resolveR2Endpoint('abc123')).toBe('https://abc123.r2.cloudflarestorage.com');
  });

  it('selects primary bucket when under soft threshold', () => {
    const primary = makeBucket({ id: 'b1', usedBytes: 2 * 1024 ** 3 });
    const overflow = makeBucket({ id: 'b2', label: 'Overflow', isPrimary: false, priority: 1 });
    const res = selectBucketForNewProject([overflow, primary]);
    expect(res?.bucket.id).toBe('b1');
    expect(res?.overflowed).toBe(false);
  });

  it('overflows to secondary bucket when primary exceeds 85%', () => {
    const primary = makeBucket({ id: 'b1', usedBytes: 9 * 1024 ** 3 }); // 90%
    const overflow = makeBucket({ id: 'b2', label: 'Overflow', isPrimary: false, priority: 1, usedBytes: 1 * 1024 ** 3 });
    const res = selectBucketForNewProject([primary, overflow]);
    expect(res?.bucket.id).toBe('b2');
    expect(res?.overflowed).toBe(true);
  });
});
