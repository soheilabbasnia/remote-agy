import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { encryptJson } from '@remote-agy/core';
import { isAllowlistedAuthPath, restoreAgyProfileFromBundle, switchAgyProfile } from '../auth-vault.js';
import { writeLocalConfig } from '../config.js';

describe('auth-vault allowlist', () => {
  it('allows explicit agy/gemini auth paths', () => {
    expect(isAllowlistedAuthPath('.gemini/oauth_creds.json')).toBe(true);
    expect(isAllowlistedAuthPath('.gemini/antigravity/auth.json')).toBe(true);
    expect(isAllowlistedAuthPath('.gemini/antigravity-cli/antigravity-oauth-token')).toBe(true);
    expect(isAllowlistedAuthPath('.config/antigravity/credentials.json')).toBe(true);
    expect(isAllowlistedAuthPath('.config/antigravity/credential-user-scope')).toBe(true);
  });

  it('strictly blocks conversations, brain, skills, mcp, and settings', () => {
    expect(isAllowlistedAuthPath('.gemini/conversations/abc.json')).toBe(false);
    expect(isAllowlistedAuthPath('.gemini/brain/123/auth.json')).toBe(false);
    expect(isAllowlistedAuthPath('.gemini/config/skills/my-skill/auth.json')).toBe(false);
    expect(isAllowlistedAuthPath('.gemini/mcp_config.json')).toBe(false);
    expect(isAllowlistedAuthPath('.gemini/settings.json')).toBe(false);
  });

  it('restores only allowlisted paths from encrypted profile bundle', async () => {
    const tmpRagy = await fs.mkdtemp(path.join(os.tmpdir(), 'ragy-prof-test-'));
    const prevRagyHome = process.env.RAGY_HOME;
    process.env.RAGY_HOME = tmpRagy;
    try {
      const bundle = await encryptJson(
        {
          '.gemini/oauth_creds.json': '{"token":"ok"}',
          '.gemini/conversations/secret.json': '{"should":"be-ignored"}',
        },
        'master-key'
      );
      const prof = await restoreAgyProfileFromBundle('pro2', JSON.stringify(bundle), 'master-key');
      expect(prof.fileCount).toBe(1);
      const restored = await fs.readFile(path.join(tmpRagy, 'profiles', 'pro2', '.gemini/oauth_creds.json'), 'utf8');
      expect(restored).toBe('{"token":"ok"}');
      await expect(
        fs.access(path.join(tmpRagy, 'profiles', 'pro2', '.gemini/conversations/secret.json'))
      ).rejects.toThrow();
    } finally {
      if (prevRagyHome === undefined) delete process.env.RAGY_HOME;
      else process.env.RAGY_HOME = prevRagyHome;
      await fs.rm(tmpRagy, { recursive: true, force: true });
    }
  });

  it('auto-decrypts bundle.json during switchAgyProfile when fileCount is 0', async () => {
    const tmpRagy = await fs.mkdtemp(path.join(os.tmpdir(), 'ragy-switch-test-'));
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ragy-home-test-'));
    const prevRagyHome = process.env.RAGY_HOME;
    const prevHome = process.env.HOME;
    process.env.RAGY_HOME = tmpRagy;
    process.env.HOME = tmpHome;

    try {
      await writeLocalConfig({
        version: 2,
        vaultMasterKey: 'vm-master-key',
        largeFileThresholdMB: 100,
        cachedProjects: [],
        cachedBuckets: [],
        cachedVms: [],
      });
      const bundle = await encryptJson(
        { '.gemini/oauth_creds.json': '{"access_token":"xyz"}' },
        'vm-master-key'
      );
      const profDir = path.join(tmpRagy, 'profiles', 'pro_auto');
      await fs.mkdir(profDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(profDir, 'bundle.json'), JSON.stringify(bundle), 'utf8');

      await switchAgyProfile('pro_auto');
      const written = await fs.readFile(path.join(tmpHome, '.gemini', 'oauth_creds.json'), 'utf8');
      expect(written).toBe('{"access_token":"xyz"}');
    } finally {
      if (prevRagyHome === undefined) delete process.env.RAGY_HOME;
      else process.env.RAGY_HOME = prevRagyHome;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      await fs.rm(tmpRagy, { recursive: true, force: true });
      await fs.rm(tmpHome, { recursive: true, force: true });
    }
  });
});
