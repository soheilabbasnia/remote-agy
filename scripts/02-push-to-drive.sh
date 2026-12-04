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
RCLONE_COMMON=(--exclude-from "$EXCLUDES_FILE" --skip-links --transfers 4 --checkers 8 --fast-list "${RCLONE_PROG[@]}" "${UPDATE_FLAG[@]}")

print_banner
step_bar 1 4 "Syncing Antigravity State (~/.gemini) -> Drive (Compressed)"
if [[ -d "$LOCAL_GEMINI_DIR" ]]; then
  GEMINI_ARCHIVE="/tmp/gemini-state.tar.gz"
  info "Packing ~/.gemini into single archive (fast upload)..."
  tar --exclude-from="$EXCLUDES_FILE" --warning=no-file-changed --ignore-failed-read -czf "$GEMINI_ARCHIVE" -C "$LOCAL_GEMINI_DIR" . || [[ $? -eq 1 ]]
  ARCHIVE_SIZE="$(du -h "$GEMINI_ARCHIVE" | cut -f1)"
  info "Archive size: ${ARCHIVE_SIZE} (1 file instead of thousands)"
  if [[ ${#DRY_RUN_FLAG[@]} -eq 0 ]]; then
    rclone copyto "$GEMINI_ARCHIVE" "${DEST_BASE}/gemini-state.tar.gz" "${RCLONE_PROG[@]}"
    checklist ok "~/.gemini" "Uploaded gemini-state.tar.gz (${ARCHIVE_SIZE})"
  else
    checklist skip "~/.gemini" "DRY-RUN: would upload gemini-state.tar.gz (${ARCHIVE_SIZE})"
  fi
  rm -f "$GEMINI_ARCHIVE"
else
  checklist skip "~/.gemini" "Directory not found: ${LOCAL_GEMINI_DIR}"
fi

step_bar 2 4 "Syncing Selected Projects (Git-first -> Drive)"
SYNCED_PROJS=0
GIT_REPOS_TMP="$(mktemp)"
trap 'rm -f "$GIT_REPOS_TMP"' EXIT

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
      ORIGIN_URL=""
      if [[ -d "${SRC_PROJ}/.git" ]] && command -v git >/dev/null 2>&1; then
        ORIGIN_URL="$(git -C "$SRC_PROJ" remote get-url origin 2>/dev/null || true)"
      fi
      if [[ -n "$ORIGIN_URL" ]]; then
        BRANCH="$(git -C "$SRC_PROJ" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "main")"
        echo "${DEST_NAME}|${ORIGIN_URL}|${BRANCH}" >> "$GIT_REPOS_TMP"
        checklist ok "$DEST_NAME" "Git origin (${ORIGIN_URL}) -> VM clones directly (0 MB upload)"
        SYNCED_PROJS=$((SYNCED_PROJS + 1))
      else
        info "[${idx}/${TOTAL_PROJS}] Uploading non-Git/local folder: ${SRC_PROJ}"
        rclone sync "$SRC_PROJ" "${DEST_BASE}/projects/${DEST_NAME}" "${RCLONE_COMMON[@]}" "${DRY_RUN_FLAG[@]}"
        checklist ok "$DEST_NAME" "Uploaded to Drive"
        SYNCED_PROJS=$((SYNCED_PROJS + 1))
      fi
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
rclone copyto "$GIT_REPOS_TMP" "${DEST_BASE}/meta/git-repos.txt" "${DRY_RUN_FLAG[@]}"
rclone sync "${ROOT_DIR}/scripts/vm" "${DEST_BASE}/meta/vm-scripts" "${DRY_RUN_FLAG[@]}"
checklist ok "Metadata & VM scripts" "Uploaded"

print_panel "Push to Google Drive Complete" \
  "Destination|${DEST_BASE}" \
  "Projects Synced|${SYNCED_PROJS}" \
  "Next Step|ragy provision"
