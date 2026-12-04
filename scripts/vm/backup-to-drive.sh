#!/usr/bin/env bash
# Runs on the Freestyle VM (via cron or manually): VM -> Google Drive

set -euo pipefail

VM_SYNC_DIR="${HOME}/agy-sync-vm"
ENV_FILE="${HOME}/.agy-sync.env"
LOCK_FILE="/tmp/agy-sync-backup.lock"

if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  export -n RCLONE_REMOTE RCLONE_BACKUP_DIR 2>/dev/null || true
fi

RCLONE_REMOTE="${RCLONE_REMOTE:-gdrive}"
RCLONE_BACKUP_DIR="${RCLONE_BACKUP_DIR:-freestyle-agy-backup}"
SYNC_GIT_AUTH="${SYNC_GIT_AUTH:-yes}"
EXCLUDES_FILE="${VM_SYNC_DIR}/excludes.txt"
DEST_BASE="${RCLONE_REMOTE}:${RCLONE_BACKUP_DIR}"

# Prevent overlapping cron runs
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "[$(date -Iseconds)] Backup already running, skipping."
  exit 0
fi

echo "[$(date -Iseconds)] Starting VM -> Drive backup..."

RCLONE_COMMON=(--transfers 8 --checkers 16 --fast-list --stats-one-line)
if [[ -f "$EXCLUDES_FILE" ]]; then
  RCLONE_COMMON+=(--exclude-from "$EXCLUDES_FILE")
fi

# 1. Sync ~/.gemini as single compressed archive
if [[ -d "${HOME}/.gemini" ]]; then
  GEMINI_ARCHIVE="/tmp/gemini-state.tar.gz"
  TAR_EXCLUDES=()
  [[ -f "$EXCLUDES_FILE" ]] && TAR_EXCLUDES=(--exclude-from "$EXCLUDES_FILE")
  tar "${TAR_EXCLUDES[@]}" --warning=no-file-changed --ignore-failed-read -czf "$GEMINI_ARCHIVE" -C "${HOME}/.gemini" . || [[ $? -eq 1 ]]
  rclone copyto "$GEMINI_ARCHIVE" "${DEST_BASE}/gemini-state.tar.gz"
  rm -f "$GEMINI_ARCHIVE"
fi

# 2. Sync all project folders in ~/Projects
if [[ -d "${HOME}/Projects" ]]; then
  for dir in "${HOME}/Projects"/*/; do
    [[ -d "$dir" ]] || continue
    proj="$(basename "$dir")"
    rclone sync "$dir" "${DEST_BASE}/projects/${proj}" "${RCLONE_COMMON[@]}"
  done
fi

# 3. Sync Git auth if enabled
if [[ "$SYNC_GIT_AUTH" == "yes" ]]; then
  [[ -f "${HOME}/.gitconfig" ]] && rclone copyto "${HOME}/.gitconfig" "${DEST_BASE}/git-auth/.gitconfig"
  [[ -d "${HOME}/.ssh" ]] && rclone sync "${HOME}/.ssh" "${DEST_BASE}/git-auth/.ssh" --transfers 4
fi

# 4. Sync Antigravity multi-account profiles if present
if [[ -d "${HOME}/.agy-profiles" ]]; then
  rclone sync "${HOME}/.agy-profiles" "${DEST_BASE}/agy-profiles" --transfers 4
fi

echo "[$(date -Iseconds)] Backup finished successfully."
