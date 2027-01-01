# remote-agy (`v0.14.0` — Pre-1.0)

Multi-tenant synchronization and remote-control platform for **Antigravity CLI (`agy`)** and developer workspaces across local machines (macOS, Linux, Windows/WSL2) and **Freestyle** cloud VMs (`freestyle.sh`).

> **Note:** `remote-agy` is under active pre-1.0 development (`0.14.0`). See [CHANGELOG.md](./CHANGELOG.md) for the complete version history from `0.1.0` to `0.14.0`.

---

## Architecture

| Package | Role |
| --- | --- |
| **`packages/core`** | Shared Zod schemas, WebSocket RPC protocol, AES-256-GCM encryption, Restic exclude generator, `git status --porcelain -z` parser, and error taxonomy. |
| **`packages/worker`** | Cloudflare Worker + Hibernatable Durable Object (`ControlPlaneDO`) with isolated **per-tenant SQLite storage**, PBKDF2-SHA256 user auth, Admin user management, **managed Freestyle VM API**, **live AWS SigV4 Backblaze B2 verifier**, **zero-SSH Antigravity OAuth proxy**, Telegram webhook/proxy, and static SPA hosting (`[assets]`). |
| **`packages/agent`** | Unified CLI (`ragy` / `remote-agy`) and background daemon (`ragyd`) with outbound WSS + local Unix socket IPC (`~/.ragy/daemon.sock`), Restic wrapper, Unison 2-way sync, Git-first sync with auto-rebase, encrypted Env Vault, IDE ↔ CLI conversation bridge, `ragy pkg` custom VM package sync, and Telegram receiver (`~/TelContent`). |
| **`packages/web`** | Monochrome React + Vite + Tailwind dashboard served directly by the Worker — includes Login, **Admin Panel**, **4-Step Onboarding Wizard**, Overview, Projects, VMs & Accounts (`AgyAccountConnector`), Telegram, Env Vault Drawer, and Live Console Drawer. |

---

## 1. Installation Guide (macOS, Linux & Windows)

> **Important:** You do **not** need Antigravity (`agy`) or a Freestyle API key installed on your laptop/desktop. `agy` is installed and managed automatically on your cloud VM, and the Freestyle key lives safely inside Cloudflare Worker secrets.

### Prerequisites

- **Node.js 20+** (`node -v`)
- **Git**
- **Restic** & **GitHub CLI (`gh`)** — auto-installed via Homebrew on macOS; on Linux/WSL2 install via your package manager (`sudo apt install restic gh`, `sudo pacman -S restic github-cli`, or `sudo dnf install restic gh`).

### A. macOS & Linux (One-Command Installer)

```bash
git clone <YOUR_REPO_URL> remote-agy
cd remote-agy
./install.sh
```

What `install.sh` does:
1. Checks **Node.js >= 20** (offers Homebrew installation on macOS if missing).
2. On macOS, installs `restic` and `gh` via Homebrew if missing.
3. Runs `npm install` and `npm run build`.
4. Links `ragy` / `remote-agy` globally via `npm link --workspace=@remote-agy/agent` (with fallback to `/opt/homebrew/bin`, `/usr/local/bin`, or `~/.local/bin`) so `ragy` works immediately in your terminal.
5. Offers two modes:
   - **`./install.sh --full` (default — first-time server deployment):** Opens Cloudflare OAuth login, deploys the Worker + Web Dashboard, generates encryption keys, pairs your machine, starts `ragyd` (`launchd` on macOS / `systemd --user` on Linux), and opens the Panel URL in your browser.
   - **`./install.sh --join` (connect a client machine to an existing panel):** Asks for your Worker URL and Vault Master Key, installs Unison v2.53.7, prints a 6-digit pairing code, and starts `ragyd`.
6. Runs `ragy doctor` and opens the Panel URL in your browser.

### B. Windows

You have **three** options:

1. **PowerShell Installer (`install.ps1`) — native CLI build & pairing:**
   ```powershell
   git clone <YOUR_REPO_URL> remote-agy
   cd remote-agy
   .\install.ps1          # Interactive
   .\install.ps1 -Full    # Full Cloudflare deploy
   .\install.ps1 -Join    # Join an existing panel
   ```
   Requires Node.js >= 20. Automatically installs dependencies, builds all workspaces, links `ragy` globally, runs setup/join, runs `ragy doctor`, and opens your Panel URL.

2. **WSL2 (Recommended for full local + server sync daemon):**
   ```powershell
   wsl --install -d Ubuntu
   ```
   Inside Ubuntu (WSL2):
   ```bash
   sudo apt update && sudo apt install -y git curl restic gh
   curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
   sudo apt install -y nodejs
   git clone <YOUR_REPO_URL> remote-agy
   cd remote-agy
   ./install.sh
   ```
   Keep synced projects inside the Linux filesystem (e.g. `~/Projects`) for best Git/Restic/Unison speed.

3. **Browser-Only (Zero local install):**
   If your Worker is already deployed, simply open the Panel URL in any browser. You can create VMs, configure Backblaze B2, sign in to Antigravity, manage accounts, and view Telegram sync without installing anything locally.

---

## 2. First Login & Admin Panel (Multi-Tenant Isolation)

`remote-agy` isolates every user's VMs, projects, Backblaze buckets, encrypted `.env` vault, and Telegram state inside its own dedicated **Durable Object** (`ControlPlaneDO`).

1. Open your deployed **Panel URL** and sign in with your initial admin credentials (`ADMIN_USERNAME` / `ADMIN_PASSWORD` Worker secrets; username defaults to `admin`).
2. The **Admin Panel** is strictly isolated from client workspaces:
   - Create accounts (`role: user` with `maxVms: 1`, or `admin`).
   - Save the generated username & password (shown once on creation).
   - Reset passwords or delete accounts at any time.
3. **Recommended:** Create a separate `user` account for your own daily development work, then sign out and sign back in with that client account to launch the **4-Step Setup Wizard**.

---

## 3. Backblaze B2 Setup Guide (Private S3-Compatible Backups)

All Restic encrypted backups (code snapshots, `~/.gemini` state, `vm-packages` manifests) are stored privately in **your own Backblaze B2 bucket**.

### Step-by-Step in Backblaze (`backblaze.com`)

1. Sign up or log in to [Backblaze B2 Cloud Storage](https://www.backblaze.com/cloud-storage).
2. Go to **Buckets → Create a Bucket**:
   - **Bucket Unique Name:** e.g. `my-ragy-backup` (must be globally unique).
   - **Files in Bucket are:** select **Private**.
   - **Default Encryption:** optional (Restic already encrypts everything client-side with AES-256).
   - Click **Create a Bucket**.
3. On the newly created bucket card, copy the **Endpoint** value (e.g. `s3.us-east-005.backblazeb2.com` or `s3.us-west-004.backblazeb2.com`).
4. Go to **Application Keys → Add a New Application Key**:
   - **Name of Key:** e.g. `ragy-backup-key`
   - **Allow access to Bucket(s):** select your bucket (`my-ragy-backup`)
   - **Type of Access:** **Read and Write**
   - Click **Create New Key**.
5. **Copy immediately** (the secret key is shown only once):
   - `keyID` → enter as **Access Key ID (keyID)**
   - `applicationKey` → enter as **Secret Key (applicationKey)**

### Connecting & Live Verification in `remote-agy`

In the **4-Step Setup Wizard (Step 2: Backblaze)**:
- **Label:** `Backblaze B2` (or any friendly name)
- **Bucket Name:** `my-ragy-backup`
- **S3 Endpoint:** `s3.us-east-005.backblazeb2.com` (the `https://` prefix is added automatically if omitted)
- **Access Key ID (`keyID`)** and **Secret Key (`applicationKey`)**

When you click **Verify & Continue**, the Worker executes a signed **AWS Signature V4** `ListObjectsV2` check (`POST /api/storage/verify`) directly against Backblaze before saving the encrypted credentials:
- `403`: Check `keyID`, `applicationKey`, and ensure **Read and Write** permission is enabled on the selected bucket.
- `404`: Check the **Bucket Name** and **S3 Endpoint** region match your bucket exactly.

---

## 4. Antigravity (`agy`) Login Guide (Zero-SSH Web Flow)

You do **not** need SSH, `tmux`, or a local terminal to authenticate Antigravity on your cloud VM.

### Method A — Zero-SSH Browser Login (Recommended)

Available in **Setup Wizard → Step 3 (Account)** and anytime in **VMs & Accounts** (`AgyAccountConnector`):

1. Enter an **Account Label** (e.g. `primary`, `work`, or `personal`) — used later when switching between multiple Google/Pro accounts.
2. Click **Connect Antigravity Account**.
   - Behind the scenes, the Worker executes a secure helper on your VM (`POST /api/vms/managed/:slug/agy-login/start`). If `agy` is not yet installed on the VM, it installs it automatically from `https://antigravity.google/cli/install.sh`.
3. Click **1. Open Google Sign-In** (or **Copy Link** to open it in another browser/profile).
4. Complete Google sign-in and copy the **authorization code** shown by Google.
5. Paste the code into **2. Paste the authorization code from Google** and click **Verify & Connect**.
   - The Worker submits the code (`POST /api/vms/managed/:slug/agy-login/submit`), verifies authentication, kills any stale `agy` session, saves the profile under your label (`ragy account save "<label>"`), switches to it (`ragy account switch "<label>"`), and marks it active in the dashboard.
6. To add more accounts, click **+ Add Another Account** and repeat with a different label.

### Method B — CLI Account Management

If your daemon is running locally or on a VM:

```bash
ragy account list
ragy account add work       # Interactive login & save
ragy account save primary   # Save current active session
ragy account switch work    # Switch active profile and restart agy tmux session
```

> Deleting an account from the dashboard records a tombstone (`deleted_agy_accounts`) and broadcasts `account:delete` to connected agents so it is removed from disk and will not reappear on refresh.

---

## 5. Managed Freestyle Cloud VMs & 30-Day Lifecycle

- **Create VM (Step 1 of Wizard or VMs view):** Calls `POST /api/vms/managed/create`. The Worker automatically prefixes your VM slug with `u-<userId>-<slug>` and provisions it using the server-side `FREESTYLE_API_KEY`.
- **Quota & Migration Mode:** Each regular user account has a `1 VM` quota. Enabling **Migration mode** temporarily allows a 2nd VM during transitions and schedules automatic deletion of the old VM after **24 hours**.
- **30-Day Auto-Migration:** When the primary VM has `<= 1 day` remaining, the system triggers migration and asks confirmation (`Delete <oldSlug>` / `Keep Old VM`) before removing the legacy VM.
- **Custom VM Packages (`ragy pkg`):** Track custom `apt` packages, global `npm -g` packages, and `~/.ragy/vm-packages/post-provision.sh` so software environments are automatically restored on new VMs:
  ```bash
  ragy pkg list
  ragy pkg add <apt-pkg>
  ragy pkg remove <apt-pkg>
  ragy pkg script
  ```

---

## 6. Sync Features

- **Sync Actions:** `Sync All`, `Server → Client`, `Client → Server`, and `Backup Server` (plus per-project **Push** and **Client Pull**).
- **Git-First + Auto-Rebase:** Detects Git repos automatically; on push conflict it stashes, fetches, rebases, and retries cleanly.
- **Encrypted Env Vault:** AES-256-GCM encryption for project `.env*` files.
- **Unison 2-Way Folder Sync:** Fast bidirectional sync for non-Git folders alongside Restic snapshots.
- **Bidirectional Antigravity IDE ↔ CLI Bridge:** Syncs `conversations/`, `brain/`, and `conversation_summaries.db` between `~/.gemini/antigravity` and `~/.gemini/antigravity-cli` safely using a persistent staging directory (`~/.ragy/gemini-stage`), SQLite WAL checkpointing, and `.pb` summary rebuilds.
- **Protected Local Workspaces (`preserveWorkspaces`):** Set in `~/.ragy/config.json` to protect active local workspaces (e.g. `remote-agy`) from being overwritten during pulls.
- **Telegram Receiver:** Configure a bot token & allowed Telegram IDs in the **Telegram** tab; forwarded messages and media are synced automatically into `~/TelContent`.

---

## 7. Pairing a Client Device

In **Setup Wizard → Step 4 (Client)** or anytime from a terminal:

```bash
ragy pair --worker https://your-worker-url.workers.dev
```

1. The CLI saves `workerUrl` to `~/.ragy/config.json` and displays a **6-digit pairing code**.
2. Enter the code in the dashboard to approve pairing.
3. `ragy pair` automatically saves your device identity (`~/.ragy/device.json`, mode `0600`) and restarts `ragyd` in the background.

---

## 8. Daemon & Background Service

- **macOS (`launchd`):** `~/Library/LaunchAgents/com.remote-agy.ragyd.plist`
  - Logs: `~/.ragy/logs/ragyd.stdout.log`, `~/.ragy/logs/ragyd.stderr.log`
- **Linux (`systemd --user`):** `~/.config/systemd/user/ragyd.service` (with `loginctl enable-linger` enabled)

```bash
ragy daemon status
ragy daemon restart
ragy daemon stop
ragy daemon install-service
```

---

## 9. CLI Reference

| Command | Description |
| --- | --- |
| `ragy init [--bootstrap]` | Initialize `~/.ragy/config.json` (`0600`), install prereqs/symlinks, optionally pair & start daemon. |
| `ragy setup` | Full first-time Cloudflare Worker + Web UI deployment & pairing. |
| `ragy pair [--worker <url>]` | Pair this machine with a 6-digit code, save `workerUrl`, and restart `ragyd`. |
| `ragy daemon <start\|stop\|restart\|status\|install-service>` | Manage the `ragyd` background service. |
| `ragy sync [-y, --yes] [--non-interactive]` | Smart bidirectional sync (Git + Unison + Restic + Env Vault + `~/.gemini`). |
| `ragy push` / `ragy pull` | Directional sync. |
| `ragy env <list\|diff\|push\|pull> [project]` | Manage encrypted `.env*` files. |
| `ragy vm <list\|status\|ssh\|backup\|migrate> [slug]` | Freestyle VM lifecycle. |
| `ragy pkg <list\|add\|remove\|script>` | Manage custom VM packages preserved across migrations. |
| `ragy account <list\|save\|add\|switch> [name]` | Manage Antigravity accounts. |
| `ragy storage <list\|stats\|prune>` | Inspect/prune Backblaze B2 / S3 storage pool. |
| `ragy snapshots <list\|restore> [id]` | List or restore point-in-time Restic snapshots. |
| `ragy doctor` | Verify prerequisites, permissions, daemon, and Worker connectivity. |

See [DEPLOY.md](./DEPLOY.md) for manual Cloudflare Worker deployment and secret configuration.
