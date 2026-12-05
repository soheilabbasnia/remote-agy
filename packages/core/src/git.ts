export type GitFileChangeKind =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'untracked'
  | 'conflicted';

export interface GitStatusEntry {
  indexStatus: string;
  workTreeStatus: string;
  kind: GitFileChangeKind;
  path: string;
  origPath?: string;
}

export interface GitWorkingTreeStatus {
  entries: GitStatusEntry[];
  isDirty: boolean;
  hasConflicts: boolean;
  counts: Record<GitFileChangeKind, number>;
}

function classifyEntry(x: string, y: string): GitFileChangeKind {
  if (x === '?' && y === '?') return 'untracked';
  if (
    x === 'U' ||
    y === 'U' ||
    (x === 'A' && y === 'A') ||
    (x === 'D' && y === 'D')
  ) {
    return 'conflicted';
  }
  if (x === 'R' || y === 'R') return 'renamed';
  if (x === 'C' || y === 'C') return 'copied';
  if (x === 'D' || y === 'D') return 'deleted';
  if (x === 'A' || y === 'A') return 'added';
  return 'modified';
}

/**
 * Parses output of `git status --porcelain -z`.
 * Handles spaces, Unicode filenames, renames/copies (with NUL-separated origPath),
 * deletions, and untracked files without shell/awk splitting bugs.
 */
export function parseGitPorcelainZ(raw: string): GitWorkingTreeStatus {
  const entries: GitStatusEntry[] = [];
  const counts: Record<GitFileChangeKind, number> = {
    modified: 0,
    added: 0,
    deleted: 0,
    renamed: 0,
    copied: 0,
    untracked: 0,
    conflicted: 0,
  };

  if (!raw) {
    return { entries, isDirty: false, hasConflicts: false, counts };
  }

  const tokens = raw.split('\0');
  let i = 0;

  while (i < tokens.length) {
    const token = tokens[i];
    if (!token) {
      i++;
      continue;
    }

    if (token.length < 4 || token[2] !== ' ') {
      i++;
      continue;
    }

    const x = token[0]!;
    const y = token[1]!;
    const filePath = token.slice(3);
    const kind = classifyEntry(x, y);

    let origPath: string | undefined;
    if (x === 'R' || y === 'R' || x === 'C' || y === 'C') {
      i++;
      origPath = tokens[i] || undefined;
    }

    entries.push({
      indexStatus: x,
      workTreeStatus: y,
      kind,
      path: filePath,
      origPath,
    });
    counts[kind]++;
    i++;
  }

  return {
    entries,
    isDirty: entries.length > 0,
    hasConflicts: counts.conflicted > 0,
    counts,
  };
}
