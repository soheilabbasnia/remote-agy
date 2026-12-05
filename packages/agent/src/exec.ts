import { spawn } from 'node:child_process';
import { RagyError } from '@remote-agy/core';

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  input?: string;
  onLine?: (stream: 'stdout' | 'stderr', line: string) => void;
  timeoutMs?: number;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Safe process execution using argument arrays ONLY (zero shell interpolation).
 */
export function execCmd(
  command: string,
  args: readonly string[],
  options: ExecOptions = {}
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const mergedEnv = options.env
      ? { ...process.env, ...options.env }
      : process.env;

    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: mergedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      signal: options.signal,
    });

    let stdout = '';
    let stderr = '';
    let stdoutBuf = '';
    let stderrBuf = '';

    let timer: NodeJS.Timeout | undefined;
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        child.kill('SIGTERM');
      }, options.timeoutMs);
    }

    const flushLines = (stream: 'stdout' | 'stderr', chunk: string, isEnd = false) => {
      if (stream === 'stdout') {
        stdoutBuf += chunk;
        const parts = stdoutBuf.split(/\r?\n/);
        stdoutBuf = isEnd ? '' : (parts.pop() ?? '');
        for (const line of parts) {
          if (line.length > 0) options.onLine?.('stdout', line);
        }
      } else {
        stderrBuf += chunk;
        const parts = stderrBuf.split(/\r?\n/);
        stderrBuf = isEnd ? '' : (parts.pop() ?? '');
        for (const line of parts) {
          if (line.length > 0) options.onLine?.('stderr', line);
        }
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      const str = chunk.toString('utf8');
      stdout += str;
      if (options.onLine) flushLines('stdout', str, false);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const str = chunk.toString('utf8');
      stderr += str;
      if (options.onLine) flushLines('stderr', str, false);
    });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        reject(
          new RagyError({
            code: 'ERR_DEPENDENCY_MISSING',
            message: `Required binary '${command}' was not found in PATH.`,
            remediation: `Install '${command}' or run 'ragy doctor' to inspect missing dependencies.`,
            cause: err,
          })
        );
        return;
      }
      reject(err);
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (options.onLine) {
        if (stdoutBuf) options.onLine('stdout', stdoutBuf);
        if (stderrBuf) options.onLine('stderr', stderrBuf);
      }
      resolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
      });
    });

    if (options.input !== undefined) {
      child.stdin?.write(options.input);
    }
    child.stdin?.end();
  });
}

export async function commandExists(command: string): Promise<boolean> {
  const res = await execCmd('which', [command]).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  return res.exitCode === 0;
}
