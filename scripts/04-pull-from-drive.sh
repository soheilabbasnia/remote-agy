#!/usr/bin/env bash
# Sync Google Drive -> Laptop (Git-aware incremental merge & selective file updates)

set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/lib/common.sh"

load_env
ensure_rclone

SRC_BASE="$(rclone_base_dest)"
MIRROR_ROOT="${HOME}/.cache/remote-agy/drive-mirror"
read -ra RCLONE_PROG <<< "$(rclone_progress_flags)"
RCLONE_COMMON=(--exclude-from "$EXCLUDES_FILE" --skip-links --transfers 8 --checkers 16 --fast-list "${RCLONE_PROG[@]}")

DRY_ONLY=false
EXACT_MIRROR=false
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_ONLY=true ;;
    --exact)   EXACT_MIRROR=true ;;
  esac
done

resolve_local_dir() {
  local proj="$1"
  if [[ -f "$PROJECTS_LIST_FILE" ]]; then
    local match
    match="$(grep -E "^/.*/${proj}$" "$PROJECTS_LIST_FILE" | head -n 1 || true)"
    if [[ -n "$match" ]]; then
      echo "$match"
      return 0
    fi
  fi
  echo "${LOCAL_PROJECTS_DIR}/${proj}"
}

sync_git_project() {
  local proj="$1"
  local local_dir
  local_dir="$(resolve_local_dir "$proj")"
  local mirror_dir="${MIRROR_ROOT}/projects/${proj}"

  mkdir -p "$mirror_dir"
  # Seed mirror from local repo on first run so rclone only downloads changed files (saves laptop bandwidth)
  if [[ -z "$(ls -A "$mirror_dir" 2>/dev/null)" ]] && [[ -d "$local_dir" ]]; then
    info "Seeding local cache for ${proj} to minimize download..."
    rsync -a --exclude-from="$EXCLUDES_FILE" "${local_dir}/" "${mirror_dir}/" 2>/dev/null || cp -a "${local_dir}/." "${mirror_dir}/"
  fi
  info "Fetching incremental changes from Drive for Git repo: ${proj}..."
  rclone sync "${SRC_BASE}/projects/${proj}" "$mirror_dir" "${RCLONE_COMMON[@]}"

  if [[ ! -d "${local_dir}/.git" ]]; then
    warn "Local repo not found at ${local_dir}. Cloning/copying from Drive mirror..."
    if ! $DRY_ONLY && confirm "Create ${local_dir} from Drive?" "Y"; then
      mkdir -p "$local_dir"
      rsync -a --exclude-from="$EXCLUDES_FILE" "${mirror_dir}/" "${local_dir}/" 2>/dev/null || cp -a "${mirror_dir}/." "${local_dir}/"
      success "Restored ${proj}"
    fi
    return 0
  fi

  # 1. Check for new commits on Drive mirror vs local repo
  local drive_branch
  drive_branch="$(git -C "$mirror_dir" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "HEAD")"

  git -C "$local_dir" remote remove remote-agy-drive 2>/dev/null || true
  git -C "$local_dir" remote add remote-agy-drive "$mirror_dir"
  git -C "$local_dir" fetch remote-agy-drive --quiet 2>/dev/null || true

  local ahead_count=0
  if [[ "$drive_branch" != "HEAD" ]] && git -C "$local_dir" rev-parse --verify "remote-agy-drive/${drive_branch}" >/dev/null 2>&1; then
    ahead_count="$(git -C "$local_dir" rev-list --count "HEAD..remote-agy-drive/${drive_branch}" 2>/dev/null || echo 0)"
  fi

  # 2. Check for uncommitted working-tree changes in Drive mirror
  mapfile -t dirty_files < <(git -C "$mirror_dir" status --porcelain 2>/dev/null | awk '{print $NF}' || true)

  if (( ahead_count == 0 )) && [[ ${#dirty_files[@]} -eq 0 ]]; then
    success "${proj}: already up to date with Drive."
    git -C "$local_dir" remote remove remote-agy-drive 2>/dev/null || true
    return 0
  fi

  echo -e "${CYAN}[${proj}] Changes detected on Drive:${NC}"
  if (( ahead_count > 0 )); then
    echo "  - ${ahead_count} new commit(s) on branch '${drive_branch}':"
    git -C "$local_dir" log --oneline -n 5 "HEAD..remote-agy-drive/${drive_branch}" | sed 's/^/      /'
  fi
  if [[ ${#dirty_files[@]} -gt 0 ]]; then
    echo "  - ${#dirty_files[@]} uncommitted modified/new file(s) in Drive working tree:"
    printf '      %s\n' "${dirty_files[@]}" | head -n 15
  fi

  if $DRY_ONLY; then
    git -C "$local_dir" remote remove remote-agy-drive 2>/dev/null || true
    return 0
  fi

  if ! confirm "Apply only these changes to ${local_dir}?" "Y"; then
    warn "Skipped ${proj}."
    git -C "$local_dir" remote remove remote-agy-drive 2>/dev/null || true
    return 0
  fi

  if (( ahead_count > 0 )); then
    if ! git -C "$local_dir" merge --ff-only "remote-agy-drive/${drive_branch}" 2>/dev/null; then
      warn "Fast-forward merge not possible (branches diverged). Attempting standard git merge..."
      git -C "$local_dir" merge "remote-agy-drive/${drive_branch}" --no-edit || warn "Merge conflict in ${proj}! Resolve manually."
    fi
  fi

  if [[ ${#dirty_files[@]} -gt 0 ]]; then
    for rel_path in "${dirty_files[@]}"; do
      if [[ -e "${mirror_dir}/${rel_path}" ]]; then
        mkdir -p "${local_dir}/$(dirname "$rel_path")"
        cp -a "${mirror_dir}/${rel_path}" "${local_dir}/${rel_path}"
      fi
    done
  fi

  git -C "$local_dir" remote remove remote-agy-drive 2>/dev/null || true
  success "Updated ${proj} (only changed parts applied)."
}

print_banner
$DRY_ONLY && warn "Running in DRY-RUN mode (no local files will be modified)."

step_bar 1 2 "Syncing Antigravity State (~/.gemini) <- Drive"
info "Checking ~/.gemini..."
if rclone lsf "${SRC_BASE}/gemini-state.tar.gz" >/dev/null 2>&1; then
  if $DRY_ONLY; then
    info "DRY-RUN: would download & extract gemini-state.tar.gz -> ${LOCAL_GEMINI_DIR}"
  else
    mkdir -p "$LOCAL_GEMINI_DIR"
    rclone copyto "${SRC_BASE}/gemini-state.tar.gz" /tmp/gemini-state.tar.gz "${RCLONE_PROG[@]}"
    tar --keep-newer-files -xzf /tmp/gemini-state.tar.gz -C "$LOCAL_GEMINI_DIR" 2>/dev/null || tar -xzf /tmp/gemini-state.tar.gz -C "$LOCAL_GEMINI_DIR"
    rm -f /tmp/gemini-state.tar.gz
    checklist ok "~/.gemini" "Extracted newer files from gemini-state.tar.gz"
  fi
elif $DRY_ONLY; then
  rclone copy --update "${SRC_BASE}/gemini" "$LOCAL_GEMINI_DIR" "${RCLONE_COMMON[@]}" --dry-run || true
else
  mkdir -p "$LOCAL_GEMINI_DIR"
  if $EXACT_MIRROR; then
    rclone sync "${SRC_BASE}/gemini" "$LOCAL_GEMINI_DIR" "${RCLONE_COMMON[@]}"
  else
    rclone copy --update "${SRC_BASE}/gemini" "$LOCAL_GEMINI_DIR" "${RCLONE_COMMON[@]}"
  fi
  checklist ok "~/.gemini" "Updated (newer/changed files only)"
fi

step_bar 2 2 "Syncing Projects <- Drive (Git-aware)"
mapfile -t REMOTE_PROJECTS < <(rclone lsf --dirs-only "${SRC_BASE}/projects" 2>/dev/null | sed 's:/$::' || true)
TOTAL_PROJS=${#REMOTE_PROJECTS[@]}
idx=0
for proj in "${REMOTE_PROJECTS[@]}"; do
  [[ -z "$proj" ]] && continue
  idx=$((idx + 1))
  info "[${idx}/${TOTAL_PROJS}] Checking project: ${proj}"
  if rclone lsf "${SRC_BASE}/projects/${proj}/.git" >/dev/null 2>&1; then
    sync_git_project "$proj"
  else
    local_target="$(resolve_local_dir "$proj")"
    info "Non-Git project '${proj}': checking newer/changed files..."
    if $DRY_ONLY; then
      rclone copy --update "${SRC_BASE}/projects/${proj}" "$local_target" "${RCLONE_COMMON[@]}" --dry-run || true
    elif confirm "Update non-Git project '${proj}' (newer files only)?" "Y"; then
      mkdir -p "$local_target"
      rclone copy --update "${SRC_BASE}/projects/${proj}" "$local_target" "${RCLONE_COMMON[@]}"
      checklist ok "$proj" "Updated"
    else
      checklist skip "$proj" "Skipped by user"
    fi
  fi
done

print_panel "Pull from Google Drive Complete" \
  "Source|${SRC_BASE}" \
  "Projects Checked|${TOTAL_PROJS}" \
  "Mode|$($DRY_ONLY && echo "DRY-RUN" || echo "LIVE")"
