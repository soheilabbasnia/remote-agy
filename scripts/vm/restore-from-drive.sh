#!/usr/bin/env bash
# Runs on the Freestyle VM: Google Drive -> VM (initial restore & 30-day recovery)

set -euo pipefail

VM_SYNC_DIR="${HOME}/agy-sync-vm"
ENV_FILE="${HOME}/.agy-sync.env"

if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  export -n RCLONE_REMOTE RCLONE_BACKUP_DIR 2>/dev/null || true
fi

RCLONE_REMOTE="${RCLONE_REMOTE:-gdrive}"
RCLONE_BACKUP_DIR="${RCLONE_BACKUP_DIR:-freestyle-agy-backup}"
SYNC_GIT_AUTH="${SYNC_GIT_AUTH:-yes}"
SRC_BASE="${RCLONE_REMOTE}:${RCLONE_BACKUP_DIR}"
RCLONE_COMMON=(--transfers 8 --checkers 16 --fast-list --stats-one-line -v)

echo "[$(date -Iseconds)] Restoring from ${SRC_BASE} -> ${HOME}..."

# 1. Restore ~/.gemini (prefer single compressed archive, fallback to legacy folder)
mkdir -p "${HOME}/.gemini"
if rclone lsf "${SRC_BASE}/gemini-state.tar.gz" >/dev/null 2>&1; then
  rclone copyto "${SRC_BASE}/gemini-state.tar.gz" /tmp/gemini-state.tar.gz
  tar -xzf /tmp/gemini-state.tar.gz -C "${HOME}/.gemini"
  rm -f /tmp/gemini-state.tar.gz
elif rclone lsf "${SRC_BASE}/gemini" >/dev/null 2>&1; then
  rclone sync "${SRC_BASE}/gemini" "${HOME}/.gemini" "${RCLONE_COMMON[@]}"
else
  echo "[WARN] No gemini backup found at ${SRC_BASE}"
fi

# Bridge Antigravity IDE state (~/.gemini/antigravity/) -> Antigravity CLI (~/.gemini/antigravity-cli/)
if [[ -d "${HOME}/.gemini/antigravity" ]]; then
  mkdir -p "${HOME}/.gemini/antigravity-cli/conversations" "${HOME}/.gemini/antigravity-cli/brain"
  cp -rn "${HOME}/.gemini/antigravity/conversations/." "${HOME}/.gemini/antigravity-cli/conversations/" 2>/dev/null || true
  cp -rn "${HOME}/.gemini/antigravity/brain/." "${HOME}/.gemini/antigravity-cli/brain/" 2>/dev/null || true
  if [[ -f "${HOME}/.gemini/antigravity/conversation_summaries.db" ]]; then
    cp -f "${HOME}/.gemini/antigravity/conversation_summaries.db" "${HOME}/.gemini/antigravity-cli/conversation_summaries.db"
    rm -f "${HOME}/.gemini/antigravity-cli/conversation_summaries.db-wal" "${HOME}/.gemini/antigravity-cli/conversation_summaries.db-shm"
  fi
fi

# 2. Restore Git auth first (so SSH keys are ready for git clone)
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
    ssh-keyscan -H github.com gitlab.com 2>/dev/null >> "${HOME}/.ssh/known_hosts" || true
  fi
fi

# 3. Clone Git repositories directly from Git origin (Git -> VM -> Drive)
mkdir -p "${HOME}/Projects" "$VM_SYNC_DIR"
if rclone copyto "${SRC_BASE}/meta/git-repos.txt" "${VM_SYNC_DIR}/git-repos.txt" 2>/dev/null && [[ -s "${VM_SYNC_DIR}/git-repos.txt" ]]; then
  while IFS='|' read -r repo_name repo_url repo_branch; do
    [[ -z "$repo_name" || -z "$repo_url" ]] && continue
    target="${HOME}/Projects/${repo_name}"
    if [[ -d "${target}/.git" ]]; then
      echo "Fetching existing Git repo: ${repo_name}"
      GIT_TERMINAL_PROMPT=0 git -C "$target" fetch origin </dev/null || true
    else
      echo "Cloning ${repo_name} directly from Git (${repo_url})..."
      ssh_url="${repo_url/https:\/\/github.com\//git@github.com:}"
      GIT_TERMINAL_PROMPT=0 git clone -b "${repo_branch:-main}" "$repo_url" "$target" </dev/null \
        || GIT_TERMINAL_PROMPT=0 git clone "$repo_url" "$target" </dev/null \
        || { [[ "$ssh_url" != "$repo_url" ]] && GIT_TERMINAL_PROMPT=0 git clone "$ssh_url" "$target" </dev/null; } \
        || echo "[WARN] Failed to clone ${repo_name}"
    fi
  done < "${VM_SYNC_DIR}/git-repos.txt"
fi

# 4. Restore non-Git / Drive-backed projects
if rclone lsf "${SRC_BASE}/projects" >/dev/null 2>&1; then
  rclone copy --update "${SRC_BASE}/projects" "${HOME}/Projects" "${RCLONE_COMMON[@]}"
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
