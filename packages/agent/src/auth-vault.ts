import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AgyAccountProfile,
  decryptJson,
  EncryptedEnvelope,
  encryptJson,
  ProfileNameSchema,
  RagyError,
} from '@remote-agy/core';
import { atomicWriteFile, getRagyDir, readLocalConfig } from './config.js';
import { commandExists, execCmd } from './exec.js';
import { syncAndPurgeGeminiTombstones } from './gemini-sync.js';

/**
 * Explicit allowlist of Antigravity / Gemini credential paths relative to $HOME.
 * NEVER uses wildcard deletion across ~/.gemini (protects skills, MCP configs, conversations, brain).
 */
export const AGY_AUTH_ALLOWLIST: readonly string[] = [
  '.gemini/oauth_creds.json',
  '.gemini/google_accounts.json',
  '.gemini/credentials.json',
  '.gemini/.credentials.json',
  '.gemini/antigravity/auth.json',
  '.gemini/antigravity/oauth_creds.json',
  '.gemini/antigravity/antigravity-oauth-token',
  '.gemini/antigravity-cli/auth.json',
  '.gemini/antigravity-cli/oauth_creds.json',
  '.gemini/antigravity-cli/antigravity-oauth-token',
  '.config/antigravity/auth.json',
  '.config/antigravity/credentials.json',
  '.config/antigravity/oauth.json',
  '.config/antigravity/session.json',
  '.config/antigravity/credential-user-scope',
];

const FORBIDDEN_PREFIXES = [
  '.gemini/conversations',
  '.gemini/brain',
  '.gemini/config/skills',
  '.gemini/skills',
  '.gemini/antigravity/conversations',
  '.gemini/antigravity/brain',
  '.gemini/antigravity-cli/conversations',
  '.gemini/antigravity-cli/brain',
];

export function isAllowlistedAuthPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  for (const forbidden of FORBIDDEN_PREFIXES) {
    if (normalized.startsWith(forbidden)) return false;
  }
  const base = path.basename(normalized);
  if (base.startsWith('mcp') || base.startsWith('settings')) return false;
  return AGY_AUTH_ALLOWLIST.includes(normalized);
}

function getProfilesDir(): string {
  return path.join(getRagyDir(), 'profiles');
}

function getActiveProfileFile(): string {
  return path.join(getProfilesDir(), '.active');
}

export async function getActiveProfileName(): Promise<string | undefined> {
  try {
    const val = (await fs.readFile(getActiveProfileFile(), 'utf8')).trim();
    return val || undefined;
  } catch {
    return undefined;
  }
}

export async function listAgyProfiles(): Promise<AgyAccountProfile[]> {
  const dir = getProfilesDir();
  const active = await getActiveProfileName();
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const profiles: AgyAccountProfile[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const profDir = path.join(dir, entry.name);
    const st = await fs.stat(profDir);
    let fileCount = 0;
    for (const rel of AGY_AUTH_ALLOWLIST) {
      try {
        await fs.access(path.join(profDir, rel));
        fileCount++;
      } catch {
        // missing
      }
    }
    profiles.push({
      name: entry.name,
      active: entry.name === active,
      updatedAt: st.mtime.toISOString(),
      fileCount,
    });
  }
  return profiles.sort((a, b) => a.name.localeCompare(b.name));
}

export async function saveAgyProfile(
  rawName: string,
  vaultMasterKey?: string
): Promise<{ profile: AgyAccountProfile; encryptedBundle?: string }> {
  const name = ProfileNameSchema.parse(rawName);
  const home = os.homedir();
  const profDir = path.join(getProfilesDir(), name);
  await fs.rm(profDir, { recursive: true, force: true });
  await fs.mkdir(profDir, { recursive: true, mode: 0o700 });

  const filesMap: Record<string, string> = {};
  let fileCount = 0;

  for (const rel of AGY_AUTH_ALLOWLIST) {
    if (!isAllowlistedAuthPath(rel)) continue;
    const src = path.join(home, rel);
    try {
      const content = await fs.readFile(src, 'utf8');
      const dest = path.join(profDir, rel);
      await atomicWriteFile(dest, content, 0o600);
      filesMap[rel] = content;
      fileCount++;
    } catch {
      // File not present
    }
  }

  await atomicWriteFile(getActiveProfileFile(), name + '\n', 0o600);

  let encryptedBundle: string | undefined;
  if (vaultMasterKey && fileCount > 0) {
    const env = await encryptJson(filesMap, vaultMasterKey);
    encryptedBundle = JSON.stringify(env);
  }

  return {
    profile: {
      name,
      active: true,
      updatedAt: new Date().toISOString(),
      fileCount,
    },
    encryptedBundle,
  };
}

export async function restoreAgyProfileFromBundle(
  rawName: string,
  encryptedBundle: string,
  vaultMasterKey: string
): Promise<AgyAccountProfile> {
  const name = ProfileNameSchema.parse(rawName);
  const envelope = JSON.parse(encryptedBundle) as EncryptedEnvelope;
  const filesMap = await decryptJson<Record<string, string>>(envelope, vaultMasterKey);
  const profDir = path.join(getProfilesDir(), name);
  await fs.rm(profDir, { recursive: true, force: true });
  await fs.mkdir(profDir, { recursive: true, mode: 0o700 });

  let fileCount = 0;
  for (const [rel, content] of Object.entries(filesMap)) {
    if (!isAllowlistedAuthPath(rel)) continue;
    await atomicWriteFile(path.join(profDir, rel), content, 0o600);
    fileCount++;
  }

  return {
    name,
    active: false,
    updatedAt: new Date().toISOString(),
    fileCount,
  };
}

export async function deleteAgyProfile(rawName: string): Promise<void> {
  const name = ProfileNameSchema.parse(rawName);
  const profDir = path.join(getProfilesDir(), name);
  await fs.rm(profDir, { recursive: true, force: true });
  const active = await getActiveProfileName();
  if (active === name) {
    await fs.rm(getActiveProfileFile(), { force: true }).catch(() => {});
  }
}

export async function clearAllowlistedAuthFiles(): Promise<void> {
  const home = os.homedir();
  for (const rel of AGY_AUTH_ALLOWLIST) {
    if (!isAllowlistedAuthPath(rel)) continue;
    await fs.rm(path.join(home, rel), { force: true }).catch(() => {});
  }
}

export async function restartAgyTmux(
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void
): Promise<void> {
  if (!(await commandExists('tmux'))) {
    onLine?.('system', '[tmux] tmux not installed on this machine; skipped agy session restart.');
    return;
  }
  const agyBin = path.join(os.homedir(), '.local', 'bin', 'agy');
  await execCmd('tmux', ['kill-session', '-t', 'agy']).catch(() => {});
  await execCmd('pkill', ['-x', 'agy']).catch(() => {});
  await new Promise((r) => setTimeout(r, 500));
  await syncAndPurgeGeminiTombstones(onLine).catch(() => {});
  const res = await execCmd('tmux', [
    'new-session',
    '-d',
    '-s',
    'agy',
    `while true; do "${agyBin}" --remote-control; sleep 3; done`,
  ]);
  if (res.exitCode === 0) {
    await new Promise((r) => setTimeout(r, 1000));
    const check = await execCmd('tmux', ['has-session', '-t', 'agy']);
    if (check.exitCode === 0) {
      onLine?.('system', "[tmux] Session 'agy' is alive and running agy --remote-control.");
    } else {
      onLine?.('stderr', "[tmux] Warning: session 'agy' exited immediately after start.");
    }
  } else {
    onLine?.('stderr', `[tmux] Warning: could not start tmux session 'agy': ${res.stderr.trim()}`);
  }
}

export async function switchAgyProfile(
  rawName: string,
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void
): Promise<void> {
  const name = ProfileNameSchema.parse(rawName);
  const profDir = path.join(getProfilesDir(), name);
  try {
    await fs.access(profDir);
  } catch {
    throw new RagyError({
      code: 'ERR_INVALID_INPUT',
      message: `Account profile '${name}' does not exist.`,
      remediation: `Run 'ragy account save ${name}' or 'ragy account add ${name}' first.`,
    });
  }

  const current = await getActiveProfileName();
  if (current && current !== name) {
    await saveAgyProfile(current).catch(() => {});
  }

  // If bundle.json exists and no allowlisted auth files are extracted yet, decrypt it first
  let extractedCount = 0;
  for (const rel of AGY_AUTH_ALLOWLIST) {
    try {
      await fs.access(path.join(profDir, rel));
      extractedCount++;
    } catch {
      // missing
    }
  }
  if (extractedCount === 0) {
    const bundlePath = path.join(profDir, 'bundle.json');
    let bundleRaw: string | undefined;
    try {
      bundleRaw = await fs.readFile(bundlePath, 'utf8');
    } catch {
      // no bundle.json
    }
    if (bundleRaw) {
      const cfg = await readLocalConfig();
      if (!cfg.vaultMasterKey) {
        throw new RagyError({
          code: 'ERR_CRYPTO_FAILED',
          message: `Profile '${name}' has an encrypted bundle.json, but vaultMasterKey is not configured.`,
          remediation: 'Set vaultMasterKey in ~/.ragy/config.json or via `ragy init`.',
        });
      }
      await restoreAgyProfileFromBundle(name, bundleRaw, cfg.vaultMasterKey);
      onLine?.('system', `[account] Decrypted profile bundle '${name}' from bundle.json.`);
    }
  }

  await clearAllowlistedAuthFiles();
  const home = os.homedir();
  for (const rel of AGY_AUTH_ALLOWLIST) {
    if (!isAllowlistedAuthPath(rel)) continue;
    const src = path.join(profDir, rel);
    try {
      const content = await fs.readFile(src, 'utf8');
      await atomicWriteFile(path.join(home, rel), content, 0o600);
    } catch {
      // File not in profile
    }
  }

  await atomicWriteFile(getActiveProfileFile(), name + '\n', 0o600);
  onLine?.('system', `[account] Switched active Antigravity profile to '${name}'.`);
  await restartAgyTmux(onLine);
}

export async function addAgyAccountInteractive(params: {
  name: string;
  onOAuthUrl?: (url: string) => void;
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
  signal?: AbortSignal;
}): Promise<AgyAccountProfile> {
  const name = ProfileNameSchema.parse(params.name);
  const current = await getActiveProfileName();
  if (current && current !== name) {
    await saveAgyProfile(current).catch(() => {});
  }

  await clearAllowlistedAuthFiles();
  const agyBin = path.join(os.homedir(), '.local', 'bin', 'agy');
  const urlRegex = /(https:\/\/[^\s"'<>]+)/g;
  let sawOAuthUrl = false;

  const runLoginArgs = async (args: string[]) =>
    execCmd(agyBin, args, {
      signal: params.signal,
      onLine: (stream, line) => {
        params.onLine?.(stream, line);
        const matches = line.match(urlRegex);
        if (matches && matches[0]) {
          sawOAuthUrl = true;
          params.onOAuthUrl?.(matches[0]);
        }
      },
    });

  const res = await runLoginArgs([]);

  if (res.exitCode !== 0) {
    throw new RagyError({
      code: 'ERR_AUTH_UNAUTHORIZED',
      message: `Antigravity login failed for '${name}' (exit ${res.exitCode}).`,
      remediation: 'Complete the OAuth URL prompt in your browser and try again.',
    });
  }

  const saved = await saveAgyProfile(name);
  await restartAgyTmux(params.onLine);
  return saved.profile;
}

export async function provisionGitHubAuth(params: {
  pat?: string;
  sshPrivateKey?: string;
  sshPublicKey?: string;
  gitconfig?: string;
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
}): Promise<void> {
  const home = os.homedir();
  const sshDir = path.join(home, '.ssh');
  await fs.mkdir(sshDir, { recursive: true, mode: 0o700 });
  await fs.chmod(sshDir, 0o700).catch(() => {});

  if (params.sshPrivateKey) {
    await atomicWriteFile(path.join(sshDir, 'id_ed25519'), params.sshPrivateKey.trim() + '\n', 0o600);
  }
  if (params.sshPublicKey) {
    await atomicWriteFile(path.join(sshDir, 'id_ed25519.pub'), params.sshPublicKey.trim() + '\n', 0o644);
  }

  // Pre-populate known_hosts for github.com and gitlab.com
  const scan = await execCmd('ssh-keyscan', ['-t', 'ed25519,rsa', 'github.com', 'gitlab.com']);
  if (scan.exitCode === 0 && scan.stdout.trim()) {
    await atomicWriteFile(path.join(sshDir, 'known_hosts'), scan.stdout, 0o644);
  }

  if (params.gitconfig) {
    await atomicWriteFile(path.join(home, '.gitconfig'), params.gitconfig, 0o644);
  }

  if (params.pat) {
    const res = await execCmd('gh', ['auth', 'login', '--with-token'], {
      input: params.pat.trim() + '\n',
      onLine: params.onLine,
    });
    if (res.exitCode === 0) {
      await execCmd('gh', ['auth', 'setup-git']);
      params.onLine?.('system', '[github] Authenticated gh CLI non-interactively.');
    }
  }
}
