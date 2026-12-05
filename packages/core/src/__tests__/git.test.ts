import { describe, it, expect } from 'vitest';
import { parseGitPorcelainZ } from '../git.js';

describe('parseGitPorcelainZ', () => {
  it('parses clean working tree', () => {
    const res = parseGitPorcelainZ('');
    expect(res.isDirty).toBe(false);
    expect(res.entries).toHaveLength(0);
  });

  it('handles spaces, unicode, renames, deletions, and untracked files', () => {
    const raw = [
      ' M src/my file with spaces.ts',
      'A  فایل-جدید.txt',
      'R  new name.ts\0old name.ts',
      ' D removed.js',
      '?? untracked dir/test.env',
      'UU conflict.ts',
      '',
    ].join('\0');

    const res = parseGitPorcelainZ(raw);
    expect(res.isDirty).toBe(true);
    expect(res.hasConflicts).toBe(true);
    expect(res.entries).toHaveLength(6);
    expect(res.entries[0]).toMatchObject({ kind: 'modified', path: 'src/my file with spaces.ts' });
    expect(res.entries[1]).toMatchObject({ kind: 'added', path: 'فایل-جدید.txt' });
    expect(res.entries[2]).toMatchObject({ kind: 'renamed', path: 'new name.ts', origPath: 'old name.ts' });
    expect(res.entries[3]).toMatchObject({ kind: 'deleted', path: 'removed.js' });
    expect(res.entries[4]).toMatchObject({ kind: 'untracked', path: 'untracked dir/test.env' });
    expect(res.entries[5]).toMatchObject({ kind: 'conflicted', path: 'conflict.ts' });
  });
});
