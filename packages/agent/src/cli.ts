#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { Command } from 'commander';
import {
  formatErrorMessage,
  Project,
  randomBytes,
  SlugSchema,
  toHex,
} from '@remote-agy/core';
import {
  addAgyAccountInteractive,
  listAgyProfiles,
  saveAgyProfile,
  switchAgyProfile,
  restartAgyTmux,
} from './auth-vault.js';
import {
  ensureRagyDirs,
  getSocketPath,
  readDeviceIdentity,
  readLocalConfig,
  writeDeviceIdentity,
  writeLocalConfig,
} from './config.js';
import { RagyDaemon } from './daemon.js';
import { runDoctor } from './doctor.js';
import { diffEnvContent, discoverEnvFiles, sealEnvFile, syncProjectEnvFiles, unsealEnvBlob, writeRestoredEnvFile } from './env-vault.js';
import { execCmd } from './exec.js';
import { pullGeminiState, pushGeminiState } from './gemini-sync.js';
import { inspectGitProject, syncFolderProject, syncGitProject } from './git-sync.js';
import { buildExpandedPath, ensureClientPrerequisites } from './prereqs.js';
import { resolveBucket } from './r2-router.js';
import { resticBucketRawStats, resticForgetPrune, resticListSnapshots } from './restic.js';
import { ensureCliSymlinks, formatSetupSummaryBox, runFullSetup } from './setup.js';
import { getVmLiveStatus, provisionFreestyleVm, resolvePrimaryVmSlug } from './vm-provisioner.js';

const program = new Command();

function out(data: unknown, asJson: boolean, humanText: string) {
  if (asJson) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  } else {
    process.stdout.write(humanText + '\n');
  }
}

async function queryDaemonIpc(cmd: string, params?: Record<string, unknown>): Promise<{ ok: boolean; [k: string]: unknown } | null> {
  const sockPath = getSocketPath();
  return new Promise((resolve) => {
    const client = net.createConnection(sockPath);
    let settled = false;
    client.on('connect', () => {
      client.write(JSON.stringify({ cmd, params }) + '\n');
    });
    client.on('data', (chunk) => {
      if (settled) return;
      settled = true;
      client.end();
      try {
        resolve(JSON.parse(chunk.toString('utf8')));
      } catch {
        resolve(null);
      }
    });
    client.on('error', () => {
      if (!settled) {
        settled = true;
        resolve(null);
      }
    });
    setTimeout(() => {
      if (!settled) {
        settled = true;
        client.destroy();
        resolve(null);
      }
    }, 1500);
  });
}

program
  .name('ragy')
  .description('remote-agy v0.12.0 — Git-like sync & remote control for Antigravity CLI')
  .version('0.12.0')
  .option('--json', 'Output structured JSON', false)
  .option('--dry-run', 'Preview actions without modifying state', false)
  .option('--non-interactive', 'Skip confirmation prompts', false)
  .option('-y, --yes', 'Alias for --non-interactive', false)
  .option('--force', 'Force overwrite or bypass large-file guard', false);

async function runPairFlow(cmdOpts: { worker?: string; role: string; name: string }, asJson: boolean): Promise<string> {
  const cfg = await readLocalConfig();
  const workerUrl = (cmdOpts.worker || cfg.workerUrl || '').replace(/\/$/, '');
  if (!workerUrl) {
    throw new Error('Worker URL is required. Run `ragy init` or pass `--worker <url>`.');
  }

  const deviceId = `dev_${toHex(randomBytes(8))}`;
  const res = await fetch(`${workerUrl}/api/pair/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceId,
      deviceName: cmdOpts.name,
      role: cmdOpts.role === 'vm' ? 'vm' : 'client',
      hostname: os.hostname(),
      os: os.platform(),
      arch: os.arch(),
    }),
  });

  if (!res.ok) throw new Error(`Pairing request failed (${res.status})`);
  const { code, expiresAt } = (await res.json()) as { code: string; expiresAt: string };

  if (!asJson) {
    process.stdout.write(`\n  Pairing Code: [ ${code} ]\n  Approve this code in the Web UI before ${expiresAt}\n  Waiting for approval...\n`);
  }

  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    const poll = await fetch(`${workerUrl}/api/pair/poll?code=${encodeURIComponent(code)}`);
    if (!poll.ok) continue;
    const body = (await poll.json()) as { status: string; deviceToken?: string };
    if (body.status === 'approved' && body.deviceToken) {
      await writeDeviceIdentity({
        deviceId,
        deviceName: cmdOpts.name,
        role: cmdOpts.role === 'vm' ? 'vm' : 'client',
        workerUrl,
        deviceToken: body.deviceToken,
        pairedAt: new Date().toISOString(),
      });
      return deviceId;
    }
  }
  throw new Error('Pairing timed out.');
}

async function writeSystemdServiceUnit(execPath: string, scriptPath: string): Promise<string> {
  const serviceDir = path.join(os.homedir(), '.config', 'systemd', 'user');
  await fs.mkdir(serviceDir, { recursive: true });
  const expandedPath = await buildExpandedPath();
  const home = os.homedir();
  const xdgConfigHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  const unit = `[Unit]
Description=remote-agy background daemon (ragyd)
After=network-online.target

[Service]
Environment="HOME=${home}"
Environment="XDG_CONFIG_HOME=${xdgConfigHome}"
Environment="PATH=${expandedPath}"
ExecStart=${execPath} ${scriptPath} daemon start
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`;
  const unitPath = path.join(serviceDir, 'ragyd.service');
  await fs.writeFile(unitPath, unit, 'utf8');
  await execCmd('systemctl', ['--user', 'daemon-reload']).catch(() => {});
  return unitPath;
}

async function installAndStartDaemon(): Promise<'systemd' | 'background' | 'already-running'> {
  const running = await queryDaemonIpc('status');
  if (running?.ok) return 'already-running';

  const execPath = process.execPath;
  const scriptPath = await fs.realpath(process.argv[1]!);

  if (os.platform() === 'linux') {
    try {
      await writeSystemdServiceUnit(execPath, scriptPath);
      const res = await execCmd('systemctl', ['--user', 'enable', '--now', 'ragyd.service']);
      if (res.exitCode === 0) return 'systemd';
    } catch {
      // Fall back to detached background process
    }
  }

  const child = spawn(execPath, [scriptPath, 'daemon', 'start'], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  return 'background';
}

async function runInitFlow(options: {
  bootstrap?: boolean;
  worker?: string;
  role?: string;
  name?: string;
}): Promise<void> {
  const opts = program.opts<{ json: boolean; dryRun: boolean; nonInteractive: boolean; yes: boolean; force: boolean }>();
  await ensureRagyDirs();
  const cfg = await readLocalConfig();
  if (options.worker) cfg.workerUrl = options.worker;

  if (!opts.nonInteractive && !opts.yes) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const workerUrl = await rl.question(
        `Cloudflare Worker URL (local dev: http://localhost:8787) [${cfg.workerUrl || 'https://remote-agy.workers.dev'}]: `
      );
      if (workerUrl.trim()) cfg.workerUrl = workerUrl.trim();
      else if (!cfg.workerUrl) cfg.workerUrl = 'https://remote-agy.workers.dev';

      const vaultKey = await rl.question('Vault Master Key (for AES-256-GCM .env encryption): ');
      if (vaultKey.trim()) cfg.vaultMasterKey = vaultKey.trim();

      const resticPass = await rl.question('Restic Repository Password (leave blank to reuse Vault Key): ');
      if (resticPass.trim()) cfg.resticPassword = resticPass.trim();
      else if (!cfg.resticPassword && cfg.vaultMasterKey) cfg.resticPassword = cfg.vaultMasterKey;

      const fsKey = await rl.question('Freestyle API Key (optional): ');
      if (fsKey.trim()) cfg.freestyleApiKey = fsKey.trim();

      const vmSlug = await rl.question(`Default Freestyle VM slug [${cfg.defaultVmSlug || 'agy-vm'}]: `);
      if (vmSlug.trim()) cfg.defaultVmSlug = SlugSchema.parse(vmSlug.trim());
    } finally {
      rl.close();
    }
  } else if (!cfg.workerUrl) {
    cfg.workerUrl = 'https://remote-agy.workers.dev';
  }

  const prerequisites = await ensureClientPrerequisites(
    { dryRun: opts.dryRun },
    {
      onLog: (msg) => {
        if (!opts.json) process.stderr.write(msg + '\n');
      },
    }
  );

  await writeLocalConfig(cfg);

  // Create ~/.local/bin/{ragy,remote-agy} symlinks
  await ensureCliSymlinks(process.argv[1]);
  const binDir = path.join(os.homedir(), '.local', 'bin');

  if (!options.bootstrap) {
    out(
      {
        ok: true,
        configSaved: true,
        symlinks: [path.join(binDir, 'ragy'), path.join(binDir, 'remote-agy')],
        prerequisites,
      },
      opts.json,
      `[+] Configuration saved to ~/.ragy/config.json (0600)\n[+] Symlinks created in ${binDir}/{ragy,remote-agy}`
    );
    return;
  }

  const existingIdentity = await readDeviceIdentity();
  let deviceId = existingIdentity?.deviceId;
  if (!existingIdentity || opts.force) {
    if (!opts.dryRun) {
      deviceId = await runPairFlow(
        {
          worker: options.worker || cfg.workerUrl,
          role: options.role || 'client',
          name: options.name || os.hostname(),
        },
        opts.json
      );
    }
  }

  const daemonMode = opts.dryRun ? 'dry-run' : await installAndStartDaemon();
  const webUiUrl = (cfg.workerUrl || 'https://remote-agy.workers.dev').replace(/\/$/, '');

  out(
    {
      ok: true,
      bootstrapped: true,
      configSaved: true,
      symlinks: [path.join(binDir, 'ragy'), path.join(binDir, 'remote-agy')],
      prerequisites,
      deviceId: deviceId ?? null,
      daemon: daemonMode,
      webUiUrl,
    },
    opts.json,
    [
      `[+] Configuration saved to ~/.ragy/config.json (0600)`,
      `[+] Symlinks created in ${binDir}/{ragy,remote-agy}`,
      deviceId ? `[+] Device paired (${deviceId})` : `[!] Device pairing skipped (--dry-run)`,
      `[+] Daemon status: ${daemonMode}`,
      `[+] Open the Web UI to manage R2 buckets, Env Vault, GitHub Vault, agy accounts, projects, and VMs:`,
      `    ${webUiUrl}`,
    ].join('\n')
  );
}

program
  .command('init')
  .description('Interactive setup wizard & install ~/.local/bin/{ragy,remote-agy} symlinks')
  .option('--bootstrap', 'Also pair device, start daemon, and print Web UI URL', false)
  .action(async (cmdOpts: { bootstrap: boolean }) => {
    await runInitFlow({ bootstrap: cmdOpts.bootstrap });
  });

async function handleFullSetupCommand(cmdOpts: { worker?: string; role: string; name: string }) {
  const gOpts = program.opts<{ json: boolean; dryRun: boolean; force: boolean }>();
  const summary = await runFullSetup(
    {
      worker: cmdOpts.worker,
      role: cmdOpts.role,
      name: cmdOpts.name,
      dryRun: gOpts.dryRun,
      force: gOpts.force,
      json: gOpts.json,
    },
    {
      installDaemon: installAndStartDaemon,
      entryScriptPath: process.argv[1],
    }
  );
  out(summary, gOpts.json, '\n' + formatSetupSummaryBox(summary));
}

program
  .command('setup')
  .description('Zero-friction single-command setup: prerequisites, Cloudflare login, R2, Worker, Web UI, pairing & daemon')
  .option('--worker <url>', 'Worker URL override')
  .option('--role <role>', 'Device role: client or vm', 'client')
  .option('--name <name>', 'Device display name', os.hostname())
  .action(handleFullSetupCommand);

program
  .command('bootstrap')
  .description('Alias for `ragy setup` — full-stack automated provisioning, deploy, pairing & daemon')
  .option('--worker <url>', 'Worker URL override')
  .option('--role <role>', 'Device role: client or vm', 'client')
  .option('--name <name>', 'Device display name', os.hostname())
  .action(handleFullSetupCommand);

program
  .command('pair')
  .description('Pair this machine with the Cloudflare Worker via 6-digit code')
  .option('--worker <url>', 'Worker URL override')
  .option('--role <role>', 'Device role: client or vm', 'client')
  .option('--name <name>', 'Device display name', os.hostname())
  .action(async (cmdOpts: { worker?: string; role: string; name: string }) => {
    const gOpts = program.opts<{ json: boolean }>();
    const deviceId = await runPairFlow(cmdOpts, gOpts.json);
    out({ ok: true, deviceId }, gOpts.json, `[+] Device paired successfully! Identity saved to ~/.ragy/device.json (0600).`);
  });

const daemonCmd = program.command('daemon').description('Manage background daemon (ragyd)');

daemonCmd
  .command('start')
  .description('Start daemon in foreground')
  .action(async () => {
    const daemon = new RagyDaemon({ onLog: (m) => process.stdout.write(`[ragyd] ${m}\n`) });
    process.on('SIGINT', () => void daemon.stop().then(() => process.exit(0)));
    process.on('SIGTERM', () => void daemon.stop().then(() => process.exit(0)));
    await daemon.start();
  });

daemonCmd
  .command('status')
  .description('Check daemon status via local IPC socket or systemd')
  .action(async () => {
    const gOpts = program.opts<{ json: boolean }>();
    const res = await queryDaemonIpc('status');
    if (res) {
      out(
        res,
        gOpts.json,
        `[+] ragyd is RUNNING (wsConnected=${String(res.wsConnected)})`
      );
      return;
    }
    if (os.platform() === 'linux') {
      const sys = await execCmd('systemctl', ['--user', 'is-active', 'ragyd.service']).catch(() => null);
      if (sys && sys.exitCode === 0 && sys.stdout.trim() === 'active') {
        out(
          { ok: true, running: true, systemd: true },
          gOpts.json,
          '[+] ragyd is RUNNING (via systemd ragyd.service)'
        );
        return;
      }
    }
    out({ ok: false, running: false }, gOpts.json, '[-] ragyd is NOT RUNNING');
  });

daemonCmd
  .command('stop')
  .description('Stop running background daemon')
  .action(async () => {
    const gOpts = program.opts<{ json: boolean }>();
    if (os.platform() === 'linux') {
      await execCmd('systemctl', ['--user', 'stop', 'ragyd.service']).catch(() => {});
    }
    const res = await queryDaemonIpc('stop');
    out(res ?? { ok: true }, gOpts.json, '[+] ragyd stopped.');
  });

daemonCmd
  .command('restart')
  .description('Restart background daemon')
  .action(async () => {
    const gOpts = program.opts<{ json: boolean }>();
    if (os.platform() === 'linux') {
      const sys = await execCmd('systemctl', ['--user', 'restart', 'ragyd.service']).catch(() => null);
      if (sys && sys.exitCode === 0) {
        out({ ok: true, mode: 'systemd' }, gOpts.json, '[+] ragyd restarted (systemd).');
        return;
      }
    }
    const stopped = await queryDaemonIpc('stop');
    if (stopped?.ok) {
      await new Promise((r) => setTimeout(r, 400));
    }
    const mode = await installAndStartDaemon();
    out({ ok: true, mode }, gOpts.json, `[+] ragyd restarted (${mode}).`);
  });

daemonCmd
  .command('install-service')
  .description('Install systemd user service on Linux')
  .action(async () => {
    const gOpts = program.opts<{ json: boolean }>();
    const execPath = process.execPath;
    const scriptPath = await fs.realpath(process.argv[1]!);
    const unitPath = await writeSystemdServiceUnit(execPath, scriptPath);
    await execCmd('systemctl', ['--user', 'enable', '--now', 'ragyd.service']);
    out({ ok: true, unitPath }, gOpts.json, `[+] Installed and started systemd user service: ${unitPath}`);
  });

async function runCliSync(direction: 'sync' | 'push' | 'pull') {
  const gOpts = program.opts<{ json: boolean; dryRun: boolean; force: boolean }>();
  const jobType = direction === 'sync' ? 'sync_all' : direction;
  const ipcRes = await queryDaemonIpc('dispatch', {
    jobType,
    dryRun: gOpts.dryRun,
    force: gOpts.force,
  });
  if (ipcRes?.ok) {
    out(
      { ok: true, forwardedToDaemon: true, jobId: ipcRes.jobId, direction },
      gOpts.json,
      `[+] Dispatched '${direction}' to running ragyd daemon (jobId=${String(ipcRes.jobId)}; live logs streaming to Web UI).`
    );
    return;
  }

  const cfg = await readLocalConfig();
  const identity = await readDeviceIdentity();
  const resticPass = cfg.resticPassword || cfg.vaultMasterKey || 'remote-agy-default';

  let projects: Project[] = cfg.cachedProjects;
  let buckets = cfg.cachedBuckets;

  if (identity) {
    try {
      const [stateRes, credRes] = await Promise.all([
        fetch(`${identity.workerUrl.replace(/\/$/, '')}/api/state`, {
          headers: { Authorization: `Bearer ${identity.deviceToken}` },
        }),
        fetch(`${identity.workerUrl.replace(/\/$/, '')}/api/buckets/credentials`, {
          headers: { Authorization: `Bearer ${identity.deviceToken}` },
        }),
      ]);
      if (stateRes.ok) {
        const s = (await stateRes.json()) as { projects?: Project[] };
        if (s.projects) projects = s.projects;
      }
      if (credRes.ok) {
        const c = (await credRes.json()) as { buckets?: typeof buckets };
        if (c.buckets) buckets = c.buckets;
      }
      cfg.cachedProjects = projects;
      cfg.cachedBuckets = buckets;
      await writeLocalConfig(cfg);
    } catch {
      process.stderr.write('[!] Worker unreachable; using offline cached metadata.\n');
    }
  }

  const primary = resolveBucket(buckets);
  const onLine = (_s: string, line: string) => {
    if (!gOpts.json) process.stdout.write(`  ${line}\n`);
  };

  const protectedSet = new Set((cfg.preserveWorkspaces ?? []).map((w) => w.toLowerCase()));
  for (const p of projects) {
    const projectDir = identity?.role === 'vm' ? (p.vmPath || p.localPath) : p.localPath;
    if (
      protectedSet.has(p.name.toLowerCase()) ||
      protectedSet.has(path.basename(projectDir).toLowerCase())
    ) {
      onLine('system', `[protect] Skipping protected local workspace '${p.name}' (${projectDir}).`);
      continue;
    }
    const effectiveProject = projectDir === p.localPath ? p : { ...p, localPath: projectDir };
    try {
      if (p.type === 'git') {
        if (!p.originUrl && (direction === 'push' || direction === 'sync') && identity && !gOpts.dryRun) {
          const remoteRes = await execCmd('git', ['-C', projectDir, 'remote', 'get-url', 'origin']).catch(() => null);
          const detectedUrl = remoteRes?.exitCode === 0 ? remoteRes.stdout.trim() : '';
          if (detectedUrl) {
            p.originUrl = detectedUrl;
            await fetch(`${identity.workerUrl.replace(/\/$/, '')}/api/projects/${encodeURIComponent(p.id)}`, {
              method: 'PATCH',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${identity.deviceToken}`,
              },
              body: JSON.stringify({ originUrl: detectedUrl }),
            }).catch(() => {});
            onLine('system', `[git] Auto-populated originUrl for '${p.name}': ${detectedUrl}`);
          }
        }
        await syncGitProject({ project: effectiveProject, direction, dryRun: gOpts.dryRun, onLine });
      } else {
        const b = resolveBucket(buckets, p.bucketId);
        await syncFolderProject({
          project: effectiveProject,
          bucket: b,
          resticPassword: resticPass,
          direction: direction === 'pull' || (direction === 'sync' && identity?.role === 'client') ? 'pull' : 'push',
          largeFileThresholdMB: cfg.largeFileThresholdMB,
          dryRun: gOpts.dryRun,
          force: gOpts.force,
          onLine,
        });
      }

      if (identity && cfg.vaultMasterKey && !gOpts.dryRun) {
        await syncProjectEnvFiles({
          project: p,
          projectDir,
          direction,
          role: identity.role,
          workerUrl: identity.workerUrl,
          deviceToken: identity.deviceToken,
          deviceId: identity.deviceId,
          vaultMasterKey: cfg.vaultMasterKey,
          onLine,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onLine('stderr', `[!] Failed to ${direction} project '${p.name}': ${msg}`);
      continue;
    }
  }

  const pathMappings = projects
    .filter((p) => p.vmPath && p.localPath && p.vmPath !== p.localPath)
    .map((p) =>
      identity?.role === 'vm'
        ? { from: p.localPath, to: p.vmPath! }
        : { from: p.vmPath!, to: p.localPath }
    );

  if (direction === 'pull' || (direction === 'sync' && identity?.role === 'client')) {
    await pullGeminiState({
      bucket: primary,
      resticPassword: resticPass,
      dryRun: gOpts.dryRun,
      preserveWorkspaces: cfg.preserveWorkspaces,
      pathMappings,
      onLine,
    });
    if (!gOpts.dryRun && identity?.role === 'vm') {
      await restartAgyTmux(onLine);
    }
  } else {
    await pushGeminiState({ bucket: primary, resticPassword: resticPass, dryRun: gOpts.dryRun, onLine });
  }

  out({ ok: true, direction, projectsSynced: projects.length }, gOpts.json, `[+] ${direction} completed.`);
}

program.command('sync').option('--non-interactive', 'Skip confirmation prompts').option('-y, --yes', 'Alias for --non-interactive').description('Smart bidirectional sync').action(() => runCliSync('sync'));
program.command('push').option('--non-interactive', 'Skip confirmation prompts').option('-y, --yes', 'Alias for --non-interactive').description('Push local projects, .env & ~/.gemini to R2/Git').action(() => runCliSync('push'));
program.command('pull').option('--non-interactive', 'Skip confirmation prompts').option('-y, --yes', 'Alias for --non-interactive').description('Pull Git, .env & ~/.gemini from R2/Git').action(() => runCliSync('pull'));

const envCmd = program.command('env').description('Manage encrypted .env files via Env Vault');

envCmd
  .command('list [project]')
  .action(async (projectName?: string) => {
    const gOpts = program.opts<{ json: boolean }>();
    const cfg = await readLocalConfig();
    const targets = projectName
      ? cfg.cachedProjects.filter((p) => p.name === projectName || p.id === projectName)
      : cfg.cachedProjects;
    const summary: Array<{ project: string; files: string[] }> = [];
    for (const p of targets) {
      summary.push({ project: p.name, files: await discoverEnvFiles(p.localPath, p.envFiles) });
    }
    out(
      summary,
      gOpts.json,
      summary.map((s) => `${s.project}: ${s.files.join(', ') || '(none)'}`).join('\n')
    );
  });

envCmd
  .command('diff <project>')
  .action(async (projectName: string) => {
    const gOpts = program.opts<{ json: boolean }>();
    const cfg = await readLocalConfig();
    const identity = await readDeviceIdentity();
    const proj = cfg.cachedProjects.find((p) => p.name === projectName || p.id === projectName);
    if (!proj) throw new Error(`Project '${projectName}' not found in local cache.`);
    if (!identity || !cfg.vaultMasterKey) throw new Error('Device must be paired and Vault Master Key set.');

    const res = await fetch(`${identity.workerUrl.replace(/\/$/, '')}/api/env/${proj.id}`, {
      headers: { Authorization: `Bearer ${identity.deviceToken}` },
    });
    const { blobs } = (await res.json()) as { blobs: Array<Parameters<typeof unsealEnvBlob>[0]> };
    const localFiles = await discoverEnvFiles(proj.localPath, proj.envFiles);
    const allFiles = new Set([...localFiles, ...blobs.map((b) => b.filename)]);
    const report: Record<string, unknown> = {};

    for (const fn of allFiles) {
      let localRaw = '';
      try {
        localRaw = await fs.readFile(path.join(proj.localPath, fn), 'utf8');
      } catch {
        // missing locally
      }
      const blob = blobs.find((b) => b.filename === fn);
      const vaultRaw = blob ? await unsealEnvBlob(blob, cfg.vaultMasterKey) : '';
      report[fn] = diffEnvContent(localRaw, vaultRaw);
    }

    out(report, gOpts.json, JSON.stringify(report, null, 2));
  });

envCmd
  .command('push [project]')
  .action(async (projectName?: string) => {
    const gOpts = program.opts<{ json: boolean }>();
    const cfg = await readLocalConfig();
    const identity = await readDeviceIdentity();
    if (!identity || !cfg.vaultMasterKey) throw new Error('Device must be paired and Vault Master Key set.');
    const targets = projectName
      ? cfg.cachedProjects.filter((p) => p.name === projectName || p.id === projectName)
      : cfg.cachedProjects;

    for (const p of targets) {
      const files = await discoverEnvFiles(p.localPath, p.envFiles);
      for (const fn of files) {
        const blob = await sealEnvFile({
          projectId: p.id,
          projectDir: p.localPath,
          filename: fn,
          vaultMasterKey: cfg.vaultMasterKey,
          deviceId: identity.deviceId,
        });
        await fetch(`${identity.workerUrl.replace(/\/$/, '')}/api/env/${p.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${identity.deviceToken}` },
          body: JSON.stringify(blob),
        });
      }
    }
    out({ ok: true }, gOpts.json, '[+] Encrypted .env files pushed to Env Vault.');
  });

envCmd
  .command('pull [project]')
  .action(async (projectName?: string) => {
    const gOpts = program.opts<{ json: boolean }>();
    const cfg = await readLocalConfig();
    const identity = await readDeviceIdentity();
    if (!identity || !cfg.vaultMasterKey) throw new Error('Device must be paired and Vault Master Key set.');
    const targets = projectName
      ? cfg.cachedProjects.filter((p) => p.name === projectName || p.id === projectName)
      : cfg.cachedProjects;

    for (const p of targets) {
      const res = await fetch(`${identity.workerUrl.replace(/\/$/, '')}/api/env/${p.id}`, {
        headers: { Authorization: `Bearer ${identity.deviceToken}` },
      });
      if (!res.ok) continue;
      const { blobs } = (await res.json()) as { blobs: Array<Parameters<typeof unsealEnvBlob>[0]> };
      for (const b of blobs) {
        const plain = await unsealEnvBlob(b, cfg.vaultMasterKey);
        await writeRestoredEnvFile(p.localPath, b.filename, plain);
      }
    }
    out({ ok: true }, gOpts.json, '[+] Restored .env files from Env Vault (mode 0600).');
  });

const vmCmd = program.command('vm').description('Manage Freestyle cloud VMs');

vmCmd.command('list').action(async () => {
  const gOpts = program.opts<{ json: boolean }>();
  const cfg = await readLocalConfig();
  out(cfg.cachedVms, gOpts.json, cfg.cachedVms.map((v) => `${v.slug} [${v.status}]${v.primary ? ' *primary' : ''}`).join('\n') || '(no VMs cached)');
});

vmCmd
  .command('provision [slug]')
  .alias('create')
  .action(async (slug?: string) => {
    const gOpts = program.opts<{ json: boolean; force: boolean }>();
    const cfg = await readLocalConfig();
    const identity = await readDeviceIdentity().catch(() => null);
    const targetSlug = await resolvePrimaryVmSlug(slug, cfg, identity);
    await provisionFreestyleVm({
      slug: targetSlug,
      freestyleApiKey: cfg.freestyleApiKey,
      force: gOpts.force,
      originalHome: os.homedir(),
      onLine: (_s, line) => {
        if (!gOpts.json) process.stdout.write(`  ${line}\n`);
      },
    });
    out({ ok: true, slug: targetSlug }, gOpts.json, `[+] VM '${targetSlug}' provisioned and running.`);
  });

vmCmd.command('status [slug]').action(async (slug?: string) => {
  const gOpts = program.opts<{ json: boolean }>();
  const cfg = await readLocalConfig();
  const identity = await readDeviceIdentity().catch(() => null);
  const targetSlug = await resolvePrimaryVmSlug(slug, cfg, identity);
  const res = await getVmLiveStatus(targetSlug, { freestyleApiKey: cfg.freestyleApiKey });
  out({ slug: targetSlug, output: res.stdout }, gOpts.json, res.stdout);
});

vmCmd.command('ssh [slug]').action(async (slug?: string) => {
  const cfg = await readLocalConfig();
  const identity = await readDeviceIdentity().catch(() => null);
  const targetSlug = await resolvePrimaryVmSlug(slug, cfg, identity);
  await execCmd('freestyle', ['vm', 'ssh', targetSlug, '--real-ssh'], {
    env: cfg.freestyleApiKey ? { FREESTYLE_API_KEY: cfg.freestyleApiKey } : {},
    onLine: (_s, l) => process.stdout.write(l + '\n'),
  });
});

vmCmd.command('backup [slug]').action(async (slug?: string) => {
  const gOpts = program.opts<{ json: boolean }>();
  const cfg = await readLocalConfig();
  const identity = await readDeviceIdentity().catch(() => null);
  const targetSlug = await resolvePrimaryVmSlug(slug, cfg, identity);
  const res = await execCmd(
    'freestyle',
    ['vm', 'exec', targetSlug, '--', 'bash', '-lc', '$HOME/.local/bin/ragy push --non-interactive'],
    {
      env: cfg.freestyleApiKey ? { FREESTYLE_API_KEY: cfg.freestyleApiKey } : {},
      onLine: (_s, l) => {
        if (!gOpts.json) process.stdout.write(`  ${l}\n`);
      },
    }
  );
  out({ ok: res.exitCode === 0, slug: targetSlug }, gOpts.json, `[+] Backup triggered on '${targetSlug}'.`);
});

vmCmd.command('migrate <newSlug>').action(async (newSlug: string) => {
  const gOpts = program.opts<{ json: boolean }>();
  const cfg = await readLocalConfig();
  const oldSlug = cfg.defaultVmSlug;
  if (oldSlug) {
    await execCmd('freestyle', ['vm', 'exec', oldSlug, '--', 'bash', '-lc', '$HOME/.local/bin/ragy push --non-interactive'], {
      env: cfg.freestyleApiKey ? { FREESTYLE_API_KEY: cfg.freestyleApiKey } : {},
    }).catch(() => {});
  }
  await provisionFreestyleVm({
    slug: newSlug,
    freestyleApiKey: cfg.freestyleApiKey,
    originalHome: os.homedir(),
    onLine: (_s, l) => {
      if (!gOpts.json) process.stdout.write(`  ${l}\n`);
    },
  });
  cfg.defaultVmSlug = SlugSchema.parse(newSlug);
  await writeLocalConfig(cfg);
  out({ ok: true, newSlug }, gOpts.json, `[+] Migrated primary VM to '${newSlug}'.`);
});

const accCmd = program.command('account').description('Safe multi-account Antigravity Pro switcher');

accCmd.command('list').action(async () => {
  const gOpts = program.opts<{ json: boolean }>();
  const profiles = await listAgyProfiles();
  out(
    profiles,
    gOpts.json,
    profiles.map((p) => `${p.active ? '* ' : '  '}${p.name} (${p.fileCount} files)`).join('\n') || '(no saved profiles)'
  );
});

accCmd.command('save <name>').action(async (name: string) => {
  const gOpts = program.opts<{ json: boolean }>();
  const cfg = await readLocalConfig();
  const saved = await saveAgyProfile(name, cfg.vaultMasterKey);
  out(saved.profile, gOpts.json, `[+] Saved Antigravity profile '${name}' (${saved.profile.fileCount} files).`);
});

accCmd.command('switch <name>').action(async (name: string) => {
  const gOpts = program.opts<{ json: boolean }>();
  await switchAgyProfile(name, (_s, l) => {
    if (!gOpts.json) process.stdout.write(`  ${l}\n`);
  });
  out({ ok: true, active: name }, gOpts.json, `[+] Switched active account to '${name}'.`);
});

accCmd.command('add <name>').action(async (name: string) => {
  const gOpts = program.opts<{ json: boolean }>();
  const prof = await addAgyAccountInteractive({
    name,
    onOAuthUrl: (u) => process.stdout.write(`\n  [OAUTH] Open URL: ${u}\n\n`),
    onLine: (_s, l) => {
      if (!gOpts.json) process.stdout.write(`  ${l}\n`);
    },
  });
  out(prof, gOpts.json, `[+] Added and activated account '${name}'.`);
});

const storageCmd = program.command('storage').description('Manage multi-account Cloudflare R2 pool');

storageCmd.command('list').action(async () => {
  const gOpts = program.opts<{ json: boolean }>();
  const cfg = await readLocalConfig();
  out(
    cfg.cachedBuckets.map(({ accessKeyId: _a, secretAccessKey: _s, ...rest }) => rest),
    gOpts.json,
    cfg.cachedBuckets
      .map((b) => `${b.isPrimary ? '* ' : '  '}${b.label} (${b.bucketName}) — ${(b.usedBytes / 1024 ** 3).toFixed(2)}/${b.quotaLimitGB} GB`)
      .join('\n') || '(no buckets cached)'
  );
});

storageCmd
  .command('add')
  .description('Register a new Cloudflare R2 bucket in the Storage Pool')
  .option('--label <label>', 'Bucket label')
  .option('--account-id <id>', 'Cloudflare Account ID')
  .option('--bucket <name>', 'R2 bucket name')
  .option('--access-key <key>', 'R2 Access Key ID')
  .option('--secret-key <secret>', 'R2 Secret Access Key')
  .option('--quota <gb>', 'Quota limit in GB', '9.5')
  .option('--primary', 'Set as primary bucket', false)
  .action(async (cmdOpts: {
    label?: string;
    accountId?: string;
    bucket?: string;
    accessKey?: string;
    secretKey?: string;
    quota: string;
    primary: boolean;
  }) => {
    const gOpts = program.opts<{ json: boolean; nonInteractive: boolean; yes: boolean }>();
    const identity = await readDeviceIdentity();
    if (!identity) throw new Error('Device must be paired first (`ragy pair`).');

    let { label, accountId, bucket, accessKey, secretKey } = cmdOpts;
    if (!gOpts.nonInteractive && !gOpts.yes && (!label || !accountId || !bucket || !accessKey || !secretKey)) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        label = label || (await rl.question('Bucket Label (e.g. Primary R2): '));
        accountId = accountId || (await rl.question('Cloudflare Account ID: '));
        bucket = bucket || (await rl.question('R2 Bucket Name: '));
        accessKey = accessKey || (await rl.question('R2 Access Key ID: '));
        secretKey = secretKey || (await rl.question('R2 Secret Access Key: '));
      } finally {
        rl.close();
      }
    }

    const res = await fetch(`${identity.workerUrl.replace(/\/$/, '')}/api/buckets`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${identity.deviceToken}`,
      },
      body: JSON.stringify({
        label,
        accountId,
        bucketName: bucket,
        accessKeyId: accessKey,
        secretAccessKey: secretKey,
        quotaLimitGB: Number(cmdOpts.quota) || 9.5,
        isPrimary: cmdOpts.primary,
      }),
    });
    if (!res.ok) throw new Error(`Failed to add bucket (${res.status}): ${await res.text()}`);
    const body = (await res.json()) as { id: string };
    out(body, gOpts.json, `[+] R2 bucket '${label}' added (id=${body.id}).`);
  });

storageCmd.command('stats').action(async () => {
  const gOpts = program.opts<{ json: boolean }>();
  const cfg = await readLocalConfig();
  const pass = cfg.resticPassword || cfg.vaultMasterKey || 'remote-agy-default';
  const results = [];
  for (const b of cfg.cachedBuckets) {
    const usedBytes = await resticBucketRawStats(b, pass);
    results.push({ id: b.id, label: b.label, usedBytes, quotaLimitGB: b.quotaLimitGB });
  }
  out(results, gOpts.json, results.map((r) => `${r.label}: ${(r.usedBytes / 1024 ** 3).toFixed(2)} / ${r.quotaLimitGB} GB`).join('\n'));
});

storageCmd.command('prune [bucketId]').action(async (bucketId?: string) => {
  const gOpts = program.opts<{ json: boolean }>();
  const cfg = await readLocalConfig();
  const pass = cfg.resticPassword || cfg.vaultMasterKey || 'remote-agy-default';
  const bucket = resolveBucket(cfg.cachedBuckets, bucketId);
  await resticForgetPrune(bucket, pass, '', (_s, l) => {
    if (!gOpts.json) process.stdout.write(`  ${l}\n`);
  });
  out({ ok: true, bucket: bucket.label }, gOpts.json, `[+] Pruned old snapshots in '${bucket.label}'.`);
});

const snapCmd = program.command('snapshots').description('Browse and restore point-in-time Restic snapshots');

snapCmd.command('list').action(async () => {
  const gOpts = program.opts<{ json: boolean }>();
  const cfg = await readLocalConfig();
  const pass = cfg.resticPassword || cfg.vaultMasterKey || 'remote-agy-default';
  const bucket = resolveBucket(cfg.cachedBuckets);
  const snaps = await resticListSnapshots(bucket, pass);
  out(snaps, gOpts.json, snaps.map((s) => `${s.shortId}  ${s.time}  ${s.hostname}  ${s.tags.join(',')}`).join('\n') || '(no snapshots)');
});

snapCmd.command('restore [snapshotId]').action(async (snapshotId?: string) => {
  const gOpts = program.opts<{ json: boolean; dryRun: boolean }>();
  const cfg = await readLocalConfig();
  const pass = cfg.resticPassword || cfg.vaultMasterKey || 'remote-agy-default';
  const bucket = resolveBucket(cfg.cachedBuckets);
  await pullGeminiState({
    bucket,
    resticPassword: pass,
    snapshotId: snapshotId || 'latest',
    dryRun: gOpts.dryRun,
    onLine: (_s, l) => {
      if (!gOpts.json) process.stdout.write(`  ${l}\n`);
    },
  });
  out({ ok: true, snapshotId: snapshotId || 'latest' }, gOpts.json, `[+] Snapshot restored.`);
});

program
  .command('doctor')
  .description('Verify dependencies, permissions, and Worker connectivity')
  .action(async () => {
    const gOpts = program.opts<{ json: boolean }>();
    const checks = await runDoctor();
    const allOk = checks.every((c) => c.ok);
    out(
      { ok: allOk, checks },
      gOpts.json,
      checks.map((c) => `  ${c.ok ? '[OK]' : '[!!]'} ${c.name.padEnd(20)} ${c.detail}`).join('\n')
    );
    if (!allOk) process.exitCode = 1;
  });

// Also check git status helper if someone runs `ragy status`
program
  .command('status')
  .description('Show local Git & daemon status')
  .action(async () => {
    const gOpts = program.opts<{ json: boolean }>();
    const daemon = await queryDaemonIpc('status');
    const git = await inspectGitProject(process.cwd());
    out(
      { daemon, cwdGit: git },
      gOpts.json,
      `Daemon: ${daemon?.ok ? 'RUNNING' : 'STOPPED'}\nCWD Git: ${git.isGit ? `${git.branch || 'HEAD'} (dirty=${git.status.isDirty})` : 'not a git repo'}`
    );
  });

program.parseAsync(process.argv).catch((err) => {
  const formatted = formatErrorMessage(err);
  process.stderr.write(`[ERR] ${formatted.message}\n`);
  if (formatted.remediation) {
    process.stderr.write(`[FIX] ${formatted.remediation}\n`);
  }
  process.exit(1);
});
