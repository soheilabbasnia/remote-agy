import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LocalConfig,
  randomBytes,
  sha256Hex,
  toHex,
} from '@remote-agy/core';
import {
  ensureRagyDirs,
  readDeviceIdentity,
  readLocalConfig,
  writeDeviceIdentity,
  writeLocalConfig,
} from './config.js';
import { commandExists, execCmd, ExecOptions, ExecResult } from './exec.js';
import { ensureClientPrerequisites, PrereqResult } from './prereqs.js';

const READABLE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const PRIMARY_R2_BUCKET = 'ragy-primary';
const TRANSIENT_NETWORK_RE = /ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed/i;

export function generateReadablePassword(length = 24): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += READABLE_ALPHABET[bytes[i]! % READABLE_ALPHABET.length]!;
  }
  return out;
}

export async function resolveRepoRoot(startDir?: string): Promise<string> {
  let dir = startDir || path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    try {
      await fs.access(path.join(dir, 'packages', 'worker', 'wrangler.toml'));
      await fs.access(path.join(dir, 'packages', 'web', 'package.json'));
      return dir;
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  throw new Error(
    'Could not locate remote-agy monorepo root (missing packages/worker/wrangler.toml or packages/web/package.json).'
  );
}

export function extractAccountId(whoamiOutput: string): string | undefined {
  const match = whoamiOutput.match(/\b([a-f0-9]{32})\b/i);
  return match?.[1];
}

export function extractWorkersUrl(output: string): string | undefined {
  const match = output.match(/https:\/\/[a-zA-Z0-9._-]+\.workers\.dev\b/);
  return match?.[0];
}

export interface SetupOptions {
  worker?: string;
  role?: string;
  name?: string;
  dryRun?: boolean;
  force?: boolean;
  json?: boolean;
}

export interface SetupSummary {
  ok: true;
  workerUrl: string;
  adminPassword: string;
  deviceId: string;
  daemon: 'systemd' | 'launchd' | 'background' | 'already-running' | 'dry-run';
  r2Bucket: string;
  r2CredentialsConfigured: boolean;
  cloudflareAccountId?: string;
  symlinks: string[];
  prerequisites: PrereqResult[];
}

export interface SetupDeps {
  execCmd?: typeof execCmd;
  runInteractive?: (cmd: string, args: readonly string[], cwd?: string) => Promise<number>;
  fetchFn?: typeof fetch;
  installDaemon?: () => Promise<'systemd' | 'launchd' | 'background' | 'already-running'>;
  ensurePrereqs?: typeof ensureClientPrerequisites;
  sleep?: (ms: number) => Promise<void>;
  repoRoot?: string;
  entryScriptPath?: string;
  onLog?: (msg: string) => void;
}

async function execWranglerWithRetry(
  runExec: typeof execCmd,
  args: readonly string[],
  opts: ExecOptions,
  log: (msg: string) => void,
  sleepFn: (ms: number) => Promise<void>,
  maxAttempts = 3
): Promise<ExecResult> {
  const mergedOpts: ExecOptions = {
    ...opts,
    env: { ...getWranglerEnv(), ...(opts.env ?? {}) },
  };
  let lastRes: ExecResult = { exitCode: 1, stdout: '', stderr: '' };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      lastRes = await runExec('npx', args, mergedOpts);
      if (lastRes.exitCode === 0) return lastRes;
      const combined = `${lastRes.stdout}\n${lastRes.stderr}`;
      if (!TRANSIENT_NETWORK_RE.test(combined) || attempt === maxAttempts) {
        return lastRes;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!TRANSIENT_NETWORK_RE.test(msg) || attempt === maxAttempts) {
        throw err;
      }
    }
    const delayMs = attempt * 1500;
    log(
      `[*] Transient network error running wrangler (attempt ${attempt}/${maxAttempts}); retrying in ${delayMs}ms...`
    );
    await sleepFn(delayMs);
  }
  return lastRes;
}

async function defaultRunInteractive(
  cmd: string,
  args: readonly string[],
  cwd?: string
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, [...args], {
      cwd,
      stdio: 'inherit',
      env: { ...process.env, ...getWranglerEnv() },
    });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

export async function resolveCliEntryPath(entryScriptPath?: string): Promise<string> {
  const candidates: string[] = [];
  if (entryScriptPath) {
    candidates.push(entryScriptPath);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  candidates.push(path.join(here, 'cli.js'));
  candidates.push(path.resolve(here, '..', 'dist', 'cli.js'));

  for (const candidate of candidates) {
    try {
      const resolved = await fs.realpath(candidate);
      if (resolved.endsWith('cli.js')) {
        return resolved;
      }
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    `Could not locate executable cli.js entry point (checked: ${candidates.join(', ')}). Run \`npm run build\` first.`
  );
}

export async function ensureCliSymlinks(
  entryScriptPath?: string,
  deps: { execCmd?: typeof execCmd; commandExists?: typeof commandExists } = {}
): Promise<string[]> {
  const runExec = deps.execCmd ?? execCmd;
  const hasCmd = deps.commandExists ?? commandExists;
  const binDir = path.join(os.homedir(), '.local', 'bin');
  await fs.mkdir(binDir, { recursive: true });

  const entry = await resolveCliEntryPath(entryScriptPath);
  const head = (await fs.readFile(entry, 'utf8')).slice(0, 64);
  if (!head.startsWith('#!/usr/bin/env node')) {
    throw new Error(`CLI entry '${entry}' does not start with #!/usr/bin/env node.`);
  }
  await fs.chmod(entry, 0o755);
  await fs.access(entry, fs.constants.X_OK);

  const created: string[] = [];
  for (const name of ['ragy', 'remote-agy']) {
    const linkPath = path.join(binDir, name);
    created.push(linkPath);
    if (linkPath === entry) continue;

    // Remove existing file or stale symlink safely
    const exists = await fs.lstat(linkPath).then(() => true).catch(() => false);
    if (exists) {
      try {
        await fs.rm(linkPath, { force: true });
      } catch {
        await fs.chmod(linkPath, 0o755).catch(() => {});
        try {
          await fs.rm(linkPath, { force: true });
        } catch {
          if (await hasCmd('sudo')) {
            await runExec('sudo', ['rm', '-f', linkPath]).catch(() => {});
          }
        }
      }
    }

    let linked = false;
    try {
      await fs.symlink(entry, linkPath);
      const resolved = await fs.realpath(linkPath);
      await fs.access(linkPath, fs.constants.X_OK);
      if (resolved === entry) {
        linked = true;
      }
    } catch {
      linked = false;
    }

    if (!linked) {
      await fs.rm(linkPath, { force: true }).catch(() => {});
      const wrapper = `#!/usr/bin/env node\nimport(${JSON.stringify(entry)});\n`;
      await fs.writeFile(linkPath, wrapper, { encoding: 'utf8', mode: 0o755 });
      await fs.chmod(linkPath, 0o755).catch(() => {});
    }
  }
  return created;
}

export function getWranglerEnv(): Record<string, string> {
  const home = os.homedir();
  const env: Record<string, string> = { HOME: home };
  // On macOS, Wrangler defaults to ~/Library/Preferences/.wrangler when
  // XDG_CONFIG_HOME is unset. Forcing ~/.config breaks auth lookup after
  // interactive `wrangler login` unless XDG_CONFIG_HOME was already set.
  if (process.env.XDG_CONFIG_HOME) {
    env.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME;
  } else if (process.platform !== 'darwin') {
    env.XDG_CONFIG_HOME = path.join(home, '.config');
  }
  return env;
}

async function readWranglerOAuthToken(): Promise<string | null> {
  const home = os.homedir();
  const xdgConfigHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  const candidates = [
    path.join(home, 'Library', 'Preferences', '.wrangler', 'config', 'default.toml'),
    path.join(home, '.wrangler', 'config', 'default.toml'),
    path.join(xdgConfigHome, '.wrangler', 'config', 'default.toml'),
    path.join(home, '.config', '.wrangler', 'config', 'default.toml'),
  ];
  for (const file of candidates) {
    try {
      const raw = await fs.readFile(file, 'utf8');
      const match = raw.match(/oauth_token\s*=\s*"([^"]+)"/);
      if (match?.[1]) return match[1];
    } catch {
      // try next
    }
  }
  return null;
}

async function tryAutoProvisionR2Token(
  accountId: string,
  fetchFn: typeof fetch
): Promise<{ accessKeyId: string; secretAccessKey: string } | null> {
  const oauthToken = await readWranglerOAuthToken();
  if (!oauthToken) return null;
  try {
    const res = await fetchFn('https://api.cloudflare.com/client/v4/user/tokens', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${oauthToken}`,
      },
      body: JSON.stringify({
        name: `remote-agy-r2-${Date.now()}`,
        policies: [
          {
            effect: 'allow',
            resources: { [`com.cloudflare.api.account.${accountId}`]: '*' },
            permission_groups: [
              // Workers R2 Storage Write
              { id: 'bf7481a1826f439697cb5b5211303f38' },
            ],
          },
        ],
      }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      success?: boolean;
      result?: { id?: string; value?: string };
    };
    if (data.success && data.result?.id && data.result?.value) {
      const secretAccessKey = await sha256Hex(data.result.value);
      return { accessKeyId: data.result.id, secretAccessKey };
    }
    return null;
  } catch {
    return null;
  }
}

export async function connectR2Account(options: {
  bucketName?: string;
  label?: string;
  isPrimary?: boolean;
  priority?: number;
  workerUrl: string;
  deviceToken: string;
  onLog?: (msg: string) => void;
}): Promise<{ ok: boolean; bucketName: string; accountId: string; credentialsRegistered: boolean }> {
  const log = options.onLog ?? (() => {});
  const isPrimary = options.isPrimary ?? true;
  const bucketName = options.bucketName || (isPrimary ? PRIMARY_R2_BUCKET : `ragy-overflow-${Date.now().toString(36)}`);
  const label = options.label || (isPrimary ? 'Primary R2' : `Overflow (${bucketName})`);

  const wranglerEnv = getWranglerEnv();
  log('[r2] Checking Cloudflare Wrangler authentication...');
  let whoami = await execCmd('npx', ['wrangler', 'whoami'], { env: wranglerEnv });
  const notAuthed =
    whoami.exitCode !== 0 ||
    /not authenticated|you are not logged in|not logged in/i.test(`${whoami.stdout}\n${whoami.stderr}`);

  if (notAuthed) {
    if (!process.stdin.isTTY) {
      throw new Error(
        'Cloudflare Wrangler is not logged in. Run `npx wrangler login` in your terminal (or `ragy setup`) and retry, or enter your keys under "Manual S3 Credentials".'
      );
    }
    log('[r2] Opening Cloudflare Wrangler OAuth login in browser...');
    const loginRes = await execCmd('npx', ['wrangler', 'login'], {
      env: wranglerEnv,
      onLine: (_stream, line) => log(`[wrangler] ${line}`),
    });
    if (loginRes.exitCode !== 0) {
      throw new Error(
        `Wrangler login failed (exit ${loginRes.exitCode}). Run \`npx wrangler login\` in your terminal or use "Manual S3 Credentials".`
      );
    }
    whoami = await execCmd('npx', ['wrangler', 'whoami'], { env: wranglerEnv });
    if (whoami.exitCode !== 0) {
      throw new Error(
        'Wrangler authentication could not be verified after login. Run `npx wrangler login` in your terminal or use "Manual S3 Credentials".'
      );
    }
  }

  const accountId = extractAccountId(`${whoami.stdout}\n${whoami.stderr}`);
  if (!accountId) {
    throw new Error('Could not determine Cloudflare Account ID from `wrangler whoami`.');
  }
  log(`[r2] Authenticated Cloudflare Account: ${accountId}`);

  log(`[r2] Creating R2 bucket '${bucketName}'...`);
  const r2Res = await execCmd('npx', ['wrangler', 'r2', 'bucket', 'create', bucketName], {
    env: wranglerEnv,
  });
  const r2Out = `${r2Res.stdout}\n${r2Res.stderr}`;
  if (r2Res.exitCode !== 0 && !/already exists/i.test(r2Out)) {
    throw new Error(`R2 bucket creation failed: ${r2Out.trim()}`);
  }
  log(`[r2] Bucket '${bucketName}' is ready.`);

  log('[r2] Provisioning R2 S3 API token...');
  let accessKeyId = process.env.R2_ACCESS_KEY_ID;
  let secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) {
    const minted = await tryAutoProvisionR2Token(accountId, fetch);
    if (minted) {
      accessKeyId = minted.accessKeyId;
      secretAccessKey = minted.secretAccessKey;
    }
  }

  if (!accessKeyId || !secretAccessKey) {
    const tokenUrl = `https://dash.cloudflare.com/${accountId}/r2/api-tokens`;
    log(`[r2] OAuth scope did not permit automatic S3 token creation.`);
    log(`[r2] Create an R2 API token at: ${tokenUrl}`);
    log('[r2] Then enter the Access Key ID & Secret Access Key under "Manual S3 Credentials".');
    return { ok: false, bucketName, accountId, credentialsRegistered: false };
  }

  log('[r2] Registering encrypted R2 bucket with Control Plane...');
  const regRes = await fetch(`${options.workerUrl.replace(/\/$/, '')}/api/buckets`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${options.deviceToken}`,
    },
    body: JSON.stringify({
      label,
      accountId,
      bucketName,
      accessKeyId,
      secretAccessKey,
      quotaLimitGB: 9.5,
      priority: options.priority ?? (isPrimary ? 0 : 1),
      isPrimary,
      softThresholdPct: 85,
      retentionPolicy: { keepLast: 10, keepDaily: 7, keepWeekly: 4 },
    }),
  });
  if (!regRes.ok) {
    const errText = await regRes.text();
    throw new Error(`Failed to register R2 bucket (${regRes.status}): ${errText}`);
  }

  log(`[r2] Bucket '${bucketName}' connected and encrypted.`);
  return { ok: true, bucketName, accountId, credentialsRegistered: true };
}

async function autoPairLocalDevice(
  workerUrl: string,
  adminPassword: string,
  opts: { name: string; role: 'client' | 'vm'; force?: boolean },
  fetchFn: typeof fetch
): Promise<{ deviceId: string; sessionToken: string }> {
  const loginRes = await fetchFn(`${workerUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: adminPassword }),
  });
  if (!loginRes.ok) {
    throw new Error(`Admin login to Worker failed (${loginRes.status})`);
  }
  const loginBody = (await loginRes.json()) as { token?: string };
  if (!loginBody.token) {
    throw new Error('Worker did not return a session token on login.');
  }
  const sessionToken = loginBody.token;

  const existing = await readDeviceIdentity();
  if (existing && existing.workerUrl === workerUrl && !opts.force) {
    return { deviceId: existing.deviceId, sessionToken };
  }

  const deviceId = `dev_${toHex(randomBytes(8))}`;
  const reqRes = await fetchFn(`${workerUrl}/api/pair/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceId,
      deviceName: opts.name,
      role: opts.role,
      hostname: os.hostname(),
      os: os.platform(),
      arch: os.arch(),
    }),
  });
  if (!reqRes.ok) {
    throw new Error(`Pairing request failed (${reqRes.status})`);
  }
  const { code } = (await reqRes.json()) as { code: string };

  const approveRes = await fetchFn(`${workerUrl}/api/pair/approve`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${sessionToken}`,
    },
    body: JSON.stringify({ code }),
  });
  if (!approveRes.ok) {
    throw new Error(`Auto-approval of pairing code failed (${approveRes.status})`);
  }

  const pollRes = await fetchFn(`${workerUrl}/api/pair/poll?code=${encodeURIComponent(code)}`);
  if (!pollRes.ok) {
    throw new Error(`Pairing poll failed (${pollRes.status})`);
  }
  const pollBody = (await pollRes.json()) as { status: string; deviceToken?: string };
  if (pollBody.status !== 'approved' || !pollBody.deviceToken) {
    throw new Error('Device pairing was not approved.');
  }

  await writeDeviceIdentity({
    deviceId,
    deviceName: opts.name,
    role: opts.role,
    workerUrl,
    deviceToken: pollBody.deviceToken,
    pairedAt: new Date().toISOString(),
  });

  return { deviceId, sessionToken };
}

export async function runFullSetup(
  options: SetupOptions = {},
  deps: SetupDeps = {}
): Promise<SetupSummary> {
  const runExec = deps.execCmd ?? execCmd;
  const runInteractive = deps.runInteractive ?? defaultRunInteractive;
  const fetchFn = deps.fetchFn ?? fetch;
  const ensurePrereqs = deps.ensurePrereqs ?? ensureClientPrerequisites;
  const sleepFn = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = deps.onLog ?? ((msg: string) => {
    if (!options.json) process.stderr.write(msg + '\n');
  });

  const entryScript = deps.entryScriptPath ?? process.argv[1]!;
  const repoRoot = deps.repoRoot ?? (await resolveRepoRoot(path.dirname(await fs.realpath(entryScript))));
  const workerDir = path.join(repoRoot, 'packages', 'worker');
  const webDir = path.join(repoRoot, 'packages', 'web');

  await ensureRagyDirs();

  // Step 1 — Client Prerequisites & Symlinks
  log('[1/7] Checking client prerequisites (restic, rsync, unison, freestyle) & CLI symlinks...');
  const prerequisites = await ensurePrereqs(
    { dryRun: options.dryRun },
    { onLog: log }
  );
  const symlinks = options.dryRun
    ? [path.join(os.homedir(), '.local', 'bin', 'ragy'), path.join(os.homedir(), '.local', 'bin', 'remote-agy')]
    : await ensureCliSymlinks(entryScript, { execCmd: runExec });

  // Step 2 — Cloudflare Login
  log('[2/7] Verifying Cloudflare Wrangler authentication...');
  let accountId: string | undefined;
  if (!options.dryRun) {
    let whoami: ExecResult = await execWranglerWithRetry(
      runExec,
      ['wrangler', 'whoami'],
      { cwd: workerDir },
      log,
      sleepFn
    );
    const notAuthed =
      whoami.exitCode !== 0 ||
      /not authenticated|you are not logged in/i.test(`${whoami.stdout}\n${whoami.stderr}`);
    if (notAuthed) {
      log('[*] Opening Cloudflare Wrangler OAuth login...');
      const loginCode = await runInteractive('npx', ['wrangler', 'login'], workerDir);
      if (loginCode !== 0) {
        throw new Error(`Wrangler login failed (exit ${loginCode}).`);
      }
      whoami = await execWranglerWithRetry(
        runExec,
        ['wrangler', 'whoami'],
        { cwd: workerDir },
        log,
        sleepFn
      );
      if (whoami.exitCode !== 0) {
        throw new Error('Wrangler authentication could not be verified after login.');
      }
    }
    accountId = extractAccountId(`${whoami.stdout}\n${whoami.stderr}`);
  }

  // Step 3 — Auto-Generate Secrets
  log('[3/7] Generating & persisting cryptographic secrets (~/.ragy/config.json)...');
  const cfg: LocalConfig = await readLocalConfig();
  if (!cfg.encryptionKey) cfg.encryptionKey = toHex(randomBytes(32));
  if (!cfg.adminPassword) cfg.adminPassword = generateReadablePassword(24);
  if (!cfg.vaultMasterKey) cfg.vaultMasterKey = toHex(randomBytes(16));
  if (!cfg.resticPassword) cfg.resticPassword = cfg.vaultMasterKey;
  if (accountId) cfg.cloudflareAccountId = accountId;
  if (!options.dryRun) {
    await writeLocalConfig(cfg);
  }

  // Step 4 — Auto-Create R2 Bucket
  log(`[4/7] Provisioning primary R2 bucket (${PRIMARY_R2_BUCKET})...`);
  if (!options.dryRun) {
    const r2Res = await execWranglerWithRetry(
      runExec,
      ['wrangler', 'r2', 'bucket', 'create', PRIMARY_R2_BUCKET],
      { cwd: workerDir },
      log,
      sleepFn
    );
    const r2Out = `${r2Res.stdout}\n${r2Res.stderr}`;
    if (r2Res.exitCode !== 0 && !/already exists/i.test(r2Out)) {
      log(`[!] R2 bucket creation warning: ${r2Out.trim().split('\n')[0] ?? 'unknown error'}`);
    }
  }

  // Step 5 — Build Web Dashboard & Deploy Unified Worker + Assets
  log('[5/7] Building Web Dashboard & deploying unified Cloudflare Worker...');
  let workerUrl = (options.worker || cfg.workerUrl || 'https://remote-agy-control-plane.workers.dev').replace(/\/$/, '');
  if (!options.dryRun) {
    const webBuild = await runExec('npm', ['run', 'build'], { cwd: webDir });
    if (webBuild.exitCode !== 0) {
      throw new Error(`Web dashboard build failed: ${webBuild.stderr || webBuild.stdout}`);
    }

    const secEnc = await execWranglerWithRetry(
      runExec,
      ['wrangler', 'secret', 'put', 'ENCRYPTION_KEY'],
      { cwd: workerDir, input: cfg.encryptionKey },
      log,
      sleepFn
    );
    if (secEnc.exitCode !== 0) {
      throw new Error(`Failed to set ENCRYPTION_KEY secret: ${secEnc.stderr || secEnc.stdout}`);
    }

    const secAdm = await execWranglerWithRetry(
      runExec,
      ['wrangler', 'secret', 'put', 'ADMIN_PASSWORD'],
      { cwd: workerDir, input: cfg.adminPassword },
      log,
      sleepFn
    );
    if (secAdm.exitCode !== 0) {
      throw new Error(`Failed to set ADMIN_PASSWORD secret: ${secAdm.stderr || secAdm.stdout}`);
    }

    const deployWorker = await execWranglerWithRetry(
      runExec,
      ['wrangler', 'deploy'],
      { cwd: workerDir },
      log,
      sleepFn
    );
    const deployOut = `${deployWorker.stdout}\n${deployWorker.stderr}`;
    if (deployWorker.exitCode !== 0) {
      throw new Error(`Worker deploy failed: ${deployOut}`);
    }
    const detectedWorkerUrl = extractWorkersUrl(deployOut);
    if (detectedWorkerUrl) {
      workerUrl = detectedWorkerUrl;
    }
    cfg.workerUrl = workerUrl;
    await writeLocalConfig(cfg);
  }

  // Step 6 — Auto-Pair Local Device & Start Daemon
  log('[6/7] Auto-pairing local device & starting background daemon (ragyd)...');
  const deviceName = options.name || os.hostname();
  const deviceRole = options.role === 'vm' ? 'vm' : 'client';
  let deviceId = 'dev_dryrun';
  let r2CredentialsConfigured = cfg.cachedBuckets.some((b) => b.bucketName === PRIMARY_R2_BUCKET);

  if (!options.dryRun) {
    const paired = await autoPairLocalDevice(
      workerUrl,
      cfg.adminPassword,
      { name: deviceName, role: deviceRole, force: options.force },
      fetchFn
    );
    deviceId = paired.deviceId;

    let r2AccessKey = process.env.R2_ACCESS_KEY_ID;
    let r2SecretKey = process.env.R2_SECRET_ACCESS_KEY;
    if ((!r2AccessKey || !r2SecretKey) && accountId && !r2CredentialsConfigured) {
      const minted = await tryAutoProvisionR2Token(accountId, fetchFn);
      if (minted) {
        r2AccessKey = minted.accessKeyId;
        r2SecretKey = minted.secretAccessKey;
      }
    }
    if (r2AccessKey && r2SecretKey && accountId && !r2CredentialsConfigured) {
      const bucketRes = await fetchFn(`${workerUrl}/api/buckets`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${paired.sessionToken}`,
        },
        body: JSON.stringify({
          label: 'Primary R2',
          accountId,
          bucketName: PRIMARY_R2_BUCKET,
          accessKeyId: r2AccessKey,
          secretAccessKey: r2SecretKey,
          quotaLimitGB: 9.5,
          priority: 0,
          isPrimary: true,
          softThresholdPct: 85,
          retentionPolicy: { keepLast: 10, keepDaily: 7, keepWeekly: 4 },
        }),
      });
      if (bucketRes.ok) {
        r2CredentialsConfigured = true;
      }
    }
  }

  const daemon = options.dryRun
    ? 'dry-run'
    : deps.installDaemon
      ? await deps.installDaemon()
      : 'background';

  // Step 7 — Summary
  log('[7/7] Setup complete.');
  return {
    ok: true,
    workerUrl,
    adminPassword: cfg.adminPassword,
    deviceId,
    daemon,
    r2Bucket: PRIMARY_R2_BUCKET,
    r2CredentialsConfigured,
    cloudflareAccountId: accountId,
    symlinks,
    prerequisites,
  };
}

export function formatSetupSummaryBox(summary: SetupSummary): string {
  const lines = [
    '+----------------------------------------------------------------------+',
    '| remote-agy v0.13.0 — Zero-Friction Setup Complete                     |',
    '+----------------------------------------------------------------------+',
    `  Worker & Web Dashboard URL : ${summary.workerUrl}`,
    `  Admin Password             : ${summary.adminPassword}`,
    `  Device Paired              : ${summary.deviceId}`,
    `  Daemon Status              : ${summary.daemon}`,
    `  R2 Bucket                  : ${summary.r2Bucket} (${summary.r2CredentialsConfigured ? 'credentials registered' : 'add S3 keys in Web UI -> VMs, Accounts & R2'})`,
    `  Secrets Saved              : ~/.ragy/config.json & ~/.ragy/device.json (0600)`,
    '+----------------------------------------------------------------------+',
    '  Open the Worker & Web Dashboard URL in your browser and sign in with the',
    '  Admin Password above to manage R2, Env Vault, GitHub, Accounts & VMs.',
  ];
  return lines.join('\n');
}
