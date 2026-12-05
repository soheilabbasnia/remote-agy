# remote-agy v2.0.0

Git-like synchronization and remote-control platform for **Antigravity CLI (`agy`)** and developer workspaces across local machines and **Freestyle** cloud VMs (`freestyle.sh`).

## Architecture

- **`packages/core`**: Shared Zod schemas, WebSocket RPC protocol, AES-256-GCM encryption, Restic exclude generator, `git status --porcelain -z` parser, and error taxonomy.
- **`packages/worker`**: Cloudflare Worker + Hibernatable Durable Object (`ControlPlaneDO`) with SQLite storage, Cloudflare Access JWT auth, device pairing, encrypted multi-account R2 pool & vault metadata, job locks, and real-time pub/sub.
- **`packages/agent`**: Unified CLI (`ragy` / `remote-agy`) and background daemon (`ragyd`) with outbound WSS + local Unix socket IPC (`~/.ragy/daemon.sock`), Restic wrapper, Git-first sync, Env Vault, safe allowlisted `agy` account switcher, and non-interactive Freestyle VM provisioner.
- **`packages/web`**: Strictly monochrome React + Vite + Tailwind dashboard deployed on Cloudflare Pages.

## Quick Start

```bash
npm install
npm run build
npm test
```

### Local Agent Setup

```bash
node packages/agent/dist/cli.js init
ragy pair
ragy daemon start
ragy doctor
```

### CLI Commands

- `ragy init` — Setup `~/.ragy/config.json` (mode `0600`) & `~/.local/bin/{ragy,remote-agy}` symlinks.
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

See [DEPLOY.md](./DEPLOY.md) for Cloudflare deployment in under 5 minutes.
