# Deploying remote-agy v2.0 to Cloudflare (< 5 Minutes)

## 1. Deploy the Control Plane Worker + Durable Object

```bash
cd packages/worker
npx wrangler login
npx wrangler secret put ENCRYPTION_KEY
# Enter a 32+ character random secret (used to encrypt R2 credentials at rest)
npx wrangler deploy
```

Note the deployed Worker URL, e.g. `https://remote-agy-control-plane.<subdomain>.workers.dev`.

## 2. Configure Cloudflare Access (Production Auth)

1. In Cloudflare Zero Trust -> **Access** -> **Applications**, create a Self-hosted application for your Worker/Pages domain.
2. Copy your **Team Domain** (`https://<team>.cloudflareaccess.com`) and **Application Audience (AUD) Tag**.
3. Set them on the Worker:

```bash
npx wrangler secret put CF_ACCESS_TEAM_DOMAIN
npx wrangler secret put CF_ACCESS_AUD
```

*(For local development only, `packages/worker/wrangler.toml` can use `DEV_AUTH_BYPASS = "true"` with `npx wrangler dev`.)*

## 3. Create Cloudflare R2 Bucket(s)

1. In Cloudflare Dashboard -> **R2 Object Storage**, create a bucket (e.g. `ragy-primary`).
2. Create an **R2 API Token** with Object Read & Write permissions.
3. Add additional R2 buckets from separate Cloudflare accounts later as overflow buckets via the Web UI.

## 4. Deploy the Monochrome Web Dashboard (Cloudflare Pages) & Same-Domain Routing

For production **Cloudflare Access** (`Cf-Access-Jwt-Assertion` on `/api/*` and `/ws`), route both the Pages UI and the Worker under the **same domain** (e.g., `ragy.yourdomain.com`):

1. Attach a Custom Domain (`ragy.yourdomain.com`) to your Cloudflare Pages project.
2. In Cloudflare Dashboard -> **Workers Routes**, bind:
   - `ragy.yourdomain.com/api/*` -> `remote-agy-control-plane`
   - `ragy.yourdomain.com/ws*` -> `remote-agy-control-plane`
3. Protect `ragy.yourdomain.com/*` with a single Cloudflare Access Self-hosted application (and bypass `/api/health`, `/api/pair/request`, `/api/pair/poll`, and `/ws` agent token auth if needed, or use a Service Token / same-origin cookie for UI).
4. Set `ALLOWED_ORIGIN = "https://ragy.yourdomain.com"` in `packages/worker/wrangler.toml` (only needed if Pages and Worker are on different origins).

Build and deploy the Web UI (omit `VITE_WORKER_URL` when using same-domain routing):

```bash
cd packages/web
npm run build
npx wrangler pages deploy dist --project-name remote-agy-web
```

## 5. Pair Your First Device

1. Install `restic`, `git`, `tmux`, `gh`, and `freestyle` locally.
2. Run `ragy init` and enter your Worker URL and Vault Master Key.
3. Run `ragy pair` and approve the 6-digit code in the Web Dashboard Onboarding Wizard.
4. Run `ragy daemon start` (or `ragy daemon install-service` on Linux).
