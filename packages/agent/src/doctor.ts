import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getConfigPath, getDevicePath, readDeviceIdentity, readLocalConfig } from './config.js';
import { commandExists, execCmd } from './exec.js';
import { parseUnisonVersion, UNISON_VERSION } from './prereqs.js';

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function runDoctor(): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const cfg = await readLocalConfig();
  const identity = await readDeviceIdentity();
  const isVm = identity?.role === 'vm';
  const optionalOnClient = new Set(['tmux', 'agy']);

  for (const bin of ['git', 'restic', 'rsync', 'python3', 'tmux', 'gh', 'freestyle', 'agy']) {
    let exists = await commandExists(bin);
    if (!exists && bin === 'freestyle') {
      const localFreestyle = path.join(os.homedir(), '.local', 'bin', 'freestyle');
      const nodeSibling = path.join(path.dirname(process.execPath), 'freestyle');
      exists = (await isExecutable(localFreestyle)) || (await isExecutable(nodeSibling));
    }
    const isOptional = !isVm && optionalOnClient.has(bin);
    checks.push({
      name: `binary:${bin}`,
      ok: exists || isOptional,
      detail: exists
        ? 'installed'
        : isOptional
          ? 'not found (optional on client; required on VM)'
          : 'not found in PATH',
    });
  }

  const localUnison = path.join(os.homedir(), '.local', 'bin', 'unison');
  const hasLocalUnison = await isExecutable(localUnison);
  const unisonCandidate = hasLocalUnison
    ? localUnison
    : (await commandExists('unison'))
      ? 'unison'
      : null;

  if (!unisonCandidate) {
    checks.push({
      name: 'binary:unison',
      ok: false,
      detail: `not found (expected v${UNISON_VERSION} at ${localUnison})`,
    });
  } else {
    const verRes = await execCmd(unisonCandidate, ['-version']).catch(() => ({
      exitCode: 1,
      stdout: '',
      stderr: '',
    }));
    const foundVersion = verRes.exitCode === 0 ? parseUnisonVersion(verRes.stdout) : null;
    const versionMatches = foundVersion === UNISON_VERSION;
    checks.push({
      name: 'binary:unison',
      ok: versionMatches,
      detail: versionMatches
        ? `installed (v${UNISON_VERSION})`
        : `version mismatch: found ${foundVersion ?? 'unknown'}, expected v${UNISON_VERSION} at ${localUnison}`,
    });
  }

  for (const [label, filePath] of [
    ['config.json', getConfigPath()],
    ['device.json', getDevicePath()],
  ] as const) {
    try {
      const st = await fs.stat(filePath);
      const mode = st.mode & 0o777;
      checks.push({
        name: `perm:${label}`,
        ok: mode === 0o600,
        detail: `mode 0${mode.toString(8)}${mode === 0o600 ? '' : ' (expected 0600)'}`,
      });
    } catch {
      checks.push({
        name: `perm:${label}`,
        ok: false,
        detail: 'not created yet',
      });
    }
  }

  const workerUrl = identity?.workerUrl || cfg.workerUrl;
  if (workerUrl) {
    try {
      const res = await fetch(`${workerUrl.replace(/\/$/, '')}/api/health`);
      checks.push({
        name: 'worker:health',
        ok: res.ok,
        detail: res.ok ? `reachable (${workerUrl})` : `HTTP ${res.status}`,
      });
    } catch (err) {
      checks.push({
        name: 'worker:health',
        ok: false,
        detail: err instanceof Error ? err.message : 'unreachable',
      });
    }
  } else {
    checks.push({
      name: 'worker:health',
      ok: false,
      detail: 'workerUrl not configured (run `ragy pair` or `ragy init`)',
    });
  }

  return checks;
}
