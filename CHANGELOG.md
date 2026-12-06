# Changelog

All notable changes to `remote-agy` are documented in this file.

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

## [0.9.0 - 0.9.2]

### Added
- Bridged Antigravity IDE conversations & brain between `~/.gemini/antigravity` and `~/.gemini/antigravity-cli`, included in `gemini-state.tar.gz`.
- One-click VM login and `tmux` session management.

## [0.1.0 - 0.8.9]

### Added
- Initial Freestyle Cloud VM provisioning, fast-start, Git-first & folder sync, multi-account Antigravity profile switching, and encrypted `.env` vault.
