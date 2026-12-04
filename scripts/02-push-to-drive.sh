#!/usr/bin/env bash
# Sync Laptop -> Google Drive (initial migration or manual push)

set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/lib/common.sh"

load_env
ensure_rclone
require_projects_list

DRY_RUN_FLAG=()
UPDATE_FLAG=(--update)
for arg in "$@"; do
  case "$arg" in
    --dry-run)
      DRY_RUN_FLAG=(--dry-run)
      warn "Running in DRY-RUN mode (no changes will be made on Google Drive)."
      ;;
    --force)
      UPDATE_FLAG=()
      warn "Running with --force (will overwrite newer files on Drive)."
      ;;
  esac
done

DEST_BASE="$(rclone_base_dest)"
RCLONE_COMMON=(--exclude-from "$EXCLUDES_FILE" --transfers 8 --checkers 16 --fast-list --stats-one-line -v "${UPDATE_FLAG[@]}")

header "1. Syncing Antigravity State (~/.gemini) -> Drive"
if [[ -d "$LOCAL_GEMINI_DIR" ]]; then
  rclone sync "$LOCAL_GEMINI_DIR" "${DEST_BASE}/gemini" "${RCLONE_COMMON[@]}" "${DRY_RUN_FLAG[@]}"
  success "Synced ~/.gemini"
else
  warn "Local Gemini directory not found: ${LOCAL_GEMINI_DIR} (skipping)"
fi

header "2. Syncing Selected Projects -> Drive"
if [[ -s "$PROJECTS_LIST_FILE" ]]; then
  while IFS= read -r proj; do
    [[ -z "$proj" ]] && continue
    SRC_PROJ="${LOCAL_PROJECTS_DIR}/${proj}"
    if [[ -d "$SRC_PROJ" ]]; then
      info "Syncing project: ${proj}"
      rclone sync "$SRC_PROJ" "${DEST_BASE}/projects/${proj}" "${RCLONE_COMMON[@]}" "${DRY_RUN_FLAG[@]}"
    else
      warn "Project folder not found locally, skipping: ${SRC_PROJ}"
    fi
  done < "$PROJECTS_LIST_FILE"
  success "Projects synced to Drive."
else
  info "No projects selected in ${PROJECTS_LIST_FILE}."
fi

if [[ "${SYNC_GIT_AUTH}" == "yes" ]]; then
  header "3. Syncing Git Config & SSH Keys -> Drive"
  if [[ -f "${HOME}/.gitconfig" ]]; then
    rclone copyto "${HOME}/.gitconfig" "${DEST_BASE}/git-auth/.gitconfig" "${DRY_RUN_FLAG[@]}"
  fi
  if [[ -d "${HOME}/.ssh" ]]; then
    rclone sync "${HOME}/.ssh" "${DEST_BASE}/git-auth/.ssh" --transfers 4 "${DRY_RUN_FLAG[@]}"
  fi
  success "Git auth synced."
fi

header "4. Uploading Sync Metadata"
rclone copyto "$EXCLUDES_FILE" "${DEST_BASE}/meta/excludes.txt" "${DRY_RUN_FLAG[@]}"
rclone copyto "$PROJECTS_LIST_FILE" "${DEST_BASE}/meta/sync-projects.txt" "${DRY_RUN_FLAG[@]}"
rclone sync "${ROOT_DIR}/scripts/vm" "${DEST_BASE}/meta/vm-scripts" "${DRY_RUN_FLAG[@]}"

success "Push to Google Drive complete! Next step: run 'ragy provision'."
