#!/usr/bin/env bash
# Shared utilities for freestyle-agy-sync

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${ROOT_DIR}/.env"
PROJECTS_LIST_FILE="${ROOT_DIR}/.sync-projects.txt"
EXCLUDES_FILE="${ROOT_DIR}/excludes.txt"

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
BOLD='\033[1m'
NC='\033[0m'

info()    { echo -e "${BLUE}[INFO]${NC} $*"; }
success() { echo -e "${GREEN}[OK]${NC} $*"; }
warn()    { echo -e "${YELLOW}[WARN]${NC} $*"; }
error()   { echo -e "${RED}[ERR]${NC} $*" >&2; }
header()  { echo -e "\n${BOLD}${CYAN}=== $* ===${NC}"; }
die()     { error "$*"; exit 1; }

confirm() {
  local prompt="${1:-Proceed?}"
  local default="${2:-N}"
  local reply
  if [[ "$default" =~ ^[Yy]$ ]]; then
    read -r -p "$(echo -e "${YELLOW}${prompt} [Y/n]: ${NC}")" reply
    reply="${reply:-Y}"
  else
    read -r -p "$(echo -e "${YELLOW}${prompt} [y/N]: ${NC}")" reply
    reply="${reply:-N}"
  fi
  [[ "$reply" =~ ^[Yy]$ ]]
}

load_env() {
  if [[ ! -f "$ENV_FILE" ]]; then
    die ".env not found at ${ENV_FILE}. Run './agy-sync init' first."
  fi
  # shellcheck disable=SC1090
  set -a
  source "$ENV_FILE"
  set +a

  VM_SLUG="${VM_SLUG:-agy-vm}"
  VM_SNAPSHOT="${VM_SNAPSHOT:-freestyle/ubuntu}"
  FREESTYLE_TEAM="${FREESTYLE_TEAM:-}"
  FREESTYLE_API_KEY="${FREESTYLE_API_KEY:-}"
  RCLONE_REMOTE="${RCLONE_REMOTE:-gdrive}"
  RCLONE_BACKUP_DIR="${RCLONE_BACKUP_DIR:-freestyle-agy-backup}"
  BACKUP_INTERVAL_MIN="${BACKUP_INTERVAL_MIN:-30}"
  ORIGINAL_HOME="${ORIGINAL_HOME:-$HOME}"
  LOCAL_PROJECTS_DIR="${LOCAL_PROJECTS_DIR:-$HOME/Projects}"
  LOCAL_GEMINI_DIR="${LOCAL_GEMINI_DIR:-$HOME/.gemini}"
  SYNC_GIT_AUTH="${SYNC_GIT_AUTH:-yes}"
}

require_projects_list() {
  if [[ ! -f "$PROJECTS_LIST_FILE" ]]; then
    die "Project selection file not found (${PROJECTS_LIST_FILE}). Run './agy-sync init' first."
  fi
}

ensure_rclone() {
  if command -v rclone >/dev/null 2>&1; then
    return 0
  fi
  warn "rclone is not installed."
  if confirm "Install rclone now using official installer?" "Y"; then
    if command -v curl >/dev/null 2>&1; then
      curl -fsSL https://rclone.org/install.sh | sudo bash
    elif command -v apt-get >/dev/null 2>&1; then
      sudo apt-get update && sudo apt-get install -y rclone
    elif command -v pacman >/dev/null 2>&1; then
      sudo pacman -S --noconfirm rclone
    elif command -v brew >/dev/null 2>&1; then
      brew install rclone
    else
      die "Could not install rclone automatically. Install it from https://rclone.org/install/ and retry."
    fi
    success "rclone installed: $(rclone --version | head -n 1)"
  else
    die "rclone is required."
  fi
}

ensure_freestyle() {
  if command -v freestyle >/dev/null 2>&1; then
    return 0
  fi
  if ! command -v npx >/dev/null 2>&1; then
    die "Neither 'freestyle' nor 'npx' (Node.js) was found. Please install Node.js 18+ or freestyle CLI."
  fi
}

run_freestyle() {
  local -a args=()
  if [[ -n "${FREESTYLE_TEAM:-}" ]]; then
    args+=(--team "$FREESTYLE_TEAM")
  fi
  if command -v freestyle >/dev/null 2>&1; then
    freestyle "$@" "${args[@]}"
  else
    npx -y freestyle@latest "$@" "${args[@]}"
  fi
}

# Run freestyle without appending --team (for commands that don't accept --team or when team isn't needed)
run_freestyle_raw() {
  if command -v freestyle >/dev/null 2>&1; then
    freestyle "$@"
  else
    npx -y freestyle@latest "$@"
  fi
}

rclone_base_dest() {
  echo "${RCLONE_REMOTE}:${RCLONE_BACKUP_DIR}"
}
