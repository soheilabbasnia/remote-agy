# remote-agy

Git-like synchronization and remote-control platform for **Antigravity CLI (`agy`)** and developer workspaces across local machines (macOS & Linux) and **Freestyle** cloud VMs (`freestyle.sh`).

## Architecture

- **`packages/core`**: Shared Zod schemas, WebSocket RPC protocol, AES-256-GCM encryption, Restic exclude generator, `git status --porcelain -z` parser, and error taxonomy.
- **`packages/worker`**: Cloudflare Worker + Hibernatable Durable Object (`ControlPlaneDO`) with SQLite storage, Admin/JWT auth, device pairing, encrypted multi-account R2 pool & vault metadata, job locks, and real-time pub/sub.
- **`packages/agent`**: Unified CLI (`ragy` / `remote-agy`) and background daemon (`ragyd`) with outbound WSS + local Unix socket IPC (`~/.ragy/daemon.sock`), Restic wrapper, Git-first sync, Env Vault, safe allowlisted `agy` account switcher, and non-interactive Freestyle VM provisioner.
- **`packages/web`**: Strictly monochrome React + Vite + Tailwind dashboard served by the Worker.

---

## Installation (macOS & Linux)

### Prerequisites

- **Node.js 20+** (`node -v`)
- **Git**
- **macOS**: [Homebrew](https://brew.sh) (recommended — the installer uses it to install `restic`, `gh`, and `node` if missing)

### Option 1: One-Command Installer (Recommended)

```bash
git clone <YOUR_REPO_URL> remote-agy
cd remote-agy
./install.sh
```

The interactive installer will:
1. Check **Node.js >= 20** (and offer to install it via Homebrew on macOS if missing).
2. Install missing macOS tools (`restic`, `gh`) via Homebrew.
3. Run `npm install` and `npm run build`.
4. Add `~/.local/bin` to `~/.zshrc` (or `~/.bashrc`) so `ragy` works in any terminal.
5. Let you choose between:
   - **Full setup (`./install.sh --full`, default)** — *Zero-config setup:*
     - Opens **Cloudflare OAuth login** in your browser and grabs the token automatically.
     - Auto-generates all encryption keys & admin password (`~/.ragy/config.json`).
     - Creates the **R2 bucket**, builds & deploys the **Cloudflare Worker + Web Dashboard**, auto-pairs your Mac, starts the **macOS LaunchAgent** (`~/Library/LaunchAgents/com.remote-agy.ragyd.plist`), and opens your **Panel URL** in the browser.
   - **Join an existing panel (`./install.sh --join`)** — *Connect a second Mac/laptop to an already-deployed Worker:*
     - Prompts for your **Cloudflare Worker URL** and **Vault Master Key** (the client-side AES-256-GCM key used to encrypt `.env` files and Restic backups).
     - Auto-installs **Unison v2.53.7** and **Freestyle CLI**, displays a **6-digit Pairing Code**, and starts the background daemon.
6. Run `ragy doctor` to verify all checks pass.

After installation, reload your shell:

```bash
source ~/.zshrc   # or open a new terminal
ragy doctor
ragy daemon status
```

---

### Option 2: Manual Step-by-Step Setup

1. **Install dependencies and build:**
   ```bash
   # On macOS (optional but recommended):
   brew install node restic gh

   npm install
   npm run build
   ```

2. **Configure, pair, and start daemon (joining an existing Worker):**
   ```bash
   node packages/agent/dist/cli.js init --bootstrap
   ```
   *(Or run `node packages/agent/dist/cli.js setup` for a brand-new Cloudflare deployment.)*

3. **Ensure `~/.local/bin` is in your `PATH` (macOS zsh):**
   ```bash
   echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc
   source ~/.zshrc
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
- `ragy account <list|save|add|switch> [name]` — Safe allowlisted Antigravity Pro switcher.
- `ragy storage <list|stats|prune>` — Multi-account R2 storage pool.
- `ragy snapshots <list|restore> [id]` — Point-in-time Restic snapshots.
- `ragy doctor` — Verify dependencies, permissions, and Worker connectivity.

See [DEPLOY.md](./DEPLOY.md) for manual Cloudflare deployment details.
