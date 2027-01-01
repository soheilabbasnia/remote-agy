# Changelog

All notable changes to `remote-agy` are documented in this file.

> **Versioning Policy:** `remote-agy` follows pre-1.0 Semantic Versioning (`0.x.y`).
> The project has **not yet reached `1.0.0`**. Early internal labels such as `freestyle-agy-sync v1.0.0` (initial commit) and `v2` (TypeScript monorepo migration) have been normalized into the `0.x.y` history below.

---

## [0.14.0] - 2027-01-01 *(Pre-1.0 — Current)*

### Added
- **Multi-Tenant Control Plane & Admin Panel (`AdminPanel.tsx`)**:
  - PBKDF2-SHA256 (`100,000` iterations) salted password hashing and constant-time verification in `packages/worker/src/auth.ts`.
  - Role-based accounts (`admin` / `user`) with isolated per-tenant `ControlPlaneDO` Durable Object SQLite storage.
  - Dedicated Admin Panel UI for creating users, resetting passwords, deleting accounts, and enforcing per-user VM quotas (`maxVms: 1`).
- **Managed Freestyle Cloud VM API (`packages/worker/src/freestyle.ts`)**:
  - Server-side `FREESTYLE_API_KEY` stored exclusively on Cloudflare Worker secrets (never on client machines).
  - Automatic tenant slug namespacing (`u-<userId>-<slug>`) for strict VM isolation across users.
  - Managed endpoints: `GET /api/vms/managed`, `POST /api/vms/managed/create`, `DELETE /api/vms/managed/:slug`, and `POST /api/vms/managed/:slug/exec`.
  - Migration Mode temporarily allows a 2nd VM during transitions and schedules automatic cleanup of the previous VM after 24 hours.
- **Live Backblaze B2 / S3 Verification (`packages/worker/src/s3-verify.ts`)**:
  - Minimal AWS Signature V4 verifier implemented with Web Crypto API (`POST /api/storage/verify`).
  - Automatically validates `endpoint`, `bucketName`, `accessKeyId` (`keyID`), and `secretAccessKey` (`applicationKey`) with clear 403/404 diagnostics before saving credentials.
- **Zero-SSH Web Antigravity Login (`AgyAccountConnector.tsx`)**:
  - Browser-based Google OAuth flow directly on the managed VM (`POST /api/vms/managed/:slug/agy-login/start` and `/submit`).
  - Installs `agy` CLI automatically on the VM if missing, launches a helper session to capture the Google OAuth URL, lets users paste the authorization code in the browser, verifies, saves, and activates the account label without requiring SSH or a local terminal.
- **4-Step Web Onboarding Wizard (`OnboardingWizard.tsx`)**:
  - Guided setup directly inside the Web Dashboard: **1. Create VM → 2. Connect & Verify Backblaze B2 → 3. Connect Antigravity Account → 4. Optional Client Pairing**.
- **Windows PowerShell Installer (`install.ps1`) & Improved `install.sh`**:
  - Added native `install.ps1` (`-Full` / `-Join`) alongside `install.sh` (`--full` / `--join`).
  - Automatically links `ragy` globally via `npm link --workspace=@remote-agy/agent` (with writable PATH fallback) so `ragy` works immediately in the current terminal.
  - Automatically opens the deployed Panel URL in the default browser after setup.
- **Single-Worker Static Asset Hosting**:
  - Configured `[assets]` in `packages/worker/wrangler.toml` (`directory = "../web/dist"`, `not_found_handling = "single-page-application"`) so the Worker serves both API/WebSocket and the React dashboard from a single domain without Cloudflare Pages.

### Changed
- **Auto-Restart Daemon on Pair**: `ragy pair --worker <url>` now saves `workerUrl` to `~/.ragy/config.json` and automatically restarts `ragyd`.
- **Post-Backup Storage Refresh**: `ragyd` automatically recalculates bucket usage and refreshes the snapshot list after every backup job.
- **Normalized Versioning**: Updated `VERSION`, all workspace `package.json` files, Worker `/api/health`, CLI `--version`, daemon handshake, setup banner, and `DEPLOY.md` (removed outdated `v2.0` heading) to `0.14.0`.

### Fixed
- **Empty Restic Repository Restore**: `resticRestore` checks `resticRepoExists` first and cleanly skips initial restore when a brand-new bucket has no snapshots yet.

---

## [0.13.0] - 2026-12-31

### Added
- **VM Custom Packages Sync (`ragy pkg`)**: Added `ragy pkg <list|add|remove|script>` (`vm-packages.ts`) to track custom `apt` packages, global `npm -g` packages, and `~/.ragy/vm-packages/post-provision.sh` so VM software environments restore automatically across provisions and 30-day migrations.
- **Telegram Receiver & Bot Integration**: Added Telegram bot webhook/file proxy in the Worker (`packages/worker/src/telegram.ts`), `TelegramView` in the Web Dashboard, and `telegram-receiver.ts` on agents to save messages and media into `~/TelContent`.
- **Unison 2-Way Folder Sync**: Added `unison-sync.ts` for fast bidirectional folder sync via Unison v2.53.7 alongside Restic encrypted backups, with automatic installation in `prereqs.ts`.
- **One-Command Interactive Installer (`install.sh`)**: Added `./install.sh` supporting `--full` and `--join` modes for macOS and Linux.
- **Auto-Rebase on Git Push Conflict & Project `.env*` Sync**: `git-sync.ts` automatically stashes, fetches, rebases, and retries push on conflicts, and syncs project `.env*` files via the encrypted Env Vault.

### Changed
- **Client vs. Server Separation**: `agy` and `tmux` remain optional on client machines (`doctor.ts`, `prereqs.ts`).
- **Non-Interactive CLI Flags**: Split `-y, --yes` and `--non-interactive` flags for `sync`, `push`, and `pull`.

### Fixed
- **Primary VM Slug Resolution**: `resolvePrimaryVmSlug` resolves the configured primary VM slug instead of falling back to `agy-vm`.
- **Auto-Restart `agy --remote-control` & Systemd Linger**: `tmux` session `agy` runs in a resilient auto-restart loop, and `loginctl enable-linger` is enabled during Linux service setup.
- **Gemini Sync Remapping**: Improved case-insensitive project path remapping (`/home/ubuntu/projects` vs `Projects`) and protobuf summary rebuilds.

---

## [0.12.0] - 2026-12-06

### Added
- **Bidirectional Antigravity IDE ↔ CLI Bridge (`bridgeIdeAndCli`)**: Synchronizes `conversations/`, `brain/`, and `conversation_summaries.db` between `~/.gemini/antigravity` (Desktop IDE) and `~/.gemini/antigravity-cli` (CLI / Web UI).
- **Client → Server Sync Action**: Added explicit `Client → Server` sync button in Overview alongside `Sync All`, `Server → Client`, and `Backup Server`.
- **Protected Local Workspaces (`preserveWorkspaces`)**: Configurable in `~/.ragy/config.json` to skip Git/folder/`.env` overwrites and protect local chats for active workspaces.
- **Per-Project Pull & Push Actions**: Added per-project `Push` and `Client Pull` buttons in Projects view.

### Changed
- **Unified `Client` Terminology**: Standardized UI labels, daemon logs, and tests to use `Client` instead of `Laptop`.
- **Simplified Sync Flows**: Streamlined dashboard sync actions with automatic VM pull dispatch after Client push/sync.
- **Persistent Staging Directory for Restic Restore**: `pullGeminiState` restores into `~/.ragy/gemini-stage` with `GEMINI_SPECIFIC_EXCLUDES` (skipping `plugin_bin`, `plugin_data`, `log`, `crashes`, etc.).

### Fixed
- **Staged Merge & Proto Summary Rebuild**: Avoided overwriting live `~/.gemini` SQLite DBs or `.pb` summary caches in-place; merges safely with FTS5 index rebuild.
- **SQLite WAL Checkpointing**: Flushes `-wal` frames before backups and merges.
- **VM Pull Routing & Path Resolution**: Fixed `pull` job routing to online VM agents and `vmPath` resolution.

---

## [0.11.0] - 2026-12-06

### Added
- **OS Native Folder Picker & `.env` Auto-Detection**: Added `fs:pick` / `fs:pick_result` protocol (`zenity`/`kdialog` on Linux, `osascript` on macOS, PowerShell on Windows) with multi-folder selection, automatic `GIT`/`FOLDER` type detection, and `.env*` vault discovery.
- **30-Day VM Auto-Migration & Safe Deletion Prompt**: Automatically triggers migration when the primary VM has `<= 1 day` remaining; preserves the old VM until confirmed via `vm_migration_confirm`.
- **Remote VM Deletion Job**: Added `delete_vm` job type to run `freestyle vm delete <slug>` upon confirmation.

### Changed
- **Backblaze B2 / S3-Only Storage UI**: Removed legacy Cloudflare R2 branding/OAuth flows from Storage, Overview, and Projects views.
- **Simplified VM Registration**: Removed manual `freestyle/ubuntu` image input and cron selector; backup cron defaults to `30m`.
- **Streamlined Web UI**: Removed legacy auto-opening modal and topbar `Setup` button (later replaced in `0.14.0` by the new multi-tenant 4-step Onboarding Wizard).

### Fixed
- **Account Deletion Persistence**: `DELETE /internal/accounts/:name` records tombstones in `deleted_agy_accounts` and broadcasts `account:delete`.
- **Antigravity Account Activation**: `account_save` restarts the `agy --remote-control` `tmux` session and reports `activeAccount` immediately.
- **Freestyle VM Online Status Sync**: Synchronized `vms.status` with connected VM agents across heartbeat/connect/disconnect events.

---

## [0.10.0] - 2026-12-05

### Added
- **TypeScript Monorepo Architecture** *(formerly referred to internally as `v2`)*:
  - Migrated to `@remote-agy/core`, `@remote-agy/worker`, `@remote-agy/agent`, and `@remote-agy/web`.
  - Cloudflare Worker + Hibernatable Durable Object (`ControlPlaneDO`) with SQLite storage, WebSocket real-time console, AES-256-GCM encryption, and Restic S3/Backblaze B2 backups.
- **Auto-Patcher Integration**: Integrated `open-antigravity-patcher` with automatic checks on every VM provision/start.

---

## [0.9.2] - 2026-12-04

### Fixed
- Bridged Antigravity IDE conversations and `brain/` from `~/.gemini/antigravity` to `~/.gemini/antigravity-cli` on VMs.

## [0.9.1] - 2026-12-04

### Added
- Included Antigravity conversations, summaries, and `brain/` state in `gemini-state.tar.gz`.

## [0.9.0] - 2026-12-04

### Added
- One-click `Login agy on VM` button attaching to the `tmux` `agy` session.

---

## [0.8.0 - 0.8.9] - 2026-12-04

### Added
- `0.8.9`: Added `kill`, `restart`, and `status` subcommands to legacy `ragy-gui`.
- `0.8.8`: Switched interactive account add to `freestyle vm ssh --exec`.
- `0.8.7`: Added `+ Add New` Pro account button launching OAuth terminal.
- `0.8.6`: Fast-start for already-provisioned VMs without re-running all 8 setup steps.
- `0.8.5`: Asynchronous VM restore with 5s polling to avoid exec timeouts.
- `0.8.4`: Stdin redirection (`</dev/null`) and SSH fallback for `git clone` during restore.
- `0.8.1 - 0.8.3`: Personal Google Drive Client ID/Secret modal, multiline regex detection fix, and shared Client ID warning banner *(later superseded by Backblaze B2 / S3 in `0.11.0`)*.
- `0.8.0`: Compressed `~/.gemini` into a single `gemini-state.tar.gz` archive for single-request uploads.

---

## [0.7.0 - 0.7.7] - 2026-12-04

### Added
- `0.7.0`: Git → VM → Drive pipeline to reduce client upload bandwidth.
- `0.7.3`: `Stop Running Job` button and `/api/cancel` endpoint.
### Changed & Fixed
- `0.7.7`: Live 3s stats updates in GUI; removed restrictive `tpslimit`.
- `0.7.6`: Process-group kill on cancel and binary/log exclusions.
- `0.7.4 - 0.7.5`: Excluded live Antigravity DBs/caches/logs and fixed horizontal overflow.
- `0.7.1 - 0.7.2`: GUI spacing polish and fixed `RCLONE_BACKUP_DIR` env var collision.

---

## [0.6.0 - 0.6.4] - 2026-12-04

### Added
- `0.6.4`: Automatic `.git` repository detection with Git badges.
- `0.6.3`: Card-based workflow layout and pre-provision VM confirmation modal.
- `0.6.2`: In-app folder browser modal with add/remove controls.
- `0.6.1`: Native KDE folder dialog via `Gtk.FileChooserNative` + `GTK_USE_PORTAL=1`.
- `0.6.0`: Legacy 4-step local GUI Setup Wizard and custom folder picker.

---

## [0.5.0] - 2026-12-04

### Added
- Initial local Web GUI control center and desktop launcher.

---

## [0.4.0 - 0.4.3] - 2026-12-04

### Added & Changed
- `0.4.3`: Arrow-key TUI menu & direct OAuth flow replacing raw `rclone` prompts.
- `0.4.2`: Replaced `Laptop` with `Sync Client` in CLI output.
- `0.4.1`: Simplified step headers to `[0/N]` numbered format.
- `0.4.0`: Interactive arrow-key selectors (`confirm`, `tui_select`, `tui_multiselect`).

---

## [0.3.0] - 2026-12-04

### Added
- Framed CLI banner, step progress bars, spinners, checklists, summary panels, and live transfer progress.

---

## [0.2.0] - 2026-12-04

### Added
- Added `VERSION` file, CLI `--version` command, and `v0.2.0` git tag.

---

## [0.1.0] - 2026-12-04

### Added
- Initial release of `remote-agy` (originally committed as `freestyle-agy-sync v1.0.0`, normalized to pre-1.0 `0.1.0`).
- Renamed CLI entrypoint to `ragy` / `remote-agy`.
- Basic Freestyle cloud VM provisioning, Git-aware sync, multi-account profile switcher, and encrypted `.env` vault.
