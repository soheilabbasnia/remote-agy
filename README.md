# remote-agy

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform: Linux](https://img.shields.io/badge/Platform-Linux-1793D1.svg?logo=linux&logoColor=white)](#)
[![Sync: rclone](https://img.shields.io/badge/Sync-rclone%20%2F%20Google%20Drive-3776AB.svg)](#)
[![VM: Freestyle](https://img.shields.io/badge/VM-Freestyle.sh-000000.svg)](#)

English | [فارسی](README_FA.md)

Automated migration, incremental Google Drive backup, and one-command disaster recovery for **Antigravity CLI (`agy`)** and local projects on **Freestyle** cloud VMs (`freestyle.sh`).

Designed to minimize personal internet usage by running `agy --remote-control` on a cloud VM while keeping your entire `~/.gemini` state, projects, and Git authentication safely synced via Google Drive.

---

## Architecture

```text
  Laptop  ────(1. init & push)────▶  Google Drive  ────(2. provision)────▶  Freestyle VM
    ▲                                     ▲                                      │
    │                                     │                                      │
    └──────────(4. pull)──────────────────┴──────────(3. cron every 30/60m)──────┘
```

1. **Laptop → Google Drive (`./agy-sync push`)**: Uploads `~/.gemini` (conversations, skills, MCP configs, settings), selected project folders, and optionally Git auth (`~/.gitconfig`, `~/.ssh`), skipping heavy folders like `node_modules/` and `.venv/`.
2. **Google Drive → Freestyle VM (`./agy-sync provision`)**: Creates/connects your Freestyle VM, installs `git`, `tmux`, `rclone`, `gh`, and `agy`, restores everything directly from Google Drive using server bandwidth, creates a `$HOME` compatibility symlink, configures Git auth, sets up automated `cron` backups, and starts `agy --remote-control` inside `tmux`.
3. **Freestyle VM → Google Drive (Automated Cron)**: Incrementally backs up `~/.gemini` and `~/Projects` every 30 or 60 minutes so nothing is lost when free-tier VMs expire after 30 days.
4. **Google Drive → Laptop (`./agy-sync pull`)**: Safely pulls changes from Google Drive back to your laptop with a `--dry-run` preview and confirmation prompt.

---

## Quick Start

### 1. Clone the repository
```bash
git clone https://github.com/soheilabbasnia/remote-agy.git
cd remote-agy
chmod +x ragy scripts/*.sh scripts/vm/*.sh
```

### 2. Initialize on your laptop
```bash
./ragy init
```
The interactive wizard will:
- Install `rclone` (if missing) and symlink `ragy` & `remote-agy` into `~/.local/bin/` so you can run them from anywhere.
- Help you connect Google Drive.
- Generate `.env` with your preferences (backup interval, VM slug, Freestyle team/API key, Git auth sync).
- Let you pick which folders in `~/Projects` to sync.

### 3. Push your initial state to Google Drive
```bash
ragy push
```
*(Use `ragy push --dry-run` to preview first.)*

### 4. Provision your Freestyle VM
```bash
ragy provision
```
On your first VM run, if `agy` asks for OAuth login:
```bash
ragy ssh
agy
# Complete OAuth in browser, then attach or restart tmux:
tmux attach -t agy
```
Then open **[antigravity.google](https://antigravity.google)** in your browser to connect to your remote session.

---

## Commands

| Command | Description |
| :--- | :--- |
| `ragy init` | Install `rclone`, register `ragy`/`remote-agy`, and run the `.env` wizard |
| `ragy push [--dry-run]` | Sync `~/.gemini` and selected projects from Laptop → Google Drive |
| `ragy provision` | Create/configure Freestyle VM, restore from Drive, setup Git auth, `cron`, and `tmux` |
| `ragy pull [--dry-run]` | Sync Google Drive → Laptop (Git-aware incremental merge & diff preview) |
| `ragy account <list\|save\|add\|switch> [name]` | Switch between multiple Antigravity Pro accounts on the VM without losing chats or projects |
| `ragy backup-vm` | Trigger an immediate VM → Google Drive backup |
| `ragy status` | Check VM `tmux` session, `cron` job, and latest backup log |
| `ragy ssh` | Open an interactive SSH session to the Freestyle VM |

*(All commands also work with `remote-agy <command>`.)*

---

## 30-Day VM Renewal (Disaster Recovery)

When your Freestyle VM expires after 30 days:
1. Update `VM_SLUG` in `.env` (or delete the expired VM).
2. Run `./agy-sync provision`.

Your new VM will automatically restore `~/.gemini`, all projects, and Git auth directly from Google Drive using the VM's network.

---

## License

MIT License — see [LICENSE](LICENSE).
