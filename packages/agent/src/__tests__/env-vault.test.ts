import { describe, it, expect } from 'vitest';
import { diffEnvContent, mergeEnvContent, parseEnvContent } from '../env-vault.js';

describe('env-vault', () => {
  it('parses .env entries and ignores comments', () => {
    const parsed = parseEnvContent('# comment\nPORT=3000\nAPI_KEY="abc"\n');
    expect(parsed).toEqual([
      { key: 'PORT', value: '3000' },
      { key: 'API_KEY', value: 'abc' },
    ]);
  });

  it('computes diff between local and vault .env contents', () => {
    const local = 'A=1\nB=2\nC=3\n';
    const vault = 'A=1\nB=99\nD=4\n';
    const diffs = diffEnvContent(local, vault);
    expect(diffs).toEqual([
      { key: 'A', status: 'unchanged', localValue: '1', vaultValue: '1' },
      { key: 'B', status: 'changed', localValue: '2', vaultValue: '99' },
      { key: 'C', status: 'added', localValue: '3' },
      { key: 'D', status: 'removed', vaultValue: '4' },
    ]);
  });

  it('merges .env contents without losing keys unique to either side', () => {
    const primary = 'A=1\nB=new\n';
    const secondary = 'A=old\nB=old\nC=only_secondary\n';
    const { merged, addedFromSecondary } = mergeEnvContent(primary, secondary);
    expect(addedFromSecondary).toBe(1);
    expect(parseEnvContent(merged)).toEqual([
      { key: 'A', value: '1' },
      { key: 'B', value: 'new' },
      { key: 'C', value: 'only_secondary' },
    ]);
  });
});
