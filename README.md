# remote-agy

Git-like synchronization and remote-control platform for **Antigravity CLI (`agy`)** and developer workspaces across local machines (macOS & Linux) and **Freestyle** cloud VMs (`freestyle.sh`).

## Architecture

- **`packages/core`**: Shared Zod schemas, WebSocket RPC protocol, AES-256-GCM encryption, Restic exclude generator, `git status --porcelain -z` parser, and error taxonomy.
- **`packages/worker`**: Cloudflare Worker + Hibernatable Durable Object (`ControlPlaneDO`) with SQLite storage, Admin/JWT auth, device pairing, encrypted multi-account R2 pool & vault metadata, job locks, and real-time pub/sub.
- **`packages/agent`**: Unified CLI (`ragy` / `remote-agy`) and background daemon (`ragyd`) with outbound WSS + local Unix socket IPC (`~/.ragy/daemon.sock`), Restic wrapper, Git-first sync, Env Vault, safe allowlisted `agy` account switcher, and non-interactive Freestyle VM provisioner.
- **`packages/web`**: Strictly monochrome React + Vite + Tailwind dashboard served by the Worker.

---

## Installation (macOS, Linux & Windows)

> **Note:** You do **not** need Antigravity (`agy`) installed on your laptop/client. `agy` is automatically installed and managed on the cloud VM; your local machine only needs `ragy` if you want local project/file sync or to provision VMs from your CLI. You can also manage everything directly from the **Web Dashboard** in any browser.

### Prerequisites

- **Node.js 20+** (`node -v`)
- **Git**
- **Restic** & **GitHub CLI (`gh`)** (installed automatically on macOS via Homebrew; install via your package manager on Linux/WSL2)

### 1. macOS & Linux (One-Command Installer)

```bash
git clone <YOUR_REPO_URL> remote-agy
cd remote-agy
./install.sh
```

The interactive installer (`install.sh`) supports both **macOS** and **Linux**:
1. Checks **Node.js >= 20** (offers Homebrew installation on macOS if missing).
2. On **macOS**, installs `restic` and `gh` via Homebrew if missing. On **Linux**, install `restic` and `gh` beforehand if needed (e.g., `sudo apt install restic gh` on Ubuntu/Debian, `sudo pacman -S restic github-cli` on Arch, or `sudo dnf install restic gh` on Fedora).
3. Runs `npm install` and `npm run build`.
4. Adds `~/.local/bin` to `~/.zshrc` (macOS/zsh) or `~/.bashrc` (Linux/bash) so `ragy` works in any terminal.
5. Lets you choose between:
   - **Full setup (`./install.sh --full`, default)** — *Zero-config first-time setup:*
     - Opens **Cloudflare OAuth login** in your browser and captures the token automatically.
     - Auto-generates all encryption keys & admin password (`~/.ragy/config.json`).
     - Creates the **R2 bucket**, builds & deploys the **Cloudflare Worker + Web Dashboard**, auto-pairs your machine, starts the background service (**LaunchAgent** on macOS or **systemd `--user`** on Linux), and opens your **Panel URL** in the browser.
   - **Join an existing panel (`./install.sh --join`)** — *Connect a new client machine to an already-deployed Worker:*
     - Prompts for your **Cloudflare Worker URL** and **Vault Master Key** (the client-side AES-256-GCM key used to encrypt `.env` files and Restic backups).
     - Auto-installs **Unison v2.53.7** and **Freestyle CLI**, displays a **6-digit Pairing Code**, and starts the background daemon.
6. Runs `ragy doctor` to verify all checks pass.

After installation, reload your shell:

```bash
# macOS (zsh) / Linux (bash)
source ~/.zshrc   # or: source ~/.bashrc
ragy doctor
ragy daemon status
```

---

### 2. Windows

`ragyd` uses POSIX background services (`systemd`/`launchd`) and Unix domain sockets (`~/.ragy/daemon.sock`), so on Windows you have two options:

- **Option A — WSL2 (Recommended for local + server sync):**
  1. Open PowerShell as Administrator and install WSL2 with Ubuntu (skip if already installed):
     ```powershell
     wsl --install -d Ubuntu
     ```
  2. Open the **Ubuntu (WSL2)** terminal, install prerequisites (`git`, `restic`, `gh`, and Node.js 20+), and run the standard Linux installer:
     ```bash
     sudo apt update && sudo apt install -y git curl restic gh
     curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
     sudo apt install -y nodejs

     git clone <YOUR_REPO_URL> remote-agy
     cd remote-agy
     ./install.sh
     ```
  3. Keep your synced projects inside the Linux filesystem (e.g., `~/Projects`) for best performance with Git, Restic, and Unison.

- **Option B — Server-Only (Zero local install):**
  If you already have a deployed Worker and cloud VM, you do not need to install anything on Windows—open your **Web Dashboard** URL in any browser to manage VMs, Antigravity accounts, Telegram sync, and backups directly on the server.

---

### 3. Manual Step-by-Step Setup (macOS / Linux / WSL2)

1. **Install dependencies and build:**
   ```bash
   # macOS (Homebrew):
   brew install node restic gh

   # Ubuntu / Debian (Linux & WSL2):
   # sudo apt update && sudo apt install -y git restic gh

   npm install
   npm run build
   ```

2. **Configure, pair, and start daemon (joining an existing Worker):**
   ```bash
   node packages/agent/dist/cli.js init --bootstrap
   ```
   *(Or run `node packages/agent/dist/cli.js setup` for a brand-new Cloudflare deployment.)*

3. **Ensure `~/.local/bin` is in your `PATH`:**
   ```bash
   # zsh (macOS):
   echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc

   # bash (Linux / WSL2):
   echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc && source ~/.bashrc
   ```

4. **Verify everything:**
   ```bash
   ragy doctor
   ragy daemon status
   ```

---

## Daemon & Background Service

`ragyd` runs automatically in the background and reconnects on login/reboot:

- **macOS (`launchd`)**: `~/Library/LaunchAgents/com.remote-agy.ragyd.plist`
  - Logs: `~/.ragy/logs/ragyd.stdout.log` and `~/.ragy/logs/ragyd.stderr.log`
- **Linux (`systemd --user`)**: `~/.config/systemd/user/ragyd.service`

Useful commands:

```bash
ragy daemon status           # Check IPC socket & OS service status
ragy daemon restart          # Restart background daemon
ragy daemon stop             # Stop daemon
ragy daemon install-service  # Re-install launchd (macOS) or systemd (Linux) service
```

---

## CLI Commands

- `ragy init [--bootstrap]` — Setup `~/.ragy/config.json` (mode `0600`), install prerequisites & `~/.local/bin/{ragy,remote-agy}` symlinks (and optionally pair + start daemon).
- `ragy setup` — Zero-friction full-stack setup (prerequisites, Cloudflare login, R2 bucket, Worker + Web UI deploy, pairing, daemon).
- `ragy pair` — Pair current machine with the Cloudflare Worker via 6-digit code.
- `ragy daemon <start|stop|restart|status|install-service>` — Manage `ragyd` background daemon.
- `ragy sync [--dry-run]` — Bidirectional sync (Git + Restic + Env Vault + `~/.gemini`).
- `ragy push` / `ragy pull` — Directional sync.
- `ragy env <list|diff|push|pull> [project]` — Manage AES-256-GCM encrypted `.env*` files.
- `ragy vm <list|provision|status|ssh|backup|migrate> [slug]` — Freestyle VM lifecycle.
- `ragy pkg <list|add|remove|script>` — Manage custom VM packages (`apt` / `npm -g` / `post-provision.sh`) preserved across VM migrations.
- `ragy account <list|save|add|switch> [name]` — Safe allowlisted Antigravity Pro switcher.
- `ragy storage <list|stats|prune>` — Multi-account R2 storage pool.
- `ragy snapshots <list|restore> [id]` — Point-in-time Restic snapshots.
- `ragy doctor` — Verify dependencies, permissions, and Worker connectivity.

See [DEPLOY.md](./DEPLOY.md) for manual Cloudflare deployment details.
