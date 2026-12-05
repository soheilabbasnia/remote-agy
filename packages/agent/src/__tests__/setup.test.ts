import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readDeviceIdentity, readLocalConfig } from '../config.js';
import {
  extractAccountId,
  extractWorkersUrl,
  formatSetupSummaryBox,
  generateReadablePassword,
  runFullSetup,
} from '../setup.js';

describe('ragy setup zero-friction flow', () => {
  let tmpHome: string;
  let prevRagyHome: string | undefined;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'ragy-setup-test-'));
    prevRagyHome = process.env.RAGY_HOME;
    process.env.RAGY_HOME = tmpHome;
  });

  afterEach(async () => {
    if (prevRagyHome === undefined) {
      delete process.env.RAGY_HOME;
    } else {
      process.env.RAGY_HOME = prevRagyHome;
    }
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it('parses accountId and workers.dev URL from wrangler output', () => {
    expect(extractAccountId('Account ID: 0123456789abcdef0123456789abcdef')).toBe(
      '0123456789abcdef0123456789abcdef'
    );
    expect(
      extractWorkersUrl('Published remote-agy-control-plane\n  https://remote-agy-control-plane.soheil.workers.dev')
    ).toBe('https://remote-agy-control-plane.soheil.workers.dev');
  });

  it('generates readable 24-char passwords without ambiguous characters', () => {
    const pw = generateReadablePassword(24);
    expect(pw).toHaveLength(24);
    expect(pw).toMatch(/^[A-HJ-NP-Za-km-z2-9]{24}$/);
  });

  it('runs unified 7-step setup end-to-end with mocked Wrangler and Fetch', async () => {
    const commands: Array<{ cmd: string; args: readonly string[]; cwd?: string; input?: string; env?: Record<string, string | undefined> }> = [];
    let whoamiCalls = 0;
    let loginCalled = false;

    const mockExec = async (
      cmd: string,
      args: readonly string[],
      opts: { cwd?: string; input?: string; env?: Record<string, string | undefined> } = {}
    ) => {
      commands.push({ cmd, args, cwd: opts.cwd, input: opts.input, env: opts.env });
      if (cmd === 'npx' && args[0] === 'wrangler' && args[1] === 'whoami') {
        whoamiCalls += 1;
        if (whoamiCalls === 1) {
          return { exitCode: 1, stdout: '', stderr: 'You are not logged in.' };
        }
        return { exitCode: 0, stdout: 'Account Name: Test\nAccount ID: aabbccddeeff00112233445566778899', stderr: '' };
      }
      if (cmd === 'npx' && args[0] === 'wrangler' && args[1] === 'r2') {
        return { exitCode: 1, stdout: '', stderr: 'A bucket with that name already exists' };
      }
      if (cmd === 'npx' && args[0] === 'wrangler' && args[1] === 'deploy') {
        return { exitCode: 0, stdout: 'https://remote-agy-control-plane.test.workers.dev', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/api/auth/login')) {
        return new Response(JSON.stringify({ ok: true, token: 'sess_tok_123' }), { status: 200 });
      }
      if (url.endsWith('/api/pair/request')) {
        return new Response(JSON.stringify({ code: '654321', expiresAt: new Date().toISOString() }), { status: 200 });
      }
      if (url.endsWith('/api/pair/approve')) {
        expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer sess_tok_123');
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.includes('/api/pair/poll?code=654321')) {
        return new Response(JSON.stringify({ status: 'approved', deviceToken: 'ragy_dev_tok_999' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..', '..');
    const summary = await runFullSetup(
      { name: 'test-laptop', json: true },
      {
        repoRoot,
        entryScriptPath: path.join(repoRoot, 'packages', 'agent', 'dist', 'cli.js'),
        execCmd: mockExec,
        runInteractive: async (cmd, args) => {
          if (cmd === 'npx' && args[1] === 'login') loginCalled = true;
          return 0;
        },
        fetchFn: mockFetch,
        ensurePrereqs: async () => [
          { name: 'restic', status: 'already-installed', detail: 'already installed' },
          { name: 'freestyle', status: 'already-installed', detail: 'already installed' },
        ],
        installDaemon: async () => 'background',
        onLog: () => {},
      }
    );

    expect(loginCalled).toBe(true);
    expect(summary.workerUrl).toBe('https://remote-agy-control-plane.test.workers.dev');
    expect(summary.adminPassword).toHaveLength(24);
    expect(summary.daemon).toBe('background');
    expect(summary.cloudflareAccountId).toBe('aabbccddeeff00112233445566778899');

    const savedCfg = await readLocalConfig();
    expect(savedCfg.encryptionKey).toHaveLength(64);
    expect(savedCfg.adminPassword).toBe(summary.adminPassword);
    expect(savedCfg.workerUrl).toBe(summary.workerUrl);

    const savedDev = await readDeviceIdentity();
    expect(savedDev?.deviceToken).toBe('ragy_dev_tok_999');
    expect(savedDev?.deviceName).toBe('test-laptop');

    const webBuildIdx = commands.findIndex((c) => c.cmd === 'npm' && c.args[1] === 'build');
    const deployIdx = commands.findIndex((c) => c.cmd === 'npx' && c.args[0] === 'wrangler' && c.args[1] === 'deploy');
    expect(webBuildIdx).toBeGreaterThanOrEqual(0);
    expect(deployIdx).toBeGreaterThan(webBuildIdx);
    expect(commands[webBuildIdx]?.env?.VITE_WORKER_URL).toBeUndefined();
    expect(commands.some((c) => c.args.includes('pages'))).toBe(false);

    const secretCmds = commands.filter((c) => c.cmd === 'npx' && c.args[1] === 'secret');
    expect(secretCmds).toHaveLength(2);
    expect(secretCmds[0]?.input).toBe(savedCfg.encryptionKey);
    expect(secretCmds[1]?.input).toBe(savedCfg.adminPassword);

    const box = formatSetupSummaryBox(summary);
    expect(box).toContain(`Worker & Web Dashboard URL : ${summary.workerUrl}`);
    expect(box).toContain(summary.adminPassword);
  });

  it('retries wrangler commands up to 3 attempts on transient network errors', async () => {
    let deployAttempts = 0;
    const sleepCalls: number[] = [];

    const mockExec = async (cmd: string, args: readonly string[]) => {
      if (cmd === 'npx' && args[0] === 'wrangler' && args[1] === 'whoami') {
        return { exitCode: 0, stdout: 'Account ID: aabbccddeeff00112233445566778899', stderr: '' };
      }
      if (cmd === 'npx' && args[0] === 'wrangler' && args[1] === 'deploy') {
        deployAttempts += 1;
        if (deployAttempts === 1) {
          return { exitCode: 1, stdout: '', stderr: 'Error: read ECONNRESET' };
        }
        if (deployAttempts === 2) {
          return { exitCode: 1, stdout: '', stderr: 'TypeError: fetch failed (ETIMEDOUT)' };
        }
        return { exitCode: 0, stdout: 'https://remote-agy-control-plane.retry.workers.dev', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/api/auth/login')) {
        return new Response(JSON.stringify({ ok: true, token: 'sess_tok_123' }), { status: 200 });
      }
      if (url.endsWith('/api/pair/request')) {
        return new Response(JSON.stringify({ code: '111222', expiresAt: new Date().toISOString() }), { status: 200 });
      }
      if (url.endsWith('/api/pair/approve')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.includes('/api/pair/poll')) {
        return new Response(JSON.stringify({ status: 'approved', deviceToken: 'ragy_dev_retry' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..', '..');
    const summary = await runFullSetup(
      { name: 'retry-box', json: true },
      {
        repoRoot,
        entryScriptPath: path.join(repoRoot, 'packages', 'agent', 'dist', 'cli.js'),
        execCmd: mockExec,
        fetchFn: mockFetch,
        ensurePrereqs: async () => [],
        installDaemon: async () => 'background',
        sleep: async (ms) => {
          sleepCalls.push(ms);
        },
        onLog: () => {},
      }
    );

    expect(deployAttempts).toBe(3);
    expect(sleepCalls).toEqual([1500, 3000]);
    expect(summary.workerUrl).toBe('https://remote-agy-control-plane.retry.workers.dev');
  });
});
