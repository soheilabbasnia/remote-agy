import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockExecCmd = vi.fn();

vi.mock('../exec.js', () => ({
  execCmd: (...args: unknown[]) => mockExecCmd(...args),
}));

import {
  applyVmPackagesManifest,
  buildCaptureAptBaselineScript,
  computeCustomAptPackages,
  getBaseAptPackagesPath,
  getVmPostProvisionScriptPath,
  isValidAptPackageName,
  isValidNpmPackageName,
  refreshVmPackagesManifest,
  writeVmPackagesManifest,
} from '../vm-packages.js';

describe('vm-packages', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ragy-vm-pkg-'));
    mockExecCmd.mockReset();
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('validates apt and npm package names safely', () => {
    expect(isValidAptPackageName('ffmpeg')).toBe(true);
    expect(isValidAptPackageName('php8.3-cli')).toBe(true);
    expect(isValidAptPackageName('g++')).toBe(true);
    expect(isValidAptPackageName('ffmpeg; rm -rf /')).toBe(false);
    expect(isValidAptPackageName('')).toBe(false);

    expect(isValidNpmPackageName('typescript')).toBe(true);
    expect(isValidNpmPackageName('@anthropic-ai/claude-code')).toBe(true);
    expect(isValidNpmPackageName('pkg@1.2.3')).toBe(true);
    expect(isValidNpmPackageName('bad pkg && id')).toBe(false);
  });

  it('computes custom apt packages by subtracting baseline and removed while keeping pinned', () => {
    const result = computeCustomAptPackages({
      manual: ['git', 'tmux', 'ffmpeg', 'php8.3-cli', 'curl', 'unwanted-pkg'],
      baseline: ['git', 'tmux', 'curl'],
      pinned: ['imagemagick'],
      removed: ['unwanted-pkg'],
    });
    expect(result).toEqual(['ffmpeg', 'imagemagick', 'php8.3-cli']);
  });

  it('refreshes manifest from apt-mark and npm list -g', async () => {
    await fs.writeFile(getBaseAptPackagesPath(tmpDir), 'git\ntmux\n', 'utf8');
    mockExecCmd.mockImplementation(async (cmd: string, args: string[]) => {
      if (cmd === 'apt-mark' && args[0] === 'showmanual') {
        return { exitCode: 0, stdout: 'git\ntmux\nffmpeg\nphp\n', stderr: '' };
      }
      if (cmd === 'npm' && args[0] === 'list') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            dependencies: {
              npm: { version: '10.0.0' },
              '@remote-agy/agent': { version: '0.1.0' },
              tsx: { version: '4.0.0' },
            },
          }),
          stderr: '',
        };
      }
      return { exitCode: 1, stdout: '', stderr: '' };
    });

    const manifest = await refreshVmPackagesManifest(tmpDir);
    expect(manifest.apt).toEqual(['ffmpeg', 'php']);
    expect(manifest.npmGlobal).toEqual(['tsx']);
  });

  it('installs only missing apt packages and runs post-provision.sh once per content hash', async () => {
    await writeVmPackagesManifest(
      {
        version: 1,
        apt: ['ffmpeg', 'php'],
        pinnedApt: ['ffmpeg', 'php'],
        removedApt: [],
        npmGlobal: [],
        updatedAt: new Date().toISOString(),
      },
      tmpDir
    );
    const scriptPath = getVmPostProvisionScriptPath(tmpDir);
    await fs.writeFile(scriptPath, '#!/usr/bin/env bash\necho custom-setup\n', 'utf8');

    const calls: Array<{ cmd: string; args: string[] }> = [];
    mockExecCmd.mockImplementation(async (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      if (cmd === 'dpkg-query') {
        // Pretend php is already installed, ffmpeg is missing
        return { exitCode: 1, stdout: 'ii \tphp\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });

    await applyVmPackagesManifest({ ragyDir: tmpDir });

    const aptInstallCall = calls.find(
      (c) => (c.cmd === 'sudo' && c.args.includes('install')) || (c.cmd === 'apt-get' && c.args.includes('install'))
    );
    expect(aptInstallCall).toBeDefined();
    expect(aptInstallCall?.args).toContain('ffmpeg');
    expect(aptInstallCall?.args).not.toContain('php');

    const bashCallsFirst = calls.filter((c) => c.cmd === 'bash');
    expect(bashCallsFirst).toHaveLength(1);

    // Second run with same hash should NOT re-run post-provision.sh
    calls.length = 0;
    await applyVmPackagesManifest({ ragyDir: tmpDir });
    const bashCallsSecond = calls.filter((c) => c.cmd === 'bash');
    expect(bashCallsSecond).toHaveLength(0);
  });

  it('builds baseline capture script', () => {
    const script = buildCaptureAptBaselineScript();
    expect(script).toContain('base-apt-packages.txt');
    expect(script).toContain('apt-mark showmanual');
  });
});
