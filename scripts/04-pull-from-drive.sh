#!/usr/bin/env bash
# Sync Google Drive -> Laptop (with dry-run preview & confirmation)

set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/lib/common.sh"

load_env
ensure_rclone

SRC_BASE="$(rclone_base_dest)"
RCLONE_COMMON=(--exclude-from "$EXCLUDES_FILE" --transfers 8 --checkers 16 --fast-list --stats-one-line -v)

DRY_ONLY=false
if [[ "${1:-}" == "--dry-run" ]]; then
  DRY_ONLY=true
fi

header "Preview: Google Drive -> Laptop (--dry-run)"
info "Checking changes for ~/.gemini..."
rclone sync "${SRC_BASE}/gemini" "$LOCAL_GEMINI_DIR" "${RCLONE_COMMON[@]}" --dry-run || true

info "Checking changes for Projects (${LOCAL_PROJECTS_DIR})..."
mapfile -t REMOTE_PROJECTS < <(rclone lsf --dirs-only "${SRC_BASE}/projects" 2>/dev/null | sed 's:/$::' || true)
for proj in "${REMOTE_PROJECTS[@]}"; do
  [[ -z "$proj" ]] && continue
  info "  [Project: ${proj}]"
  rclone sync "${SRC_BASE}/projects/${proj}" "${LOCAL_PROJECTS_DIR}/${proj}" "${RCLONE_COMMON[@]}" --dry-run || true
done

if $DRY_ONLY; then
  info "Dry-run complete. No local files were modified."
  exit 0
fi

echo ""
if ! confirm "Apply these changes from Google Drive to your laptop?" "N"; then
  warn "Pull cancelled. No local files were modified."
  exit 0
fi

header "Pulling from Google Drive -> Laptop"
mkdir -p "$LOCAL_GEMINI_DIR" "$LOCAL_PROJECTS_DIR"

rclone sync "${SRC_BASE}/gemini" "$LOCAL_GEMINI_DIR" "${RCLONE_COMMON[@]}"
success "Updated ~/.gemini"

for proj in "${REMOTE_PROJECTS[@]}"; do
  [[ -z "$proj" ]] && continue
  mkdir -p "${LOCAL_PROJECTS_DIR}/${proj}"
  rclone sync "${SRC_BASE}/projects/${proj}" "${LOCAL_PROJECTS_DIR}/${proj}" "${RCLONE_COMMON[@]}"
  success "Updated project: ${proj}"
done

success "Laptop is now in sync with Google Drive!"
