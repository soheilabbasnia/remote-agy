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
read -ra RCLONE_PROG <<< "$(rclone_progress_flags)"
RCLONE_COMMON=(--exclude-from "$EXCLUDES_FILE" --transfers 8 --checkers 16 --fast-list "${RCLONE_PROG[@]}" "${UPDATE_FLAG[@]}")

print_banner
step_bar 1 4 "Syncing Antigravity State (~/.gemini) -> Drive"
if [[ -d "$LOCAL_GEMINI_DIR" ]]; then
  rclone sync "$LOCAL_GEMINI_DIR" "${DEST_BASE}/gemini" "${RCLONE_COMMON[@]}" "${DRY_RUN_FLAG[@]}"
  checklist ok "~/.gemini" "Synced to Drive"
else
  checklist skip "~/.gemini" "Directory not found: ${LOCAL_GEMINI_DIR}"
fi

step_bar 2 4 "Syncing Selected Projects -> Drive"
SYNCED_PROJS=0
if [[ -s "$PROJECTS_LIST_FILE" ]]; then
  mapfile -t PROJ_LIST < <(grep -v '^[[:space:]]*$' "$PROJECTS_LIST_FILE" || true)
  TOTAL_PROJS=${#PROJ_LIST[@]}
  idx=0
  for proj in "${PROJ_LIST[@]}"; do
    idx=$((idx + 1))
    if [[ "$proj" == /* ]]; then
      SRC_PROJ="$proj"
      DEST_NAME="$(basename "$proj")"
    else
      SRC_PROJ="${LOCAL_PROJECTS_DIR}/${proj}"
      DEST_NAME="$proj"
    fi
    if [[ -d "$SRC_PROJ" ]]; then
      info "[${idx}/${TOTAL_PROJS}] Syncing folder: ${SRC_PROJ}"
      rclone sync "$SRC_PROJ" "${DEST_BASE}/projects/${DEST_NAME}" "${RCLONE_COMMON[@]}" "${DRY_RUN_FLAG[@]}"
      checklist ok "$DEST_NAME" "$SRC_PROJ"
      SYNCED_PROJS=$((SYNCED_PROJS + 1))
    else
      checklist skip "$proj" "Not found locally: ${SRC_PROJ}"
    fi
  done
else
  info "No projects selected in ${PROJECTS_LIST_FILE}."
fi

step_bar 3 4 "Syncing Git Config & SSH Keys -> Drive"
if [[ "${SYNC_GIT_AUTH}" == "yes" ]]; then
  if [[ -f "${HOME}/.gitconfig" ]]; then
    rclone copyto "${HOME}/.gitconfig" "${DEST_BASE}/git-auth/.gitconfig" "${DRY_RUN_FLAG[@]}"
    checklist ok "~/.gitconfig" "Uploaded"
  fi
  if [[ -d "${HOME}/.ssh" ]]; then
    rclone sync "${HOME}/.ssh" "${DEST_BASE}/git-auth/.ssh" --transfers 4 "${RCLONE_PROG[@]}" "${DRY_RUN_FLAG[@]}"
    checklist ok "~/.ssh" "Synced"
  fi
else
  checklist skip "Git auth" "Disabled in .env"
fi

step_bar 4 4 "Uploading Sync Metadata"
rclone copyto "$EXCLUDES_FILE" "${DEST_BASE}/meta/excludes.txt" "${DRY_RUN_FLAG[@]}"
rclone copyto "$PROJECTS_LIST_FILE" "${DEST_BASE}/meta/sync-projects.txt" "${DRY_RUN_FLAG[@]}"
rclone sync "${ROOT_DIR}/scripts/vm" "${DEST_BASE}/meta/vm-scripts" "${DRY_RUN_FLAG[@]}"
checklist ok "Metadata & VM scripts" "Uploaded"

print_panel "Push to Google Drive Complete" \
  "Destination|${DEST_BASE}" \
  "Projects Synced|${SYNCED_PROJS}" \
  "Next Step|ragy provision"
