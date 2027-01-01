# Deploying `remote-agy` v0.14.0 to Cloudflare

In `v0.14.0`, both the **Control Plane Worker (API + WebSocket + Durable Object)** and the **Monochrome Web Dashboard (`packages/web/dist`)** are deployed together as a **single Cloudflare Worker** using `[assets]` in `packages/worker/wrangler.toml`. You do **not** need a separate Cloudflare Pages project.

---

## 1. Automated Deployment (Recommended)

Run the installer from the repository root:

- **macOS / Linux / WSL2:** `./install.sh --full`
- **Windows (PowerShell):** `.\install.ps1 -Full`

This builds all workspaces, handles Cloudflare login, deploys the Worker + Web UI, pairs your machine, and opens the panel URL in your browser.

---

## 2. Manual Deployment

### Step 1 — Build the monorepo (including `packages/web/dist`)

```bash
npm install
npm run build
```

### Step 2 — Configure Wrangler secrets

```bash
cd packages/worker
npx wrangler login

# Required — 32+ char random passphrase used to encrypt Backblaze/vault credentials at rest
npx wrangler secret put ENCRYPTION_KEY

# Required for Admin Panel login
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put ADMIN_USERNAME   # optional; defaults to "admin"

# Required for Managed Cloud VMs & Zero-SSH Antigravity Login
npx wrangler secret put FREESTYLE_API_KEY
```

#### Optional Environment Variables / Secrets (`packages/worker/src/env.ts`)

| Variable | Purpose |
| --- | --- |
| `FREESTYLE_API_BASE` | Override Freestyle API base URL (defaults to `https://api.freestyle.sh`). |
| `PUBLIC_WORKER_URL` | Explicit public URL used for Telegram webhooks / callbacks. |
| `GITHUB_CLIENT_ID` | Optional GitHub OAuth device flow client ID. |
| `CF_OAUTH_CLIENT_ID` | Optional Cloudflare OAuth client ID. |
| `CF_ACCESS_TEAM_DOMAIN` | Optional Cloudflare Access team domain (`https://<team>.cloudflareaccess.com`). |
| `CF_ACCESS_AUD` | Optional Cloudflare Access Application Audience (AUD) tag. |
| `ALLOWED_ORIGIN` | Optional CORS origin override if serving UI separately. |
| `DEV_AUTH_BYPASS` | Must remain `"false"` in production (only `"true"` for local `wrangler dev`). |

### Step 3 — Deploy the Worker + Static Web Assets

```bash
npx wrangler deploy
```

`packages/worker/wrangler.toml` serves `../web/dist` automatically:

```toml
name = "ragy"
main = "src/index.ts"
compatibility_date = "2024-12-01"
compatibility_flags = ["nodejs_compat"]

[assets]
directory = "../web/dist"
binding = "ASSETS"
not_found_handling = "single-page-application"

[durable_objects]
bindings = [
  { name = "CONTROL_PLANE", class_name = "ControlPlaneDO" }
]

[[migrations]]
tag = "v1"
new_sqlite_classes = ["ControlPlaneDO"]
```

Note the deployed URL (e.g. `https://ragy.<subdomain>.workers.dev`).

---

## 3. Initial Setup After Deployment

1. Open your Worker URL in a browser and sign in with `ADMIN_USERNAME` / `ADMIN_PASSWORD`.
2. In the **Admin Panel**, create a regular client account (`role: user`, `maxVms: 1`) and copy the generated password.
3. Sign out and log in with the new client account to launch the **4-Step Setup Wizard**:
   - **Step 1 — VM:** Create your managed Freestyle VM (no Freestyle key needed locally).
   - **Step 2 — Backblaze B2:** Enter your private Bucket Name, S3 Endpoint (e.g. `s3.us-east-005.backblazeb2.com`), `keyID`, and `applicationKey`. Credentials are verified live via AWS Signature V4 (`POST /api/storage/verify`).
   - **Step 3 — Antigravity Account:** Click **Connect Antigravity Account**, open the Google Sign-In link, paste the authorization code, and click **Verify & Connect**.
   - **Step 4 — Client Pairing (optional):** Run `ragy pair --worker <YOUR_WORKER_URL>` on your laptop/desktop, enter the 6-digit code in the wizard, and `ragyd` will start and connect automatically.

---

## 4. Health Check & Local Development

- **Health endpoint:** `GET https://<your-worker-url>/api/health` → `{ "ok": true, "service": "remote-agy-control-plane", "version": "0.14.0" }`
- **Local dev:**
  ```bash
  cd packages/worker
  npx wrangler dev
  ```
