import { describe, it, expect } from 'vitest';
import { generateResticExcludes, toResticExcludeArgs } from '../excludes.js';

describe('excludes', () => {
  it('includes gemini-specific excludes when target is gemini', () => {
    const patterns = generateResticExcludes('gemini');
    expect(patterns).toContain('node_modules');
    expect(patterns).toContain('antigravity/cache');
    expect(patterns).toContain('*.db-wal');
    expect(patterns).toContain('config/skills/**/.git');
    expect(patterns).toContain('config/skills-disabled');
  });

  it('omits gemini-specific excludes when target is project', () => {
    const patterns = generateResticExcludes('project', ['  custom-dir  ', '# comment']);
    expect(patterns).toContain('node_modules');
    expect(patterns).toContain('custom-dir');
    expect(patterns).not.toContain('antigravity/cache');
    expect(patterns).not.toContain('# comment');
  });

  it('converts patterns to --exclude args array', () => {
    const args = toResticExcludeArgs(['node_modules', 'dist']);
    expect(args).toEqual(['--exclude', 'node_modules', '--exclude', 'dist']);
  });
});
