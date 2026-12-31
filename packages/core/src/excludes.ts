export const COMMON_PROJECT_EXCLUDES: readonly string[] = [
  'node_modules',
  '.venv',
  'venv',
  'env',
  '__pycache__',
  '*.pyc',
  '.next',
  '.nuxt',
  'dist',
  'build',
  'target',
  '.cache',
  '.parcel-cache',
  '.turbo',
  '.pytest_cache',
  '.mypy_cache',
  'vendor',
  '.gradle',
  'browser_recordings',
  '*.zip',
  '*.tar.gz',
  '*.tar.xz',
  '*.7z',
  '*.rar',
  '*.iso',
  '*.AppImage',
  '*.deb',
  '*.rpm',
  '*.log',
  '.DS_Store',
  'Thumbs.db',
];

export const GEMINI_SPECIFIC_EXCLUDES: readonly string[] = [
  'bin',
  'logs',
  'antigravity/annotations',
  'antigravity/implicit',
  'antigravity/cache',
  'antigravity/bin',
  'antigravity/builtin',
  'antigravity/presence',
  'antigravity/daemon',
  'antigravity/log',
  'antigravity/crashes',
  'antigravity/plugin_data',
  'antigravity-cli/annotations',
  'antigravity-cli/implicit',
  'antigravity-cli/cache',
  'antigravity-cli/bin',
  'antigravity-cli/builtin',
  'antigravity-cli/presence',
  'antigravity-cli/daemon',
  'antigravity-cli/log',
  'antigravity-cli/crashes',
  'antigravity-cli/updater',
  'antigravity-cli/plugin_bin',
  'antigravity-cli/plugin_data',
  'antigravity-cli/persistent_terminals',
  '*.db-wal',
  '*.db-shm',
  'config/skills/**/.git',
  'config/skills-disabled',
];

export function generateResticExcludes(
  target: 'gemini' | 'project',
  extraExcludes: readonly string[] = []
): string[] {
  const combined = new Set<string>(COMMON_PROJECT_EXCLUDES);
  if (target === 'gemini') {
    for (const pattern of GEMINI_SPECIFIC_EXCLUDES) {
      combined.add(pattern);
    }
  }
  for (const pattern of extraExcludes) {
    const trimmed = pattern.trim();
    if (trimmed && !trimmed.startsWith('#')) {
      combined.add(trimmed);
    }
  }
  return Array.from(combined);
}

export function toResticExcludeArgs(patterns: readonly string[]): string[] {
  const args: string[] = [];
  for (const pattern of patterns) {
    args.push('--exclude', pattern);
  }
  return args;
}
