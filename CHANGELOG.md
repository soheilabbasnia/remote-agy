# Changelog

All notable changes to `remote-agy` are documented in this file.

## [0.13.0] - 2026-12-31

### Added
- **VM Custom Packages Sync (`ragy pkg`)**: Added `ragy pkg <list|add|remove|script>` (`vm-packages.ts`) to track custom `apt` packages, global `npm -g` packages, and `~/.ragy/post-provision.sh` so VM software environments are automatically restored across provisions and 30-day migrations.
- **Telegram Receiver & Bot Integration**: Added Telegram bot proxy/webhook support in the Cloudflare Worker (`packages/worker/src/telegram.ts`), a dedicated `TelegramView` in the Web Dashboard, and `telegram-receiver.ts` on agents to sync messages and media into `~/TelContent`.
- **Unison 2-Way Folder Sync**: Added `unison-sync.ts` for fast bidirectional folder synchronization via Unison v2.53.7 alongside Restic backups, with automatic Unison installation in `prereqs.ts`.
- **One-Command Interactive Installer (`install.sh`)**: Added `./install.sh` supporting `--full` (first-time Cloudflare Worker, R2, and Web UI setup) and `--join` (connecting a new client machine).
- **Auto-Rebase on Git Push Conflict & Project `.env*` Sync**: `git-sync.ts` now automatically stashes, fetches, rebases, and retries push when the remote branch is ahead, and syncs project `.env*` files via the encrypted Env Vault.

### Changed
- **Client vs. Server Separation**: `agy` and `tmux` remain strictly optional on client machines (`doctor.ts`, `prereqs.ts`); users can start directly from the cloud VM and Web Dashboard without installing Antigravity locally.
- **Non-Interactive CLI Flags**: Split `-y, --yes` and `--non-interactive` flags for `sync`, `push`, and `pull`.

### Fixed
- **Primary VM Slug Resolution**: `resolvePrimaryVmSlug` now resolves the configured primary VM slug instead of falling back to `agy-vm`.
- **Auto-Restart `agy --remote-control` & Systemd Linger**: `tmux` session `agy` runs in a resilient auto-restart loop, and `loginctl enable-linger` is enabled during Linux service setup.
- **Gemini Sync Remapping**: Improved case-insensitive project path remapping (`/home/ubuntu/projects` vs `Projects`) and protobuf summary rebuilds.

---

## [0.12.0] - 2026-12-06

### Added
- **Bidirectional Antigravity IDE ↔ CLI Bridge (`bridgeIdeAndCli`)**: Synchronizes `conversations/`, `brain/`, and `conversation_summaries.db` bidirectionally between `~/.gemini/antigravity` (Desktop IDE) and `~/.gemini/antigravity-cli` (CLI / Web UI) so chats created on either Server or Client appear on both.
- **Client → Server Sync Action**: Added explicit `Client → Server` sync button in the Overview dashboard alongside `Sync All`, `Server → Client`, and `Backup Server`.
- **Protected Local Workspaces (`preserveWorkspaces`)**: Configurable via `~/.ragy/config.json` to skip Git/folder/.env overwrites and protect local conversation histories for active workspaces such as `remote-agy`.
- **Per-Project Pull & Push Actions**: Added per-project `Push` and `Client Pull` controls in the Projects view.

### Changed
- **Unified `Client` Terminology**: Standardized UI labels, daemon logs, and tests to use `Client` instead of `Laptop`.
- **Simplified Sync Flows**: Streamlined dashboard actions to `Sync All`, `Server → Client`, `Client → Server`, and `Backup Server` with automatic VM pull dispatch after Client push/sync.
- **Persistent Staging Directory for Restic Restore**: `pullGeminiState` now restores into `~/.ragy/gemini-stage` with `GEMINI_SPECIFIC_EXCLUDES` (skipping `plugin_bin`, `plugin_data`, `log`, `crashes`, etc.) so incremental pulls only fetch changed files.

### Fixed
- **Staged Merge & Proto Summary Rebuild**: `pullGeminiState` no longer overwrites live `~/.gemini` SQLite databases or `agyhub_summaries_proto.pb` / `jetbox_summaries_proto.pb` in-place; it merges summaries safely (preserving non-empty titles, `source = ''`, and FTS5 index) and rebuilds the `.pb` summary cache so `language_server` does not clobber merged chats on restart.
- **SQLite WAL Checkpointing**: Flushes `-wal` frames before backups and merges so in-flight Antigravity chats are preserved.
- **VM Pull Routing & Path Resolution**: Fixed `pull` job routing to online VM agents and `vmPath` resolution on VM daemons.

---

## [0.11.0] - 2026-12-06

### Added
- **OS Native Folder Picker & `.env` Auto-Detection**: Added `fs:pick` / `fs:pick_result` protocol support across `core`, `worker`, `agent`, and `web` (`zenity`/`kdialog` on Linux, `osascript` on macOS, PowerShell on Windows) with multi-folder selection, automatic `GIT`/`FOLDER` type detection, and automatic `.env*` discovery & encrypted vault push.
- **30-Day VM Auto-Migration & Safe Deletion Prompt**: Added automatic migration trigger when the primary VM has `<= 1 day` remaining before its 30-day expiry. Old VMs are preserved until the user explicitly confirms deletion via the `vm_migration_confirm` alert (`Delete <oldSlug>` / `Keep Old VM`) in the Overview dashboard.
- **Remote VM Deletion Job**: Added `delete_vm` job type to run `freestyle vm delete <slug>` on confirmation and clean up the Worker database.

### Changed
- **Storage UI Switched Exclusively to Backblaze B2 / S3**: Removed all Cloudflare R2 branding, OAuth flows, and R2-specific fields from the Storage Pool, Overview, and Projects views.
- **Simplified VM Registration**: Removed the `freestyle/ubuntu` image input and cron interval selector (`30m`/`60m`); backup cron is now fixed at `30m` by default.
- **Streamlined Web UI**: Removed the auto-opening onboarding wizard modal and the `Setup` button from the top bar.

### Fixed
- **Account Deletion Persistence**: `DELETE /internal/accounts/:name` now records a deletion tombstone in `deleted_agy_accounts` and broadcasts `account:delete` to connected agents so deleted Antigravity profiles are removed from disk and do not reappear on refresh.
- **Antigravity Account Activation**: `account_save` now restarts the `agy --remote-control` `tmux` session and reports `activeAccount` immediately so newly saved accounts are genuinely active without requiring a manual `Switch`.
- **Freestyle VM Online Status Sync**: `listVms` and agent connect/heartbeat/disconnect handlers now synchronize `vms.status` with connected VM agents so `ragy-vm` displays `online` consistently across both Connected Devices and Freestyle Cloud VMs.

---

## [0.10.0] - 2026-12-05

### Added
- TypeScript monorepo architecture (`@remote-agy/core`, `@remote-agy/worker`, `@remote-agy/agent`, `@remote-agy/web`) with Cloudflare Worker + Durable Objects control plane, WebSocket real-time console, and Restic S3/Backblaze B2 encrypted backups.
- Integrated `open-antigravity-patcher` with automatic check on every VM provision/start.

---

## [0.9.0 - 0.9.2] - 2026-12-05

### Added
- Bridged Antigravity IDE conversations & brain between `~/.gemini/antigravity` and `~/.gemini/antigravity-cli`, included in `gemini-state.tar.gz`.
- One-click VM login and `tmux` session management.

---

## [0.1.0 - 0.8.9] - 2026-12-04

### Added
- Initial Freestyle Cloud VM provisioning, fast-start, Git-first & folder sync, multi-account Antigravity profile switching, and encrypted `.env` vault.
