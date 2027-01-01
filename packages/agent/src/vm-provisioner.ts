import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DeviceIdentity,
  LocalConfig,
  RagyError,
  randomBytes,
  SlugSchema,
  toHex,
} from '@remote-agy/core';
import { readDeviceIdentity, readLocalConfig } from './config.js';
import { execCmd } from './exec.js';
import { buildExpandedPath, resolveFreestyleBinary, UNISON_VERSION } from './prereqs.js';
import { buildCaptureAptBaselineScript } from './vm-packages.js';

export interface ProvisionVmOptions {
  slug: string;
  snapshot?: string;
  team?: string;
  freestyleApiKey?: string;
  backupIntervalMin?: 30 | 60 | 180;
  force?: boolean;
  workerUrl?: string;
  originalHome?: string;
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
  signal?: AbortSignal;
}

async function buildFreestyleEnv(apiKey?: string): Promise<Record<string, string | undefined>> {
  const expandedPath = await buildExpandedPath();
  return {
    PATH: expandedPath,
    ...(apiKey ? { FREESTYLE_API_KEY: apiKey } : {}),
  };
}

async function vmExec(
  slug: string,
  script: string,
  opts: Pick<ProvisionVmOptions, 'freestyleApiKey' | 'onLine' | 'signal'>
) {
  const freestyleBin = await resolveFreestyleBinary({
    onLog: (m) => opts.onLine?.('system', m),
  });
  const env = await buildFreestyleEnv(opts.freestyleApiKey);
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  const cmd = `printf '%s' '${b64}' | base64 -d | bash -l`;
  return execCmd(freestyleBin, ['vm', 'exec', slug, '--', 'bash', '-lc', cmd], {
    env,
    onLine: opts.onLine,
    signal: opts.signal,
  });
}

async function pushFileToVm(
  slug: string,
  remotePath: string,
  content: string,
  mode: string,
  opts: Pick<ProvisionVmOptions, 'freestyleApiKey' | 'onLine' | 'signal'>
): Promise<void> {
  const freestyleBin = await resolveFreestyleBinary({
    onLog: (m) => opts.onLine?.('system', m),
  });
  const env = await buildFreestyleEnv(opts.freestyleApiKey);
  const b64 = Buffer.from(content, 'utf8').toString('base64');
  const cmd = `mkdir -p "$(dirname "${remotePath}")" && printf '%s' '${b64}' | base64 -d > "${remotePath}" && chmod ${mode} "${remotePath}" && test -s "${remotePath}"`;
  const res = await execCmd(freestyleBin, ['vm', 'exec', slug, '--', 'bash', '-lc', cmd], {
    env,
    onLine: opts.onLine,
    signal: opts.signal,
  });
  if (res.exitCode !== 0) {
    throw new RagyError({
      code: 'ERR_FREESTYLE_FAILED',
      message: `Failed to write non-empty '${remotePath}' on VM '${slug}'.`,
      remediation: 'Verify Freestyle VM connectivity and permissions.',
    });
  }
}

async function installRagyBinaryOnVm(
  slug: string,
  opts: Pick<ProvisionVmOptions, 'freestyleApiKey' | 'onLine' | 'signal'>
): Promise<void> {
  // Locate the monorepo root relative to compiled dist/ or src/ (dereferencing ~/.local/bin/ragy symlink)
  const rawEntry = process.argv[1]
    ? await fs.realpath(path.resolve(process.argv[1])).catch(() => path.resolve(process.argv[1]!))
    : fileURLToPath(import.meta.url);
  const repoRoot = path.resolve(path.dirname(rawEntry), '..', '..', '..');

  const tmpTar = path.join(os.tmpdir(), `ragy-bundle-${toHex(randomBytes(6))}.tar.gz`);
  const fileTar = await execCmd('tar', [
    '-czf',
    tmpTar,
    '-C',
    repoRoot,
    'package.json',
    'packages/core/package.json',
    'packages/core/dist',
    'packages/agent/package.json',
    'packages/agent/dist',
  ]);
  if (fileTar.exitCode === 0) {
    const stat = await fs.stat(tmpTar).catch(() => null);
    const verifyTar = await execCmd('tar', ['-tzf', tmpTar]);
    if (!stat || stat.size === 0 || verifyTar.exitCode !== 0) {
      await fs.rm(tmpTar, { force: true }).catch(() => {});
      throw new RagyError({
        code: 'ERR_FREESTYLE_FAILED',
        message: 'Generated ragy bundle archive failed local integrity check.',
        remediation: 'Run `npm run build` in the remote-agy repo and retry.',
      });
    }

    const buf = await fs.readFile(tmpTar);
    await fs.rm(tmpTar, { force: true }).catch(() => {});
    const bundleHash = createHash('sha256').update(buf).digest('hex').slice(0, 16);

    const hashCheck = await vmExec(
      slug,
      `if [ -x "$HOME/.local/bin/ragy" ] && [ "$(cat "$HOME/.ragy/app/.bundle-hash" 2>/dev/null || true)" = "${bundleHash}" ]; then echo MATCH; fi`,
      opts
    );
    if (hashCheck.stdout.includes('MATCH')) {
      opts.onLine?.('system', `[vm] ragy bundle (${bundleHash}) already up-to-date on '${slug}'. Skipping upload.`);
      return;
    }

    const b64 = buf.toString('base64');
    const CHUNK_SIZE = 32_768;
    const totalChunks = Math.ceil(b64.length / CHUNK_SIZE);
    const sizeKb = Math.round(buf.length / 1024);
    opts.onLine?.('system', `[vm] Uploading ragy bundle (${sizeKb} KB, ${totalChunks} chunks)...`);

    // Transfer in 32KB chunks via heredoc so we never hit E2BIG or truncated stdin over Freestyle RPC
    await vmExec(slug, 'rm -f /tmp/ragy-bundle.b64 /tmp/ragy-bundle.tar.gz && mkdir -p "$HOME/.ragy/app" "$HOME/.local/bin"', opts);
    for (let offset = 0, idx = 1; offset < b64.length; offset += CHUNK_SIZE, idx++) {
      const chunk = b64.slice(offset, offset + CHUNK_SIZE);
      if (idx === 1 || idx === totalChunks || idx % 4 === 0) {
        opts.onLine?.('system', `[vm] Uploading ragy bundle chunk ${idx}/${totalChunks}...`);
      }
      let appendRes = await vmExec(
        slug,
        `cat <<'RAGY_B64_EOF' >> /tmp/ragy-bundle.b64\n${chunk}\nRAGY_B64_EOF`,
        opts
      );
      for (let attempt = 2; appendRes.exitCode !== 0 && attempt <= 3 && !opts.signal?.aborted; attempt++) {
        opts.onLine?.('system', `[vm] Retrying bundle chunk ${idx}/${totalChunks} (attempt ${attempt}/3)...`);
        await new Promise((r) => setTimeout(r, 1500 * attempt));
        appendRes = await vmExec(
          slug,
          `cat <<'RAGY_B64_EOF' >> /tmp/ragy-bundle.b64\n${chunk}\nRAGY_B64_EOF`,
          opts
        );
      }
      if (appendRes.exitCode !== 0) {
        throw new RagyError({
          code: 'ERR_FREESTYLE_FAILED',
          message: `Failed to transfer ragy bundle chunk to VM '${slug}' (exit ${appendRes.exitCode}).`,
          remediation: 'Verify Freestyle VM connectivity and disk space.',
        });
      }
    }

    opts.onLine?.('system', '[vm] Extracting ragy bundle & installing dependencies...');
    let extractRes = await vmExec(
      slug,
      'tr -d "\\r\\n" < /tmp/ragy-bundle.b64 | base64 -d > /tmp/ragy-bundle.tar.gz && tar -xzf /tmp/ragy-bundle.tar.gz -C "$HOME/.ragy/app" && rm -f /tmp/ragy-bundle.b64 /tmp/ragy-bundle.tar.gz',
      opts
    );

    if (extractRes.exitCode !== 0) {
      // Fallback: transfer uncompressed tar if gzip stream/tool failed on VM
      const plainTar = path.join(os.tmpdir(), `ragy-bundle-${toHex(randomBytes(6))}.tar`);
      const plainRes = await execCmd('tar', [
        '-cf',
        plainTar,
        '-C',
        repoRoot,
        'package.json',
        'packages/core/package.json',
        'packages/core/dist',
        'packages/agent/package.json',
        'packages/agent/dist',
      ]);
      if (plainRes.exitCode === 0) {
        const plainBuf = await fs.readFile(plainTar);
        await fs.rm(plainTar, { force: true }).catch(() => {});
        const plainB64 = plainBuf.toString('base64');
        await vmExec(slug, 'rm -f /tmp/ragy-bundle.b64 /tmp/ragy-bundle.tar', opts);
        for (let offset = 0; offset < plainB64.length; offset += CHUNK_SIZE) {
          const chunk = plainB64.slice(offset, offset + CHUNK_SIZE);
          await vmExec(slug, `cat <<'RAGY_B64_EOF' >> /tmp/ragy-bundle.b64\n${chunk}\nRAGY_B64_EOF`, opts);
        }
        extractRes = await vmExec(
          slug,
          'tr -d "\\r\\n" < /tmp/ragy-bundle.b64 | base64 -d > /tmp/ragy-bundle.tar && tar -xf /tmp/ragy-bundle.tar -C "$HOME/.ragy/app" && rm -f /tmp/ragy-bundle.b64 /tmp/ragy-bundle.tar',
          opts
        );
      }
    }

    if (extractRes.exitCode !== 0) {
      throw new RagyError({
        code: 'ERR_FREESTYLE_FAILED',
        message: `Failed to extract ragy bundle on VM '${slug}' (exit ${extractRes.exitCode}).`,
        remediation: 'Verify Freestyle VM connectivity and disk space.',
      });
    }
    const installScript = [
      'set -e',
      'mkdir -p "$HOME/.local/bin"',
      'cd "$HOME/.ragy/app" && npm install --omit=dev --workspaces --ignore-scripts --silent',
      'chmod +x "$HOME/.ragy/app/packages/agent/dist/cli.js"',
      'ln -sf "$HOME/.ragy/app/packages/agent/dist/cli.js" "$HOME/.local/bin/ragy"',
      'ln -sf "$HOME/.ragy/app/packages/agent/dist/cli.js" "$HOME/.local/bin/remote-agy"',
      'sudo ln -sf "$HOME/.ragy/app/packages/agent/dist/cli.js" /usr/local/bin/ragy 2>/dev/null || true',
      'export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"',
      'command -v ragy >/dev/null 2>&1',
      `printf '%s' '${bundleHash}' > "$HOME/.ragy/app/.bundle-hash"`,
    ].join('\n');
    const res = await vmExec(slug, installScript, opts);
    if (res.exitCode === 0) return;
  } else {
    await fs.rm(tmpTar, { force: true }).catch(() => {});
  }

  // Fallback: npm global install if tarball unavailable
  const fallbackRes = await vmExec(
    slug,
    'npm install -g @remote-agy/agent && mkdir -p "$HOME/.local/bin" && ln -sf "$(command -v ragy)" "$HOME/.local/bin/ragy" && ln -sf "$(command -v ragy)" "$HOME/.local/bin/remote-agy"',
    opts
  );
  if (fallbackRes.exitCode !== 0) {
    throw new RagyError({
      code: 'ERR_FREESTYLE_FAILED',
      message: `Failed to install ragy agent on VM '${slug}'.`,
      remediation: 'Build the monorepo (`npm run build`) before provisioning so the agent bundle can be uploaded.',
    });
  }
}

export function buildVmReadyCheckScript(): string {
  return [
    'NODE_MAJOR=$(node -v 2>/dev/null | sed -E \'s/^v([0-9]+).*/\\1/\' || true)',
    '[ -s "$HOME/.ragy/device.json" ]',
    '[ -x "$HOME/.local/bin/agy" ]',
    '[ -x "$HOME/.local/bin/ragy" ]',
    `([ -x "$HOME/.local/bin/unison" ] && "$HOME/.local/bin/unison" -version 2>/dev/null | grep -q "${UNISON_VERSION}")`,
    '[ "${NODE_MAJOR:-0}" -ge 20 ]',
    'command -v git >/dev/null 2>&1',
    'command -v tmux >/dev/null 2>&1',
    'command -v curl >/dev/null 2>&1',
    'command -v unzip >/dev/null 2>&1',
    '(command -v crontab >/dev/null 2>&1 || command -v cron >/dev/null 2>&1 || [ -x /usr/sbin/cron ])',
    'command -v python3 >/dev/null 2>&1',
    'command -v restic >/dev/null 2>&1',
    'command -v rsync >/dev/null 2>&1',
    'command -v gh >/dev/null 2>&1',
  ].join(' && ') + ' && echo READY || echo INIT';
}

export function buildVmDependencyInstallScript(): string {
  return [
    'set -e',
    'export DEBIAN_FRONTEND=noninteractive',
    'SUDO=""',
    'if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then',
    '  SUDO="sudo"',
    'fi',
    'export DEBIAN_FRONTEND=noninteractive',
    'export NEEDRESTART_MODE=a',
    'if command -v apt-get >/dev/null 2>&1; then',
    '  $SUDO apt-get update -qq',
    '  $SUDO apt-get install -y -qq git tmux curl unzip cron ca-certificates gnupg python3 restic rsync',
    'elif command -v dnf >/dev/null 2>&1; then',
    '  $SUDO dnf install -y git tmux curl unzip cronie ca-certificates gnupg2 python3 restic rsync gh',
    'elif command -v pacman >/dev/null 2>&1; then',
    '  $SUDO pacman -S --noconfirm --needed git tmux curl unzip cronie ca-certificates gnupg python restic rsync github-cli',
    'elif command -v apk >/dev/null 2>&1; then',
    '  $SUDO apk add --no-cache git tmux curl unzip dcron ca-certificates gnupg python3 restic rsync github-cli bash',
    'fi',
    'NODE_MAJOR=$(node -v 2>/dev/null | sed -E \'s/^v([0-9]+).*/\\1/\' || true)',
    'if [ "${NODE_MAJOR:-0}" -lt 20 ]; then',
    '  if command -v apt-get >/dev/null 2>&1; then',
    '    curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO -E bash -',
    '    $SUDO apt-get install -y -qq nodejs',
    '  elif command -v dnf >/dev/null 2>&1; then',
    '    curl -fsSL https://rpm.nodesource.com/setup_22.x | $SUDO -E bash -',
    '    $SUDO dnf install -y nodejs',
    '  elif command -v pacman >/dev/null 2>&1; then',
    '    $SUDO pacman -S --noconfirm --needed nodejs npm',
    '  elif command -v apk >/dev/null 2>&1; then',
    '    $SUDO apk add --no-cache nodejs npm',
    '  fi',
    'fi',
    'if ! command -v gh >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then',
    '  $SUDO mkdir -p -m 755 /usr/share/keyrings',
    '  curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | $SUDO dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg 2>/dev/null',
    '  $SUDO chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg',
    '  echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | $SUDO tee /etc/apt/sources.list.d/github-cli.list >/dev/null',
    '  $SUDO apt-get update -qq && $SUDO apt-get install -y -qq gh',
    'fi',
    `if [ ! -x "$HOME/.local/bin/unison" ] || ! "$HOME/.local/bin/unison" -version 2>/dev/null | grep -q "${UNISON_VERSION}"; then`,
    '  UNISON_ARCH=$(uname -m)',
    '  case "$UNISON_ARCH" in',
    `    x86_64|amd64) UNISON_ASSET="unison-${UNISON_VERSION}-ubuntu-x86_64-static.tar.gz" ;;`,
    `    *) echo "Unsupported VM architecture for Unison ${UNISON_VERSION}: $UNISON_ARCH" >&2; exit 1 ;;`,
    '  esac',
    '  mkdir -p "$HOME/.local/bin"',
    '  TMP_UNISON_DIR=$(mktemp -d)',
    `  curl -fsSL "https://github.com/bcpierce00/unison/releases/download/v${UNISON_VERSION}/\${UNISON_ASSET}" -o "\${TMP_UNISON_DIR}/unison.tar.gz"`,
    '  tar -xzf "${TMP_UNISON_DIR}/unison.tar.gz" -C "${TMP_UNISON_DIR}" bin/unison',
    '  install -m 755 "${TMP_UNISON_DIR}/bin/unison" "$HOME/.local/bin/unison"',
    '  rm -rf "${TMP_UNISON_DIR}"',
    'fi',
    'if [ ! -x "$HOME/.local/bin/agy" ] && ! command -v agy >/dev/null 2>&1; then',
    '  curl -fsSL https://antigravity.google/cli/install.sh | bash',
    'fi',
    'if [ ! -x "$HOME/.local/bin/agy" ] && command -v agy >/dev/null 2>&1; then',
    '  mkdir -p "$HOME/.local/bin"',
    '  ln -sf "$(command -v agy)" "$HOME/.local/bin/agy"',
    'fi',
  ].join('\n');
}

/**
 * Resolves the target VM slug: explicit slug > local defaultVmSlug >
 * cached primary/first VM > Control Plane primary/first VM > 'agy-vm'.
 */
export async function resolvePrimaryVmSlug(
  explicitSlug: string | undefined,
  cfg: LocalConfig,
  identity?: DeviceIdentity | null
): Promise<string> {
  const explicit = explicitSlug?.trim();
  if (explicit) return SlugSchema.parse(explicit);
  if (cfg.defaultVmSlug?.trim()) return SlugSchema.parse(cfg.defaultVmSlug.trim());

  const cachedPrimary = cfg.cachedVms.find((v) => v.primary) ?? cfg.cachedVms[0];
  if (cachedPrimary?.slug) return SlugSchema.parse(cachedPrimary.slug);

  if (identity?.workerUrl && identity?.deviceToken) {
    try {
      const res = await fetch(`${identity.workerUrl.replace(/\/$/, '')}/api/state`, {
        headers: { Authorization: `Bearer ${identity.deviceToken}` },
      });
      if (res.ok) {
        const data = (await res.json()) as { vms?: Array<{ slug: string; primary?: boolean }> };
        const vms = data.vms ?? [];
        const remotePrimary = vms.find((v) => v.primary) ?? vms[0];
        if (remotePrimary?.slug) return SlugSchema.parse(remotePrimary.slug);
      }
    } catch {
      // Ignore network errors and fall back
    }
  }

  return 'agy-vm';
}

export async function provisionFreestyleVm(opts: ProvisionVmOptions): Promise<void> {
  const slug = SlugSchema.parse(opts.slug);
  const snapshot = opts.snapshot || 'freestyle/ubuntu';
  const onLine = opts.onLine;
  const freestyleBin = await resolveFreestyleBinary({
    onLog: (m) => onLine?.('system', m),
  });
  const env = await buildFreestyleEnv(opts.freestyleApiKey);

  onLine?.('system', `[vm 1/8] Checking Freestyle VM '${slug}'...`);
  const listRes = await execCmd(freestyleBin, ['vm', 'list'], { env, signal: opts.signal });
  const exists = listRes.exitCode === 0 && new RegExp(`\\b${slug}\\b`).test(listRes.stdout);

  if (!exists) {
    const createArgs = ['vm', 'create', '--snapshot-id', snapshot, '--slug', slug, '--no-ssh'];
    if (opts.team) createArgs.push('--team', opts.team);
    onLine?.('system', `[vm 1/8] Creating VM '${slug}' from snapshot '${snapshot}'...`);
    const createRes = await execCmd(freestyleBin, createArgs, { env, onLine, signal: opts.signal });
    const createOut = `${createRes.stdout}\n${createRes.stderr}`;
    if (createRes.exitCode !== 0 && !/already used/i.test(createOut)) {
      throw new RagyError({
        code: 'ERR_FREESTYLE_FAILED',
        message: `Failed to create Freestyle VM '${slug}' (exit ${createRes.exitCode}).`,
        remediation: 'Verify FREESTYLE_API_KEY and `freestyle` CLI authentication.',
      });
    }
    if (createRes.exitCode !== 0) {
      onLine?.('system', `[vm] '${slug}' already exists on Freestyle — continuing provisioning...`);
    }
  } else if (!opts.force) {
    const readyCheck = await vmExec(slug, buildVmReadyCheckScript(), opts);
    if (readyCheck.stdout.includes('READY')) {
      onLine?.('system', `[vm] '${slug}' already provisioned. Running Fast Start...`);
      await installRagyBinaryOnVm(slug, opts);
      onLine?.('system', '[vm] Verifying agy patch & stopping stale sessions...');
      await vmExec(
        slug,
        'tmux kill-session -t ragyd 2>/dev/null || true; pkill -f "ragy.*daemon start" 2>/dev/null || true; pkill -f "cli\\.js daemon start" 2>/dev/null || true; tmux kill-session -t agy 2>/dev/null || true; pkill -x agy 2>/dev/null || true',
        opts
      );
      const localCfgFast = await readLocalConfig();
      if (localCfgFast.resticPassword || localCfgFast.vaultMasterKey) {
        const patchCfgB64 = Buffer.from(
          JSON.stringify({
            resticPassword: localCfgFast.resticPassword,
            vaultMasterKey: localCfgFast.vaultMasterKey,
          }),
          'utf8'
        ).toString('base64');
        await vmExec(
          slug,
          `node -e 'const fs=require("fs"),p=process.env.HOME+"/.ragy/config.json";let c={};try{c=JSON.parse(fs.readFileSync(p,"utf8"))}catch{};const u=JSON.parse(Buffer.from("${patchCfgB64}","base64").toString("utf8"));if(u.resticPassword)c.resticPassword=u.resticPassword;if(u.vaultMasterKey)c.vaultMasterKey=u.vaultMasterKey;fs.writeFileSync(p,JSON.stringify(c,null,2)+"\\n",{mode:0o600});'`,
          opts
        );
      }
      try {
        await ensureAgyPatchedOnVm(slug, opts);
      } catch (err) {
        onLine?.(
          'system',
          `[vm] Warning: agy patcher skipped (${err instanceof Error ? err.message : String(err)}).`
        );
      }
      onLine?.('system', '[vm] Running ragy pull --non-interactive to restore projects & ~/.gemini...');
      await vmExec(slug, '"$HOME/.local/bin/ragy" pull --non-interactive || true', opts);
      onLine?.('system', '[vm] Starting VM services (ragyd, cron, tmux agy)...');
      await startVmServices(slug, opts.backupIntervalMin ?? 180, opts);
      return;
    }
  }

  onLine?.('system', '[vm 2/8] Installing dependencies (git, tmux, curl, unzip, cron, python3, restic, rsync, unison, gh, Node.js 20+, agy, ragy)...');
  const installScript = buildVmDependencyInstallScript();

  const instRes = await vmExec(slug, installScript, opts);
  if (instRes.exitCode !== 0) {
    throw new RagyError({
      code: 'ERR_FREESTYLE_FAILED',
      message: `Dependency installation failed on VM '${slug}'.`,
      remediation: 'Check VM network access and re-run with --force.',
    });
  }

  await installRagyBinaryOnVm(slug, opts);
  await vmExec(slug, buildCaptureAptBaselineScript(), opts);

  onLine?.('system', '[vm 3/8] Bootstrapping VM agent with Control Plane...');
  const localCfg = await readLocalConfig();
  const localIdentity = await readDeviceIdentity();
  const workerUrl = (opts.workerUrl || localIdentity?.workerUrl || localCfg.workerUrl || '').replace(/\/$/, '');

  if (workerUrl && localIdentity) {
    const vmDeviceId = `vm_${slug}_${toHex(randomBytes(4))}`;
    const bootRes = await fetch(`${workerUrl}/api/pair/bootstrap`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${localIdentity.deviceToken}`,
      },
      body: JSON.stringify({
        deviceId: vmDeviceId,
        deviceName: `vm:${slug}`,
        role: 'vm',
        hostname: slug,
        os: 'linux',
        arch: 'x64',
        vmSlug: slug,
      }),
    });

    if (bootRes.ok) {
      const { deviceToken } = (await bootRes.json()) as { deviceToken: string };
      const vmIdentity: DeviceIdentity = {
        deviceId: vmDeviceId,
        deviceName: `vm:${slug}`,
        role: 'vm',
        workerUrl,
        deviceToken,
        pairedAt: new Date().toISOString(),
      };
      await pushFileToVm(slug, '$HOME/.ragy/device.json', JSON.stringify(vmIdentity, null, 2) + '\n', '600', opts);
    }

    const vmConfig: LocalConfig = {
      version: 2,
      workerUrl,
      vaultMasterKey: localCfg.vaultMasterKey,
      resticPassword: localCfg.resticPassword,
      defaultVmSlug: slug,
      largeFileThresholdMB: localCfg.largeFileThresholdMB,
      cachedProjects: localCfg.cachedProjects,
      cachedBuckets: localCfg.cachedBuckets,
      cachedVms: localCfg.cachedVms,
    };
    await pushFileToVm(slug, '$HOME/.ragy/config.json', JSON.stringify(vmConfig, null, 2) + '\n', '600', opts);

    onLine?.('system', '[vm 4/8] Restoring GitHub Auth Vault & Antigravity profiles...');
    const ghRes = await fetch(`${workerUrl}/api/github-vault?includeSecrets=1`, {
      headers: { Authorization: `Bearer ${localIdentity.deviceToken}` },
    });
    if (ghRes.ok) {
      const gh = (await ghRes.json()) as {
        configured: boolean;
        pat?: string;
        sshPrivateKey?: string;
        sshPublicKey?: string;
        gitconfig?: string;
      };
      if (gh.configured) {
        await vmExec(slug, 'mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"', opts);
        if (gh.sshPrivateKey) {
          await pushFileToVm(slug, '$HOME/.ssh/id_ed25519', gh.sshPrivateKey.trim() + '\n', '600', opts);
        }
        if (gh.sshPublicKey) {
          await pushFileToVm(slug, '$HOME/.ssh/id_ed25519.pub', gh.sshPublicKey.trim() + '\n', '644', opts);
        }
        if (gh.gitconfig) {
          await pushFileToVm(slug, '$HOME/.gitconfig', gh.gitconfig, '644', opts);
        }
        await vmExec(
          slug,
          'ssh-keyscan -t ed25519,rsa github.com gitlab.com > "$HOME/.ssh/known_hosts" 2>/dev/null && chmod 644 "$HOME/.ssh/known_hosts"',
          opts
        );
        if (gh.pat) {
          const patB64 = Buffer.from(gh.pat.trim() + '\n', 'utf8').toString('base64');
          await vmExec(
            slug,
            `echo '${patB64}' | base64 -d | gh auth login --with-token && gh auth setup-git`,
            opts
          );
        }
      }
    }

    // Restore Antigravity (agy) encrypted account bundles from Control Plane
    const stateRes = await fetch(`${workerUrl}/api/state`, {
      headers: { Authorization: `Bearer ${localIdentity.deviceToken}` },
    });
    if (stateRes.ok) {
      const stateData = (await stateRes.json()) as {
        accounts?: Array<{ name: string; active: boolean }>;
      };
      const accounts = stateData.accounts ?? [];
      if (accounts.length > 0) {
        await vmExec(slug, 'mkdir -p "$HOME/.ragy/profiles" && chmod 700 "$HOME/.ragy/profiles"', opts);
        let activeName: string | undefined;
        for (const acc of accounts) {
          const accRes = await fetch(`${workerUrl}/api/accounts/${encodeURIComponent(acc.name)}`, {
            headers: { Authorization: `Bearer ${localIdentity.deviceToken}` },
          });
          if (!accRes.ok) continue;
          const accData = (await accRes.json()) as { encryptedBundle?: string; active?: boolean };
          if (accData.encryptedBundle) {
            await pushFileToVm(
              slug,
              `$HOME/.ragy/profiles/${acc.name}/bundle.json`,
              accData.encryptedBundle,
              '600',
              opts
            );
          }
          if (acc.active || accData.active) {
            activeName = acc.name;
          }
        }
        if (activeName) {
          await pushFileToVm(slug, '$HOME/.ragy/profiles/.active', activeName + '\n', '600', opts);
          const safeActive = SlugSchema.parse(activeName);
          await vmExec(
            slug,
            `if [ -x "$HOME/.local/bin/ragy" ]; then "$HOME/.local/bin/ragy" account switch '${safeActive}' || true; fi`,
            opts
          );
        }
      }
    }
  }

  onLine?.('system', '[vm 5/8] Restoring ~/.gemini, IDE-to-CLI bridge, & $HOME symlink...');
  if (opts.originalHome) {
    const safeOrig = opts.originalHome.replace(/"/g, '\\"');
    await vmExec(
      slug,
      `if [ "${safeOrig}" != "$HOME" ] && [ ! -e "${safeOrig}" ]; then sudo mkdir -p "$(dirname "${safeOrig}")" && sudo ln -s "$HOME" "${safeOrig}"; fi`,
      opts
    );
  }

  onLine?.('system', '[vm 6/8] Creating ~/Projects, cloning Git projects, restoring non-Git folders, & injecting .env files...');
  await vmExec(
    slug,
    'mkdir -p "$HOME/Projects" && if [ -x "$HOME/.local/bin/ragy" ]; then "$HOME/.local/bin/ragy" pull --non-interactive || true; fi',
    opts
  );

  onLine?.('system', '[vm 7/8] Verifying open-antigravity-patcher on ~/.local/bin/agy...');
  try {
    await ensureAgyPatchedOnVm(slug, opts);
  } catch (err) {
    onLine?.(
      'system',
      `[vm] Warning: agy patcher skipped (${err instanceof Error ? err.message : String(err)}).`
    );
  }

  onLine?.('system', '[vm 8/8] Configuring flock-locked backup cron & starting tmux session agy...');
  await startVmServices(slug, opts.backupIntervalMin ?? 180, opts);
}

export async function ensureAgyPatchedOnVm(
  slug: string,
  opts: Pick<ProvisionVmOptions, 'freestyleApiKey' | 'onLine' | 'signal'>
): Promise<void> {
  const script = [
    'set -e',
    'PATCHER_DIR="$HOME/.ragy/eligibility-antigravity-patcher"',
    'mkdir -p "$HOME/.ragy"',
    'if [ -d "${PATCHER_DIR}/.git" ]; then',
    '  git -C "$PATCHER_DIR" remote set-url origin https://github.com/QNIX-Dev/eligibility-antigravity-patcher.git',
    '  git -C "$PATCHER_DIR" pull --ff-only >/dev/null 2>&1 || true',
    'else',
    '  rm -rf "$PATCHER_DIR"',
    '  git clone --depth=1 https://github.com/QNIX-Dev/eligibility-antigravity-patcher.git "$PATCHER_DIR"',
    'fi',
    'AGY_BIN="$HOME/.local/bin/agy"',
    'test -x "$AGY_BIN" || { echo "Error: $AGY_BIN not found or not executable" >&2; exit 1; }',
    'command -v python3 >/dev/null 2>&1 || { echo "Error: python3 not found" >&2; exit 1; }',
    'if python3 "${PATCHER_DIR}/manager.py" --path-cli "$AGY_BIN" status cli | grep -q "status: patched"; then',
    '  echo "[+] agy CLI is already patched."',
    'else',
    '  echo "[*] Patching agy CLI via QNIX-Dev/eligibility-antigravity-patcher..."',
    '  tmux kill-session -t agy 2>/dev/null || true',
    '  pkill -x agy 2>/dev/null || true',
    '  sleep 1',
    '  python3 "${PATCHER_DIR}/manager.py" --path-cli "$AGY_BIN" patch cli',
    '  python3 "${PATCHER_DIR}/manager.py" --path-cli "$AGY_BIN" status cli | grep -q "status: patched"',
    '  echo "[+] agy CLI patched successfully."',
    'fi',
  ].join('\n');
  let res = await vmExec(slug, script, opts);
  const patchOut = `${res.stdout}\n${res.stderr}`;
  if (
    res.exitCode !== 0 &&
    !opts.signal?.aborted &&
    !/gate signature not found|unsupported version/i.test(patchOut)
  ) {
    opts.onLine?.('system', '[vm] Retrying agy patcher once after transient failure...');
    res = await vmExec(slug, script, opts);
  }
  if (res.exitCode !== 0) {
    throw new RagyError({
      code: 'ERR_FREESTYLE_FAILED',
      message: `Failed to patch ~/.local/bin/agy on VM '${slug}' (exit ${res.exitCode}).`,
      remediation: 'Verify python3, git access to trustybird/AvenCores-open-antigravity-patcher, and ~/.local/bin/agy on the VM.',
    });
  }
}

export function buildVmStartServicesScript(intervalMin: 30 | 60 | 180): string {
  const cronExpr =
    intervalMin === 180 ? '0 */3 * * *' : intervalMin === 60 ? '0 * * * *' : '*/30 * * * *';
  return [
    'export PATH="$HOME/.local/bin:$PATH"',
    'sudo loginctl enable-linger "$USER" >/dev/null 2>&1 || true',
    'sudo service cron start >/dev/null 2>&1 || true',
    'if [ -x "$HOME/.local/bin/ragy" ]; then',
    `  CRON_LINE="${cronExpr} flock -n /tmp/ragy-backup.lock $HOME/.local/bin/ragy push --non-interactive >> $HOME/.ragy/backup.log 2>&1"`,
    '  (crontab -l 2>/dev/null | grep -vE "ragy (sync|push)"; echo "$CRON_LINE") | crontab -',
    '  mkdir -p "$HOME/.ragy"',
    '  if ! tmux has-session -t ragyd 2>/dev/null && ! pgrep -f "ragy.*daemon start" >/dev/null 2>&1; then',
    '    tmux new-session -d -s ragyd "\\"$HOME/.local/bin/ragy\\" daemon start >> \\"$HOME/.ragy/daemon.log\\" 2>&1"',
    '  fi',
    '  sleep 2',
    '  if tmux has-session -t ragyd 2>/dev/null || pgrep -f "ragy.*daemon start" >/dev/null 2>&1; then',
    '    echo "[ragyd] Daemon is running."',
    '  else',
    '    echo "[!] Warning: ragyd did not stay running; check ~/.ragy/daemon.log"',
    '  fi',
    'else',
    '  echo "[!] Skipping cron registration: $HOME/.local/bin/ragy not found."',
    'fi',
    'if tmux has-session -t agy 2>/dev/null; then',
    '  echo "[tmux] session agy is already running."',
    'else',
    '  tmux new-session -d -s agy "while true; do \\"$HOME/.local/bin/agy\\" --remote-control; sleep 3; done"',
    '  echo "[tmux] Started session agy running: agy --remote-control (auto-restart)"',
    'fi',
  ].join('\n');
}

async function startVmServices(
  slug: string,
  intervalMin: 30 | 60 | 180,
  opts: Pick<ProvisionVmOptions, 'freestyleApiKey' | 'onLine' | 'signal'>
): Promise<void> {
  await vmExec(slug, buildVmStartServicesScript(intervalMin), opts);
}

export async function getVmLiveStatus(
  slug: string,
  opts: Pick<ProvisionVmOptions, 'freestyleApiKey' | 'onLine' | 'signal'>
): Promise<{ stdout: string; exitCode: number }> {
  const validSlug = SlugSchema.parse(slug);
  return vmExec(
    validSlug,
    [
      'echo "User: $(whoami) | Home: $HOME"',
      'if tmux has-session -t agy 2>/dev/null; then echo "tmux [agy]: RUNNING"; else echo "tmux [agy]: NOT RUNNING"; fi',
      'echo "Cron:"; crontab -l 2>/dev/null | grep -E "ragy (sync|push)" || echo "  (none)"',
      'echo "Last backup:"; tail -n 5 "$HOME/.ragy/backup.log" 2>/dev/null || echo "  (no log yet)"',
    ].join('\n'),
    opts
  );
}
