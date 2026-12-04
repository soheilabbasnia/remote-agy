#!/usr/bin/env bash
# Shared utilities for remote-agy

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${ROOT_DIR}/.env"
PROJECTS_LIST_FILE="${ROOT_DIR}/.sync-projects.txt"
EXCLUDES_FILE="${ROOT_DIR}/excludes.txt"
VERSION="$(cat "${ROOT_DIR}/VERSION" 2>/dev/null || echo "0.0.0-dev")"

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
DIM='\033[2m'
BOLD='\033[1m'
NC='\033[0m'

info()    { echo -e "  ${CYAN}[*]${NC} $*"; }
hint()    { echo -e "  ${DIM}[i] $*${NC}"; }
success() { echo -e "  ${GREEN}${BOLD}[+]${NC} $*"; }
warn()    { echo -e "  ${YELLOW}[!]${NC} $*"; }
error()   { echo -e "  ${RED}[x]${NC} $*" >&2; }
header()  { echo -e "\n  ${BOLD}${CYAN}── $* ──────────────────────────────────────────${NC}"; }
die()     { error "$*"; exit 1; }

print_banner() {
  local title="remote-agy (ragy)"
  local ver="v${VERSION}"
  local width=58
  local pad=$(( width - ${#title} - ${#ver} - 4 ))
  (( pad < 1 )) && pad=1
  local spaces
  spaces="$(printf '%*s' "$pad" '')"
  echo ""
  echo -e "  ${GREEN}${BOLD}╔$(printf '═%.0s' $(seq 1 $((width - 2))))╗${NC}"
  echo -e "  ${GREEN}${BOLD}║${NC} ${BOLD}${title}${NC}${spaces}${GREEN}${BOLD}${ver}${NC} ${GREEN}${BOLD}║${NC}"
  echo -e "  ${GREEN}${BOLD}║${NC} ${CYAN}Sync Laptop <-> Google Drive <-> Freestyle VM${NC}$(printf '%*s' $((width - 49)) '') ${GREEN}${BOLD}║${NC}"
  echo -e "  ${GREEN}${BOLD}╚$(printf '═%.0s' $(seq 1 $((width - 2))))╝${NC}"
  echo ""
}

# Usage: print_panel "Title" "Label1|Value1" "Label2|Value2" ...
print_panel() {
  local title="$1"
  shift
  local width=58
  local inner=$((width - 2))
  echo ""
  echo -e "  ${GREEN}${BOLD}╔$(printf '═%.0s' $(seq 1 $inner))╗${NC}"
  local tpad=$(( inner - ${#title} - 2 ))
  (( tpad < 0 )) && tpad=0
  echo -e "  ${GREEN}${BOLD}║${NC} ${BOLD}${title}${NC}$(printf '%*s' "$tpad" '') ${GREEN}${BOLD}║${NC}"
  echo -e "  ${GREEN}${BOLD}╟$(printf '─%.0s' $(seq 1 $inner))╢${NC}"
  local row label val pad
  for row in "$@"; do
    label="${row%%|*}:"
    val="${row#*|}"
    pad=$(( inner - ${#label} - ${#val} - 2 ))
    (( pad < 1 )) && pad=1
    echo -e "  ${GREEN}${BOLD}║${NC} ${label}$(printf '%*s' "$pad" '')${CYAN}${val}${NC} ${GREEN}${BOLD}║${NC}"
  done
  echo -e "  ${GREEN}${BOLD}╚$(printf '═%.0s' $(seq 1 $inner))╝${NC}"
  echo ""
}

# Usage: step_bar <current> <total> <title>
step_bar() {
  local cur="$1"
  local total="$2"
  local title="$3"
  local pct=$(( cur * 100 / total ))
  local bar_w=12
  local filled=$(( cur * bar_w / total ))
  local empty=$(( bar_w - filled ))
  local fstr="" estr=""
  (( filled > 0 )) && fstr="$(printf '█%.0s' $(seq 1 $filled))"
  (( empty > 0 )) && estr="$(printf '░%.0s' $(seq 1 $empty))"
  echo -e "\n  ${GREEN}[${fstr}${DIM}${estr}${NC}${GREEN}]${NC} ${BOLD}Step ${cur}/${total}${NC} ${DIM}(${pct}%)${NC} ${CYAN}— ${title}${NC}"
  echo -e "  ${DIM}────────────────────────────────────────────────────────${NC}"
}

# Usage: checklist <ok|fail|skip> <name> [detail]
checklist() {
  local status="$1"
  local name="$2"
  local detail="${3:-}"
  local marker
  case "$status" in
    ok)   marker="${GREEN}✓${NC}" ;;
    fail) marker="${RED}✗${NC}" ;;
    *)    marker="${DIM}•${NC}" ;;
  esac
  if [[ -n "$detail" ]]; then
    echo -e "  ${marker} ${name} ${DIM}— ${detail}${NC}"
  else
    echo -e "  ${marker} ${name}"
  fi
}

# Usage: spin "Message" -- cmd arg1 arg2...
spin() {
  local msg="$1"
  shift
  [[ "${1:-}" == "--" ]] && shift
  if [[ ! -t 1 ]]; then
    info "${msg}..."
    "$@"
    return $?
  fi
  local logfile
  logfile="$(mktemp)"
  "$@" >"$logfile" 2>&1 &
  local pid=$!
  local frames='⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'
  local i=0
  local rc=0
  while kill -0 "$pid" 2>/dev/null; do
    local ch="${frames:$((i % ${#frames})):1}"
    printf "\r  ${CYAN}%s${NC} %s" "$ch" "$msg"
    i=$((i + 1))
    sleep 0.12
  done
  wait "$pid" || rc=$?
  printf "\r\033[K"
  if [[ $rc -eq 0 ]]; then
    success "$msg"
  else
    error "$msg (failed)"
    tail -n 15 "$logfile" >&2 || true
  fi
  rm -f "$logfile"
  return $rc
}

rclone_progress_flags() {
  if [[ -t 1 ]]; then
    echo "--progress --stats 1s"
  else
    echo "--stats-one-line -v"
  fi
}

confirm() {
  local prompt="${1:-Proceed?}"
  local default="${2:-N}"

  if [[ ! -t 0 || ! -t 1 ]]; then
    local reply
    if [[ "$default" =~ ^[Yy]$ ]]; then
      read -r -p "$(echo -e "${YELLOW}${prompt} [Y/n]: ${NC}")" reply || true
      reply="${reply:-Y}"
    else
      read -r -p "$(echo -e "${YELLOW}${prompt} [y/N]: ${NC}")" reply || true
      reply="${reply:-N}"
    fi
    [[ "$reply" =~ ^[Yy]$ ]]
    return $?
  fi

  local selected=1
  [[ "$default" =~ ^[Yy]$ ]] && selected=0

  echo -e "  ${YELLOW}[?]${NC} ${BOLD}${prompt}${NC} ${DIM}(←/→ move, Enter confirm)${NC}"
  printf '\e[?25l'
  trap 'printf "\e[?25h"' RETURN

  while true; do
    if [[ $selected -eq 0 ]]; then
      printf "\r      \e[42;30;1m  Yes  \e[0m   \e[2m No \e[0m  "
    else
      printf "\r      \e[2m Yes \e[0m   \e[41;37;1m  No  \e[0m  "
    fi

    local key rest=""
    IFS= read -rsn1 key || true
    if [[ "$key" == $'\x1b' ]]; then
      read -rsn2 -t 0.1 rest || true
      key+="$rest"
    fi

    case "$key" in
      $'\x1b[D'|$'\x1b[A'|h|H) selected=0 ;;
      $'\x1b[C'|$'\x1b[B'|l|L) selected=1 ;;
      $'\t') selected=$(( 1 - selected )) ;;
      y|Y) selected=0; break ;;
      n|N) selected=1; break ;;
      "") break ;;
    esac
  done

  if [[ $selected -eq 0 ]]; then
    printf "\r\033[K      ${GREEN}${BOLD}✓ Yes${NC}\n"
    return 0
  else
    printf "\r\033[K      ${DIM}✗ No${NC}\n"
    return 1
  fi
}

# Usage: tui_select <out_var> <prompt> <default_idx_0based> <opt1> <opt2> ...
tui_select() {
  local out_var="$1"
  local prompt="$2"
  local cur="${3:-0}"
  shift 3
  local opts=("$@")
  local count=${#opts[@]}

  if [[ $count -eq 0 ]]; then
    printf -v "$out_var" '%s' ""
    return 0
  fi

  if [[ ! -t 0 || ! -t 1 ]]; then
    printf -v "$out_var" '%s' "${opts[$cur]}"
    return 0
  fi

  echo -e "  ${CYAN}[?]${NC} ${BOLD}${prompt}${NC} ${DIM}(↑/↓ move, Enter select)${NC}"
  printf '\e[?25l'
  trap 'printf "\e[?25h"' RETURN

  local drawn=0
  while true; do
    if [[ $drawn -eq 1 ]]; then
      printf "\e[%dA" "$count"
    fi
    for i in "${!opts[@]}"; do
      printf "\r\033[K"
      if [[ $i -eq $cur ]]; then
        echo -e "      ${GREEN}${BOLD}❯ ${opts[$i]}${NC}"
      else
        echo -e "        ${DIM}${opts[$i]}${NC}"
      fi
    done
    drawn=1

    local key rest=""
    IFS= read -rsn1 key || true
    if [[ "$key" == $'\x1b' ]]; then
      read -rsn2 -t 0.1 rest || true
      key+="$rest"
    fi

    case "$key" in
      $'\x1b[A'|$'\x1b[D'|k|K) cur=$(( (cur - 1 + count) % count )) ;;
      $'\x1b[B'|$'\x1b[C'|j|J) cur=$(( (cur + 1) % count )) ;;
      "") break ;;
    esac
  done

  printf -v "$out_var" '%s' "${opts[$cur]}"
}

# Usage: tui_multiselect <out_array_name> <prompt> <opt1> <opt2> ...
# All options start selected by default; Space toggles, 'a' toggles all/none, Enter confirms.
tui_multiselect() {
  local out_arr="$1"
  local prompt="$2"
  shift 2
  local opts=("$@")
  local count=${#opts[@]}

  if [[ $count -eq 0 ]]; then
    eval "${out_arr}=()"
    return 0
  fi

  local -a sel=()
  for ((i=0; i<count; i++)); do sel+=("1"); done

  if [[ ! -t 0 || ! -t 1 ]]; then
    eval "${out_arr}=(\"\${opts[@]}\")"
    return 0
  fi

  echo -e "  ${CYAN}[?]${NC} ${BOLD}${prompt}${NC} ${DIM}(↑/↓ move, Space toggle, a all/none, Enter confirm)${NC}"
  printf '\e[?25l'
  trap 'printf "\e[?25h"' RETURN

  local cur=0
  local win_size=14
  (( count < win_size )) && win_size=$count
  local offset=0
  local drawn=0

  while true; do
    if (( cur < offset )); then
      offset=$cur
    elif (( cur >= offset + win_size )); then
      offset=$(( cur - win_size + 1 ))
    fi

    if [[ $drawn -eq 1 ]]; then
      printf "\e[%dA" "$win_size"
    fi

    for ((row=0; row<win_size; row++)); do
      local idx=$(( offset + row ))
      local box="[ ]"
      [[ "${sel[$idx]}" == "1" ]] && box="${GREEN}[✓]${NC}"
      printf "\r\033[K"
      if [[ $idx -eq $cur ]]; then
        echo -e "      ${CYAN}${BOLD}❯${NC} ${box} ${BOLD}${opts[$idx]}${NC}"
      else
        echo -e "        ${box} ${opts[$idx]}"
      fi
    done
    drawn=1

    local key rest=""
    IFS= read -rsn1 key || true
    if [[ "$key" == $'\x1b' ]]; then
      read -rsn2 -t 0.1 rest || true
      key+="$rest"
    fi

    case "$key" in
      $'\x1b[A'|k|K) cur=$(( (cur - 1 + count) % count )) ;;
      $'\x1b[B'|j|J) cur=$(( (cur + 1) % count )) ;;
      " ")
        if [[ "${sel[$cur]}" == "1" ]]; then sel[$cur]="0"; else sel[$cur]="1"; fi
        ;;
      a|A)
        local any_off=0
        for ((i=0; i<count; i++)); do [[ "${sel[$i]}" == "0" ]] && any_off=1 && break; done
        local target="0"
        [[ $any_off -eq 1 ]] && target="1"
        for ((i=0; i<count; i++)); do sel[$i]="$target"; done
        ;;
      "") break ;;
    esac
  done

  local -a result=()
  for ((i=0; i<count; i++)); do
    [[ "${sel[$i]}" == "1" ]] && result+=("${opts[$i]}")
  done
  eval "${out_arr}=(\"\${result[@]}\")"
}

load_env() {
  if [[ ! -f "$ENV_FILE" ]]; then
    die ".env not found at ${ENV_FILE}. Run 'ragy init' first."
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
    die "Project selection file not found (${PROJECTS_LIST_FILE}). Run 'ragy init' first."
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
