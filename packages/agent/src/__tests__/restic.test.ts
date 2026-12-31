import { describe, expect, it, vi } from 'vitest';
import { R2BucketCredentials } from '@remote-agy/core';

const mockExecCmd = vi.fn();

vi.mock('../exec.js', () => ({
  execCmd: (...args: unknown[]) => mockExecCmd(...args),
}));

import { resticBackup } from '../restic.js';

const dummyBucket: R2BucketCredentials = {
  id: 'b1',
  createdAt: new Date().toISOString(),
  label: 'test-bucket',
  accountId: 'acc',
  endpoint: '',
  bucketName: 'test-bucket',
  accessKeyId: 'ak',
  secretAccessKey: 'sk',
  quotaLimitGB: 10,
  priority: 0,
  isPrimary: true,
  softThresholdPct: 80,
  usedBytes: 0,
  retentionPolicy: { keepLast: 10, keepDaily: 7, keepWeekly: 4 },
};

describe('resticBackup', () => {
  it('skips cleanly when restic reports snapshot is empty', async () => {
    mockExecCmd
      .mockResolvedValueOnce({ exitCode: 0, stdout: '', stderr: '' }) // restic cat config
      .mockResolvedValueOnce({
        exitCode: 1,
        stdout: 'no parent snapshot found, will read all files',
        stderr: 'Fatal: unable to save snapshot: snapshot is empty',
      });

    const lines: Array<{ stream: string; line: string }> = [];
    await expect(
      resticBackup({
        bucket: dummyBucket,
        resticPassword: 'pw',
        sourcePath: '/tmp/empty-proj',
        onLine: (stream, line) => lines.push({ stream, line }),
      })
    ).resolves.toBeUndefined();

    expect(lines.some((l) => l.line.includes('snapshot is empty'))).toBe(true);
  });

  it('throws ERR_RESTIC_FAILED on non-empty backup errors', async () => {
    mockExecCmd
      .mockResolvedValueOnce({ exitCode: 0, stdout: '', stderr: '' }) // restic cat config
      .mockResolvedValueOnce({
        exitCode: 1,
        stdout: '',
        stderr: 'Fatal: Access Denied',
      });

    await expect(
      resticBackup({
        bucket: dummyBucket,
        resticPassword: 'pw',
        sourcePath: '/tmp/fail-proj',
      })
    ).rejects.toThrow(/restic backup failed/);
  });
});
