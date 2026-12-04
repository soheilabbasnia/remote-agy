#!/usr/bin/env bash
# Runs on the Freestyle VM: Google Drive -> VM (initial restore & 30-day recovery)

set -euo pipefail

VM_SYNC_DIR="${HOME}/agy-sync-vm"
ENV_FILE="${HOME}/.agy-sync.env"

if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  set -a
  source "$ENV_FILE"
  set +a
fi

RCLONE_REMOTE="${RCLONE_REMOTE:-gdrive}"
RCLONE_BACKUP_DIR="${RCLONE_BACKUP_DIR:-freestyle-agy-backup}"
SYNC_GIT_AUTH="${SYNC_GIT_AUTH:-yes}"
SRC_BASE="${RCLONE_REMOTE}:${RCLONE_BACKUP_DIR}"
RCLONE_COMMON=(--transfers 8 --checkers 16 --fast-list --stats-one-line -v)

echo "[$(date -Iseconds)] Restoring from ${SRC_BASE} -> ${HOME}..."

# 1. Restore ~/.gemini
mkdir -p "${HOME}/.gemini"
if rclone lsf "${SRC_BASE}/gemini" >/dev/null 2>&1; then
  rclone sync "${SRC_BASE}/gemini" "${HOME}/.gemini" "${RCLONE_COMMON[@]}"
else
  echo "[WARN] No gemini backup found at ${SRC_BASE}/gemini"
fi

# 2. Restore ~/Projects
mkdir -p "${HOME}/Projects"
if rclone lsf "${SRC_BASE}/projects" >/dev/null 2>&1; then
  rclone sync "${SRC_BASE}/projects" "${HOME}/Projects" "${RCLONE_COMMON[@]}"
else
  echo "[WARN] No projects backup found at ${SRC_BASE}/projects"
fi

# 3. Restore Git auth if enabled
if [[ "$SYNC_GIT_AUTH" == "yes" ]] && rclone lsf "${SRC_BASE}/git-auth" >/dev/null 2>&1; then
  rclone copyto "${SRC_BASE}/git-auth/.gitconfig" "${HOME}/.gitconfig" 2>/dev/null || true
  if rclone lsf "${SRC_BASE}/git-auth/.ssh" >/dev/null 2>&1; then
    mkdir -p "${HOME}/.ssh"
    rclone sync "${SRC_BASE}/git-auth/.ssh" "${HOME}/.ssh" --transfers 4
    chmod 700 "${HOME}/.ssh"
    find "${HOME}/.ssh" -maxdepth 1 -type f -name 'id_*' ! -name '*.pub' -exec chmod 600 {} +
    find "${HOME}/.ssh" -maxdepth 1 -type f -name '*.pub' -exec chmod 644 {} +
    [[ -f "${HOME}/.ssh/config" ]] && chmod 600 "${HOME}/.ssh/config"
    [[ -f "${HOME}/.ssh/known_hosts" ]] && chmod 644 "${HOME}/.ssh/known_hosts"
  fi
fi

# 4. Restore Antigravity multi-account profiles if present
if rclone lsf "${SRC_BASE}/agy-profiles" >/dev/null 2>&1; then
  mkdir -p "${HOME}/.agy-profiles"
  rclone sync "${SRC_BASE}/agy-profiles" "${HOME}/.agy-profiles" --transfers 4
fi

# 5. Restore meta scripts/excludes if missing
mkdir -p "$VM_SYNC_DIR"
rclone copyto "${SRC_BASE}/meta/excludes.txt" "${VM_SYNC_DIR}/excludes.txt" 2>/dev/null || true

echo "[$(date -Iseconds)] Restore completed successfully."
