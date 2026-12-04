#!/usr/bin/env bash
# Multi-account profile switcher for Antigravity CLI (agy) on the Freestyle VM
# Swaps only auth/credential files while preserving conversations, skills, and projects.

set -euo pipefail

PROFILES_DIR="${HOME}/.agy-profiles"
ACTIVE_FILE="${PROFILES_DIR}/.active"
mkdir -p "$PROFILES_DIR"

# Patterns of auth/credential files inside ~/.gemini and ~/.config/antigravity
collect_auth_files() {
  local target_dir="$1"
  mkdir -p "${target_dir}/gemini" "${target_dir}/config"

  if [[ -d "${HOME}/.gemini" ]]; then
    find "${HOME}/.gemini" -maxdepth 3 -type f \( \
      -iname "*oauth*" -o -iname "*cred*" -o -iname "*token*" -o -iname "*account*" -o -iname "*auth*" \
    \) 2>/dev/null | while IFS= read -r f; do
      local rel="${f#${HOME}/.gemini/}"
      mkdir -p "${target_dir}/gemini/$(dirname "$rel")"
      cp -a "$f" "${target_dir}/gemini/${rel}"
    done
  fi

  if [[ -d "${HOME}/.config/antigravity" ]]; then
    find "${HOME}/.config/antigravity" -maxdepth 2 -type f \( \
      -iname "*oauth*" -o -iname "*cred*" -o -iname "*token*" -o -iname "*account*" -o -iname "*auth*" \
    \) 2>/dev/null | while IFS= read -r f; do
      local rel="${f#${HOME}/.config/antigravity/}"
      mkdir -p "${target_dir}/config/$(dirname "$rel")"
      cp -a "$f" "${target_dir}/config/${rel}"
    done
  fi
}

clear_current_auth() {
  if [[ -d "${HOME}/.gemini" ]]; then
    find "${HOME}/.gemini" -maxdepth 3 -type f \( \
      -iname "*oauth*" -o -iname "*cred*" -o -iname "*token*" -o -iname "*account*" -o -iname "*auth*" \
    \) -delete 2>/dev/null || true
  fi
  if [[ -d "${HOME}/.config/antigravity" ]]; then
    find "${HOME}/.config/antigravity" -maxdepth 2 -type f \( \
      -iname "*oauth*" -o -iname "*cred*" -o -iname "*token*" -o -iname "*account*" -o -iname "*auth*" \
    \) -delete 2>/dev/null || true
  fi
}

restart_agy_tmux() {
  export PATH="${HOME}/.local/bin:${PATH}"
  tmux kill-session -t agy 2>/dev/null || true
  pkill -x agy 2>/dev/null || true
  sleep 0.5
  tmux new-session -d -s agy "${HOME}/.local/bin/agy --remote-control"
  echo "[OK] Restarted tmux session 'agy' with agy --remote-control."
}

cmd_list() {
  local active=""
  [[ -f "$ACTIVE_FILE" ]] && active="$(cat "$ACTIVE_FILE")"
  echo "Saved Antigravity accounts:"
  local found=0
  for d in "${PROFILES_DIR}"/*/; do
    [[ -d "$d" ]] || continue
    found=1
    local name
    name="$(basename "$d")"
    if [[ "$name" == "$active" ]]; then
      echo "  * ${name} (active)"
    else
      echo "    ${name}"
    fi
  done
  if (( found == 0 )); then
    echo "  (none yet — run: ./agy-sync account save default)"
  fi
}

cmd_save() {
  local name="${1:?Usage: agy-account.sh save <profile-name>}"
  local dest="${PROFILES_DIR}/${name}"
  rm -rf "$dest"
  collect_auth_files "$dest"
  echo "$name" > "$ACTIVE_FILE"
  echo "[OK] Saved current auth state as profile '${name}'."
}

cmd_switch() {
  local name="${1:?Usage: agy-account.sh switch <profile-name>}"
  local src="${PROFILES_DIR}/${name}"
  if [[ ! -d "$src" ]]; then
    echo "[ERR] Profile '${name}' not found in ${PROFILES_DIR}." >&2
    exit 1
  fi

  # Backup current active profile before switching if one is set
  if [[ -f "$ACTIVE_FILE" ]]; then
    local cur
    cur="$(cat "$ACTIVE_FILE")"
    if [[ -n "$cur" && "$cur" != "$name" && -d "${PROFILES_DIR}/${cur}" ]]; then
      collect_auth_files "${PROFILES_DIR}/${cur}"
    fi
  fi

  clear_current_auth
  if [[ -d "${src}/gemini" ]] && [[ -n "$(ls -A "${src}/gemini" 2>/dev/null)" ]]; then
    cp -a "${src}/gemini/." "${HOME}/.gemini/"
  fi
  if [[ -d "${src}/config" ]] && [[ -n "$(ls -A "${src}/config" 2>/dev/null)" ]]; then
    mkdir -p "${HOME}/.config/antigravity"
    cp -a "${src}/config/." "${HOME}/.config/antigravity/"
  fi

  echo "$name" > "$ACTIVE_FILE"
  echo "[OK] Switched active Antigravity profile to '${name}'."
  restart_agy_tmux
}

cmd_add() {
  local name="${1:?Usage: agy-account.sh add <profile-name>}"
  # Save current auth first if no active profile is saved yet
  if [[ ! -f "$ACTIVE_FILE" ]]; then
    collect_auth_files "${PROFILES_DIR}/default"
  fi

  clear_current_auth
  export PATH="${HOME}/.local/bin:${PATH}"
  echo "[INFO] Starting 'agy' for new account '${name}'. Complete OAuth login, then exit agy (Ctrl+C or /exit)."
  "${HOME}/.local/bin/agy" || true
  cmd_save "$name"
  restart_agy_tmux
}

case "${1:-list}" in
  list)   cmd_list ;;
  save)   cmd_save "${2:-}" ;;
  switch) cmd_switch "${2:-}" ;;
  add)    cmd_add "${2:-}" ;;
  *)
    echo "Usage: agy-account.sh {list|save <name>|add <name>|switch <name>}"
    exit 1
    ;;
esac
