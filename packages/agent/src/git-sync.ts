import fs from 'node:fs/promises';
import path from 'node:path';
import {
  generateResticExcludes,
  GitWorkingTreeStatus,
  parseGitPorcelainZ,
  Project,
  R2BucketCredentials,
  RagyError,
} from '@remote-agy/core';
import { readDeviceIdentity, readLocalConfig } from './config.js';
import { execCmd } from './exec.js';
import { scanLargeFiles } from './r2-router.js';
import { resticBackup, resticRestore } from './restic.js';
import { syncFolderWithUnison } from './unison-sync.js';
import { resolvePrimaryVmSlug } from './vm-provisioner.js';

export interface GitInspection {
  isGit: boolean;
  originUrl?: string;
  branch?: string;
  status: GitWorkingTreeStatus;
  ahead: number;
  behind: number;
}

export async function inspectGitProject(dir: string): Promise<GitInspection> {
  try {
    await fs.access(path.join(dir, '.git'));
  } catch {
    return {
      isGit: false,
      status: parseGitPorcelainZ(''),
      ahead: 0,
      behind: 0,
    };
  }

  const [originRes, branchRes, statusRes, revListRes] = await Promise.all([
    execCmd('git', ['-C', dir, 'remote', 'get-url', 'origin']),
    execCmd('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD']),
    execCmd('git', ['-C', dir, 'status', '--porcelain', '-z']),
    execCmd('git', ['-C', dir, 'rev-list', '--left-right', '--count', 'HEAD...@{u}']),
  ]);

  let ahead = 0;
  let behind = 0;
  if (revListRes.exitCode === 0) {
    const parts = revListRes.stdout.trim().split(/\s+/);
    ahead = Number(parts[0] ?? 0) || 0;
    behind = Number(parts[1] ?? 0) || 0;
  }

  return {
    isGit: true,
    originUrl: originRes.exitCode === 0 ? originRes.stdout.trim() : undefined,
    branch: branchRes.exitCode === 0 ? branchRes.stdout.trim() : undefined,
    status: parseGitPorcelainZ(statusRes.stdout),
    ahead,
    behind,
  };
}

function isFetchFirstOrRejected(res: { stdout: string; stderr: string }): boolean {
  const combined = `${res.stderr}\n${res.stdout}`;
  return /fetch first|non-fast-forward|updates were rejected|\[rejected\]/i.test(combined);
}

async function stashIfDirty(
  dir: string,
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void,
  signal?: AbortSignal
): Promise<boolean> {
  const statusRes = await execCmd('git', ['-C', dir, 'status', '--porcelain', '-z'], { signal });
  const parsed = parseGitPorcelainZ(statusRes.stdout);
  if (!parsed.isDirty) return false;
  onLine?.('system', `[git] Stashing ${parsed.entries.length} uncommitted changes...`);
  const stashRes = await execCmd('git', ['-C', dir, 'stash', 'push', '-u', '-m', 'ragy-auto-stash'], {
    onLine,
    signal,
  });
  return stashRes.exitCode === 0;
}

async function popStashOrThrow(
  dir: string,
  projectName: string,
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void,
  signal?: AbortSignal
): Promise<void> {
  const popRes = await execCmd('git', ['-C', dir, 'stash', 'pop'], { onLine, signal });
  if (popRes.exitCode !== 0) {
    throw new RagyError({
      code: 'ERR_GIT_CONFLICT',
      message: `Stash pop resulted in conflicts in '${projectName}'.`,
      remediation: `Run 'git -C ${dir} status' and resolve conflicts manually.`,
    });
  }
}

async function rebaseOntoOrigin(
  dir: string,
  branch: string,
  projectName: string,
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void,
  signal?: AbortSignal
): Promise<void> {
  const fetchRes = await execCmd('git', ['-C', dir, 'fetch', 'origin', branch], { onLine, signal });
  if (fetchRes.exitCode !== 0) {
    throw new RagyError({
      code: 'ERR_GIT_CONFLICT',
      message: `Failed to fetch '${projectName}' from origin/${branch}.`,
      remediation: 'Verify GitHub authentication (`gh auth status` / SSH key) and network connectivity.',
    });
  }

  const stashed = await stashIfDirty(dir, onLine, signal);
  const rebaseRes = await execCmd('git', ['-C', dir, 'rebase', `origin/${branch}`], { onLine, signal });

  if (rebaseRes.exitCode !== 0) {
    onLine?.('stderr', `[git] Rebase conflict in '${projectName}'; aborting rebase to keep working tree clean...`);
    await execCmd('git', ['-C', dir, 'rebase', '--abort'], { onLine, signal }).catch(() => {});
    if (stashed) {
      await execCmd('git', ['-C', dir, 'stash', 'pop'], { onLine, signal }).catch(() => {});
    }
    throw new RagyError({
      code: 'ERR_GIT_CONFLICT',
      message: `Rebase conflict while syncing '${projectName}' with origin/${branch}.`,
      remediation: `Resolve conflicts manually in '${dir}' and re-run sync.`,
    });
  }

  if (stashed) {
    await popStashOrThrow(dir, projectName, onLine, signal);
  }
}

export async function syncGitProject(params: {
  project: Project;
  direction: 'push' | 'pull' | 'sync';
  dryRun?: boolean;
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
  signal?: AbortSignal;
}): Promise<void> {
  const { project, direction, dryRun, onLine, signal } = params;
  const dir = project.localPath;

  let dirExists = true;
  try {
    await fs.access(dir);
  } catch {
    dirExists = false;
  }

  if (!dirExists && (direction === 'pull' || direction === 'sync')) {
    if (!project.originUrl) {
      throw new RagyError({
        code: 'ERR_INVALID_INPUT',
        message: `Project '${project.name}' directory '${dir}' does not exist and has no originUrl.`,
        remediation: 'Provide a Git originUrl or create the local directory first.',
      });
    }
    onLine?.('system', `[git] Cloning ${project.name} from ${project.originUrl} -> ${dir}...`);
    if (dryRun) return;
    await fs.mkdir(path.dirname(dir), { recursive: true });
    const cloneArgs = ['clone'];
    if (project.branch) cloneArgs.push('--branch', project.branch);
    cloneArgs.push(project.originUrl, dir);
    const cloneRes = await execCmd('git', cloneArgs, { onLine, signal });
    if (cloneRes.exitCode !== 0) {
      throw new RagyError({
        code: 'ERR_GIT_CONFLICT',
        message: `Failed to clone '${project.name}' from '${project.originUrl}'.`,
        remediation: 'Verify GitHub authentication (`gh auth status` / SSH key) and repository URL.',
      });
    }
    return;
  }

  const info = await inspectGitProject(dir);

  if (!info.isGit || !info.originUrl) {
    throw new RagyError({
      code: 'ERR_INVALID_INPUT',
      message: `Project '${project.name}' at '${dir}' is not a Git repository with an 'origin' remote.`,
      remediation: 'Add a Git remote or switch project type to folder.',
    });
  }

  if (info.status.hasConflicts) {
    throw new RagyError({
      code: 'ERR_GIT_CONFLICT',
      message: `Unresolved Git merge conflicts detected in '${project.name}'.`,
      remediation: `Resolve conflicts in '${dir}' before syncing.`,
    });
  }

  const branch = project.branch || info.branch || 'main';

  if (direction === 'pull' || direction === 'sync') {
    const remoteHead = await execCmd(
      'git',
      ['-C', dir, 'ls-remote', '--exit-code', '--heads', 'origin', branch],
      { signal }
    );
    if (remoteHead.exitCode === 2) {
      onLine?.(
        'system',
        `[git] Remote branch 'origin/${branch}' does not exist yet — skipping pull for '${project.name}'.`
      );
    } else {
      onLine?.('system', `[git] Fetching ${project.name} (${branch})...`);
      if (!dryRun) {
        await execCmd('git', ['-C', dir, 'fetch', 'origin', branch], { onLine, signal });
      }

      const incoming = await execCmd('git', ['-C', dir, 'log', `HEAD..origin/${branch}`, '--oneline'], { signal });
      if (incoming.exitCode === 0 && incoming.stdout.trim()) {
        onLine?.('system', `[git] Incoming commits for ${project.name}:\n${incoming.stdout.trim()}`);
      }

      if (!dryRun) {
        const stashed = await stashIfDirty(dir, onLine, signal);
        const mergeRes = await execCmd('git', ['-C', dir, 'merge', '--ff-only', `origin/${branch}`], {
          onLine,
          signal,
        });

        if (stashed) {
          await popStashOrThrow(dir, project.name, onLine, signal);
        }

        if (mergeRes.exitCode !== 0) {
          onLine?.('system', `[git] Branches diverged for '${project.name}' — rebasing onto origin/${branch}...`);
          await rebaseOntoOrigin(dir, branch, project.name, onLine, signal);
        }
      }
    }
  }

  if (direction === 'push' || direction === 'sync') {
    if (info.status.isDirty) {
      onLine?.(
        'system',
        `[git] Note: '${project.name}' has ${info.status.entries.length} uncommitted local file(s) (not pushed to Git origin).`
      );
    }
    if (!dryRun) {
      const pushRes = await execCmd('git', ['-C', dir, 'push', 'origin', branch], { onLine, signal });
      if (pushRes.exitCode !== 0) {
        if (isFetchFirstOrRejected(pushRes)) {
          onLine?.(
            'system',
            `[git] Push to origin/${branch} rejected (fetch first / non-fast-forward). Fetching, rebasing, and retrying...`
          );
          await rebaseOntoOrigin(dir, branch, project.name, onLine, signal);
          const retryRes = await execCmd('git', ['-C', dir, 'push', 'origin', branch], { onLine, signal });
          if (retryRes.exitCode !== 0) {
            throw new RagyError({
              code: 'ERR_GIT_CONFLICT',
              message: `Failed to push '${project.name}' to origin/${branch} after rebase.`,
              remediation: 'Verify GitHub authentication (`gh auth status` / SSH key) and remote branch state.',
            });
          }
        } else {
          throw new RagyError({
            code: 'ERR_GIT_CONFLICT',
            message: `Failed to push '${project.name}' to origin/${branch}.`,
            remediation: 'Verify GitHub authentication (`gh auth status` / SSH key) and remote branch state.',
          });
        }
      }
    } else {
      onLine?.('system', `[dry-run] Would push ${project.name} -> origin/${branch}`);
    }
  }
}

export async function syncFolderProject(params: {
  project: Project;
  role?: 'client' | 'vm';
  vmSlug?: string;
  freestyleApiKey?: string;
  bucket?: R2BucketCredentials;
  resticPassword?: string;
  direction: 'push' | 'pull' | 'sync';
  largeFileThresholdMB?: number;
  dryRun?: boolean;
  force?: boolean;
  onLine?: (stream: 'stdout' | 'stderr' | 'system', line: string) => void;
  signal?: AbortSignal;
}): Promise<void> {
  const { project, role, direction, dryRun, force, onLine, signal } = params;

  if (role === 'client') {
    const vmSlug =
      params.vmSlug ||
      (await resolvePrimaryVmSlug(undefined, await readLocalConfig(), await readDeviceIdentity()));
    await syncFolderWithUnison({
      project,
      vmSlug,
      direction,
      freestyleApiKey: params.freestyleApiKey,
      largeFileThresholdMB: params.largeFileThresholdMB,
      dryRun,
      force,
      onLine,
      signal,
    });
    return;
  }

  const { bucket, resticPassword } = params;
  if (!bucket || !resticPassword) {
    throw new RagyError({
      code: 'ERR_R2_CONNECTION',
      message: `R2 bucket and Restic password are required to back up or restore folder '${project.name}'.`,
      remediation: 'Configure a primary R2 bucket in the Web UI or via `ragy storage add`.',
    });
  }

  const projectTag = `project:${project.id}`;
  const resticDirection = direction === 'pull' ? 'pull' : 'push';

  if (resticDirection === 'push') {
    if (!force) {
      const largeFiles = await scanLargeFiles(project.localPath, params.largeFileThresholdMB ?? 100);
      if (largeFiles.length > 0) {
        const list = largeFiles.map((f) => `${f.path} (${f.sizeMB} MB)`).join(', ');
        throw new RagyError({
          code: 'ERR_LARGE_FILE_BLOCKED',
          message: `Large file(s) > ${params.largeFileThresholdMB ?? 100} MB detected in '${project.name}': ${list}`,
          remediation: 'Add large files to excludes or re-run with --force to include them.',
        });
      }
    }

    await resticBackup({
      bucket,
      resticPassword,
      sourcePath: project.localPath,
      tags: ['project', projectTag, project.name],
      excludes: generateResticExcludes('project'),
      dryRun,
      onLine,
      signal,
    });
  } else {
    if (dryRun) {
      onLine?.('system', `[dry-run] Would restore folder '${project.name}' from R2 bucket '${bucket.label}' into '${project.localPath}'`);
      return;
    }
    await fs.mkdir(project.localPath, { recursive: true });
    await resticRestore({
      bucket,
      resticPassword,
      targetDir: project.localPath,
      tags: [projectTag],
      onLine,
      signal,
    });
  }
}
