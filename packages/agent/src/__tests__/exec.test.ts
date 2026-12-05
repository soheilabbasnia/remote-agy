import { describe, it, expect } from 'vitest';
import { execCmd } from '../exec.js';

describe('execCmd', () => {
  it('passes arguments safely without shell interpolation', async () => {
    const res = await execCmd('node', ['-e', 'console.log(process.argv[1])', 'hello; rm -rf /']);
    expect(res.exitCode).toBe(0);
    expect(res.stdout.trim()).toBe('hello; rm -rf /');
  });

  it('throws ERR_DEPENDENCY_MISSING for unknown binary', async () => {
    await expect(execCmd('definitely-nonexistent-binary-xyz', [])).rejects.toThrow(/not found/i);
  });
});
