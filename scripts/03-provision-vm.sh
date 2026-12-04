#!/usr/bin/env bash
# Provision Freestyle VM, restore from Google Drive, configure cron & agy --remote-control

set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/lib/common.sh"

load_env
ensure_rclone
ensure_freestyle

if [[ -n "${FREESTYLE_API_KEY:-}" ]]; then
  export FREESTYLE_API_KEY
fi

push_file_to_vm() {
  local local_path="$1"
  local remote_path="$2"
  local mode="${3:-644}"
  local b64
  b64="$(base64 -w 0 "$local_path")"
  run_freestyle vm exec "$VM_SLUG" -- bash -c "mkdir -p \"\$(dirname \"${remote_path}\")\" && echo '${b64}' | base64 -d > \"${remote_path}\" && chmod '${mode}' \"${remote_path}\""
}

ensure_agy_patched_on_vm() {
  info "Checking Antigravity CLI patch status on VM (open-antigravity-patcher)..."
  run_freestyle vm exec "$VM_SLUG" -- bash -lc '
    set -e
    PATCHER_DIR="$HOME/agy-sync-vm/open-antigravity-patcher"
    if [ -d "${PATCHER_DIR}/.git" ]; then
      git -C "$PATCHER_DIR" pull --ff-only >/dev/null 2>&1 || true
    else
      git clone --depth=1 https://github.com/AvenCores/open-antigravity-patcher.git "$PATCHER_DIR" >/dev/null 2>&1 || true
    fi
    AGY_BIN="$HOME/.local/bin/agy"
    if [ -x "$AGY_BIN" ] && [ -d "${PATCHER_DIR}/source" ] && command -v python3 >/dev/null 2>&1; then
      STATUS="$(PYTHONPATH="${PATCHER_DIR}/source" python3 -c "from patcher.agy.patcher import get_status; print(get_status(\"${AGY_BIN}\")[0])" 2>/dev/null || echo unknown)"
      if [ "$STATUS" = "patched" ]; then
        echo "[+] agy CLI is already patched."
      else
        echo "[*] Patching agy CLI (${STATUS})..."
        tmux kill-session -t agy 2>/dev/null || true
        pkill -x agy 2>/dev/null || true
        sleep 1
        PYTHONPATH="${PATCHER_DIR}/source" python3 -c "from patcher.agy.patcher import do_patch_agy, get_status; do_patch_agy(\"${AGY_BIN}\"); print(\"Patch status:\", get_status(\"${AGY_BIN}\")[0])"
      fi
    fi
  '
}

FORCE_PROVISION=false
for arg in "$@"; do
  [[ "$arg" == "--force" ]] && FORCE_PROVISION=true
done

print_banner
step_bar 1 8 "Checking / Creating Freestyle VM (${VM_SLUG})"
VM_LIST_OUT="$(run_freestyle vm list 2>&1 || true)"
if echo "$VM_LIST_OUT" | grep -qw "$VM_SLUG"; then
  checklist ok "VM '${VM_SLUG}'" "Already exists"
  if ! $FORCE_PROVISION; then
    ALREADY_READY="$(run_freestyle vm exec "$VM_SLUG" -- bash -lc '[ -f "$HOME/agy-sync-vm/restore-from-drive.sh" ] && ([ -x "$HOME/.local/bin/agy" ] || command -v agy >/dev/null 2>&1) && echo YES || echo NO' 2>/dev/null | grep -oE 'YES|NO' | tail -n 1 || echo NO)"
    if [[ "$ALREADY_READY" == "YES" ]]; then
      info "VM is already provisioned! Checking patch & fast-starting cron + agy..."
      ensure_agy_patched_on_vm
      run_freestyle vm exec "$VM_SLUG" -- bash -lc '
        export PATH="$HOME/.local/bin:$PATH"
        sudo service cron start >/dev/null 2>&1 || true
        if tmux has-session -t agy 2>/dev/null; then
          echo "tmux session \"agy\" is already running."
        else
          tmux new-session -d -s agy "$HOME/.local/bin/agy --remote-control"
          echo "Started tmux session \"agy\" running: agy --remote-control"
        fi
      '
      print_panel "VM Ready (Fast Start)" \
        "VM Slug|${VM_SLUG}" \
        "tmux Session|agy (running)" \
        "Web UI|https://antigravity.google"
      exit 0
    fi
  fi
else
  spin "Creating VM '${VM_SLUG}' from snapshot '${VM_SNAPSHOT}'" -- \
    run_freestyle vm create --snapshot-id "$VM_SNAPSHOT" --slug "$VM_SLUG" --no-ssh
fi

step_bar 2 8 "Installing Dependencies on VM (git, tmux, rclone, gh, agy)"
run_freestyle vm exec "$VM_SLUG" -- bash -lc '
  set -e
  export DEBIAN_FRONTEND=noninteractive
  if command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update -qq
    sudo apt-get install -y -qq git tmux curl unzip cron ca-certificates gnupg python3
  fi
  if ! command -v rclone >/dev/null 2>&1; then
    curl -fsSL https://rclone.org/install.sh | sudo bash
  fi
  if ! command -v gh >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
    curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg 2>/dev/null
    sudo chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list >/dev/null
    sudo apt-get update -qq && sudo apt-get install -y -qq gh
  fi
  if [ ! -x "$HOME/.local/bin/agy" ] && ! command -v agy >/dev/null 2>&1; then
    curl -fsSL https://antigravity.google/cli/install.sh | bash
  fi
'
success "VM dependencies installed."

step_bar 3 8 "Transferring rclone.conf & Sync Scripts to VM"
RCLONE_CONF_PATH="$(rclone config file | tail -n 1 | xargs)"
if [[ ! -f "$RCLONE_CONF_PATH" ]]; then
  die "rclone.conf not found at ${RCLONE_CONF_PATH}. Run 'ragy init' first."
fi
push_file_to_vm "$RCLONE_CONF_PATH" "\$HOME/.config/rclone/rclone.conf" 600
push_file_to_vm "$EXCLUDES_FILE" "\$HOME/agy-sync-vm/excludes.txt" 644
push_file_to_vm "${ROOT_DIR}/scripts/vm/backup-to-drive.sh" "\$HOME/agy-sync-vm/backup-to-drive.sh" 755
push_file_to_vm "${ROOT_DIR}/scripts/vm/restore-from-drive.sh" "\$HOME/agy-sync-vm/restore-from-drive.sh" 755
push_file_to_vm "${ROOT_DIR}/scripts/vm/agy-account.sh" "\$HOME/agy-sync-vm/agy-account.sh" 755

TMP_VM_ENV="$(mktemp)"
cat > "$TMP_VM_ENV" <<EOF
RCLONE_REMOTE="${RCLONE_REMOTE}"
RCLONE_BACKUP_DIR="${RCLONE_BACKUP_DIR}"
SYNC_GIT_AUTH="${SYNC_GIT_AUTH}"
EOF
push_file_to_vm "$TMP_VM_ENV" "\$HOME/.agy-sync.env" 600
rm -f "$TMP_VM_ENV"
success "Configs & scripts uploaded to VM."

step_bar 4 8 "Restoring Data from Google Drive -> VM"
run_freestyle vm exec "$VM_SLUG" -- bash -lc '
  rm -f /tmp/agy-restore.rc
  nohup bash -c "\"\$HOME/agy-sync-vm/restore-from-drive.sh\" > \"\$HOME/agy-restore.log\" 2>&1; echo \$? > /tmp/agy-restore.rc" >/dev/null 2>&1 &
'
LAST_LINES=0
while true; do
  sleep 5
  STATUS_OUT="$(run_freestyle vm exec "$VM_SLUG" -- bash -lc "
    total=\$(wc -l < \"\$HOME/agy-restore.log\" 2>/dev/null || echo 0)
    if [ \"\$total\" -gt \"${LAST_LINES}\" ]; then
      tail -n +$((LAST_LINES + 1)) \"\$HOME/agy-restore.log\"
    fi
    if [ -f /tmp/agy-restore.rc ]; then
      echo \"__RESTORE_DONE__:\$(cat /tmp/agy-restore.rc):\$total\"
    else
      echo \"__RESTORE_WAIT__:\$total\"
    fi
  " 2>/dev/null || true)"
  echo "$STATUS_OUT" | grep -v '^__RESTORE_' | grep -v '^npm notice' || true
  if echo "$STATUS_OUT" | grep -q '^__RESTORE_DONE__:'; then
    RC="$(echo "$STATUS_OUT" | grep '^__RESTORE_DONE__:' | head -n 1 | cut -d: -f2)"
    [[ "${RC:-1}" -eq 0 ]] || die "Restore failed on VM with exit code ${RC}"
    break
  fi
  NEW_TOTAL="$(echo "$STATUS_OUT" | grep '^__RESTORE_WAIT__:' | head -n 1 | cut -d: -f2 || true)"
  [[ "$NEW_TOTAL" =~ ^[0-9]+$ ]] && LAST_LINES="$NEW_TOTAL"
done
success "Data restored on VM."

step_bar 5 8 "Creating Home Path Symlink (Compatibility)"
run_freestyle vm exec "$VM_SLUG" -- bash -lc "
  if [ \"\$HOME\" != \"${ORIGINAL_HOME}\" ] && [ ! -e \"${ORIGINAL_HOME}\" ]; then
    sudo mkdir -p \"\$(dirname '${ORIGINAL_HOME}')\"
    sudo ln -sfn \"\$HOME\" \"${ORIGINAL_HOME}\"
    echo \"Created symlink: ${ORIGINAL_HOME} -> \$HOME\"
  else
    echo \"Home path matches or already linked: \$HOME\"
  fi
"

step_bar 6 8 "Git Authentication Check on VM"
HAS_SSH_KEY="$(run_freestyle vm exec "$VM_SLUG" -- bash -c 'ls "$HOME"/.ssh/id_* 2>/dev/null | head -n 1 || true')"
if [[ -n "$HAS_SSH_KEY" ]]; then
  success "SSH key detected on VM (${HAS_SSH_KEY}). Private Git repos via SSH are ready."
else
  warn "No SSH key found on VM."
  echo "Choose Git authentication method for private repos on the VM:"
  echo "  1) Generate a new SSH key on VM & show public key (Recommended)"
  echo "  2) Authenticate GitHub CLI (gh auth login) interactively"
  echo "  3) Skip for now"
  read -r -p "Choice [1]: " GIT_CHOICE
  GIT_CHOICE="${GIT_CHOICE:-1}"
  case "$GIT_CHOICE" in
    1)
      run_freestyle vm exec "$VM_SLUG" -- bash -lc '
        mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
        ssh-keygen -t ed25519 -C "freestyle-vm" -f "$HOME/.ssh/id_ed25519" -N ""
        echo ""
        echo "=== Add this public key to GitHub/GitLab ==="
        cat "$HOME/.ssh/id_ed25519.pub"
        echo "============================================"
      '
      ;;
    2)
      info "Launching interactive SSH for 'gh auth login'..."
      run_freestyle vm ssh "$VM_SLUG" --real-ssh -- gh auth login || true
      ;;
    *)
      info "Skipping Git auth setup."
      ;;
  esac
fi

step_bar 7 8 "Configuring Automated Cron Backup (every ${BACKUP_INTERVAL_MIN}m)"
if [[ "$BACKUP_INTERVAL_MIN" == "60" ]]; then
  CRON_EXPR="0 * * * *"
else
  CRON_EXPR="*/${BACKUP_INTERVAL_MIN} * * * *"
fi
run_freestyle vm exec "$VM_SLUG" -- bash -lc "
  sudo service cron start >/dev/null 2>&1 || true
  (crontab -l 2>/dev/null | grep -v 'agy-sync-vm/backup-to-drive.sh' || true; echo \"${CRON_EXPR} \$HOME/agy-sync-vm/backup-to-drive.sh >> \$HOME/agy-sync-backup.log 2>&1\") | crontab -
"
success "Cron job installed (${CRON_EXPR})."

step_bar 8 8 "Patching & Starting Antigravity Remote Control in tmux"
ensure_agy_patched_on_vm
run_freestyle vm exec "$VM_SLUG" -- bash -lc '
  export PATH="$HOME/.local/bin:$PATH"
  tmux kill-session -t agy 2>/dev/null || true
  pkill -x agy 2>/dev/null || true
  sleep 0.5
  tmux new-session -d -s agy "$HOME/.local/bin/agy --remote-control"
  echo "Started tmux session \"agy\" running: agy --remote-control"
'

print_panel "VM Provisioning Complete" \
  "VM Slug|${VM_SLUG}" \
  "Backup Cron|Every ${BACKUP_INTERVAL_MIN}m" \
  "tmux Session|agy (running)" \
  "Web UI|https://antigravity.google"
hint "If first-time OAuth is needed: run 'ragy ssh' and 'agy' once, or 'tmux attach -t agy'."
