import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { randomBytes, sha256Hex, toHex, CreateUserInputSchema, type UserPublic, type VmRecord } from '@remote-agy/core';
import {
  createSessionToken,
  SESSION_COOKIE_NAME,
  verifyAdminPassword,
  verifyUiRequest,
} from './auth.js';
import type { WorkerEnv } from './env.js';
import {
  buildTenantVmSlug,
  freestyleCreateVm,
  freestyleDeleteVm,
  freestyleExecVm,
  isTenantVmSlug,
  MIGRATION_DELETE_DELAY_MS,
} from './freestyle.js';
import { verifyS3Bucket } from './s3-verify.js';

export { ControlPlaneDO } from './do.js';

const app = new Hono<{ Bindings: WorkerEnv }>();

app.use('/api/*', async (c, next) => {
  const allowedList = (c.env.ALLOWED_ORIGIN || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const hasBearer = (c.req.header('Authorization') ?? '').startsWith('Bearer ');
  const middleware = cors({
    origin: (origin) => {
      if (!origin) return '*';
      if (allowedList.length > 0) {
        if (allowedList.includes(origin)) return origin;
        return hasBearer ? origin : '';
      }
      return origin;
    },
    allowHeaders: ['Content-Type', 'Authorization', 'Cf-Access-Jwt-Assertion'],
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    credentials: true,
  });
  return middleware(c, next);
});

function getDoStub(env: WorkerEnv, tenantId = 'admin'): DurableObjectStub {
  // Primary admin stays on 'global' to preserve existing data seamlessly;
  // every other tenant gets an isolated Durable Object.
  const name = !tenantId || tenantId === 'admin' || tenantId === 'dev-user' ? 'global' : `tenant:${tenantId}`;
  const id = env.CONTROL_PLANE.idFromName(name);
  return env.CONTROL_PLANE.get(id);
}

function getRegistryStub(env: WorkerEnv): DurableObjectStub {
  const id = env.CONTROL_PLANE.idFromName('__registry__');
  return env.CONTROL_PLANE.get(id);
}

async function forwardToRegistry(env: WorkerEnv, path: string, init?: RequestInit): Promise<Response> {
  const stub = getRegistryStub(env);
  return stub.fetch(new Request(`https://do.internal${path}`, init));
}

async function ensureRegistryBootstrapped(env: WorkerEnv): Promise<void> {
  if (!env.ADMIN_PASSWORD) return;
  await forwardToRegistry(env, '/internal/registry/bootstrap-admin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: env.ADMIN_USERNAME || 'admin',
      password: env.ADMIN_PASSWORD,
    }),
  });
}

async function forwardToDo(env: WorkerEnv, path: string, init?: RequestInit, tenantId = 'admin'): Promise<Response> {
  const stub = getDoStub(env, tenantId);
  return stub.fetch(new Request(`https://do.internal${path}`, init));
}

async function resolveAgentAuth(req: Request, env: WorkerEnv): Promise<{ deviceId: string; userId: string } | null> {
  const auth = req.headers.get('Authorization') ?? '';
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice('Bearer '.length).trim();
  if (!token) return null;

  // Check central registry for multi-tenant device routing first
  const routeRes = await forwardToRegistry(env, '/internal/registry/device-route/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  const routeData = (await routeRes.json()) as { userId?: string | null; deviceId?: string | null };
  const tenantId = routeData.userId || 'admin';

  const res = await forwardToDo(env, '/internal/verify-device', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  }, tenantId);
  const data = (await res.json()) as { device: { id: string } | null };
  if (!data.device?.id) return null;
  return { deviceId: data.device.id, userId: tenantId };
}

async function resolveRequestTenant(req: Request, env: WorkerEnv): Promise<string> {
  const agent = await resolveAgentAuth(req, env);
  if (agent) return agent.userId;
  const ui = await verifyUiRequest(req, env);
  if (ui) return ui.user.sub;
  return 'admin';
}

async function authenticateUi(req: Request, env: WorkerEnv): Promise<boolean> {
  return (await verifyUiRequest(req, env)) !== null;
}

async function authenticateAgent(req: Request, env: WorkerEnv): Promise<string | null> {
  const agent = await resolveAgentAuth(req, env);
  return agent?.deviceId ?? null;
}

async function authenticateUiOrAgent(req: Request, env: WorkerEnv): Promise<boolean> {
  if (await authenticateAgent(req, env)) return true;
  return authenticateUi(req, env);
}

app.get('/api/health', (c) => {
  return c.json({ ok: true, service: 'remote-agy-control-plane', version: '0.14.0' });
});

app.get('/api/auth/session', async (c) => {
  const verified = await verifyUiRequest(c.req.raw, c.env);
  if (!verified) {
    return c.json(
      { authenticated: false, passwordAuthEnabled: Boolean(c.env.ADMIN_PASSWORD) },
      401
    );
  }
  return c.json({
    authenticated: true,
    user: verified.user,
    devMode: verified.authMethod === 'dev',
    authMethod: verified.authMethod,
  });
});

app.post('/api/auth/login', async (c) => {
  await ensureRegistryBootstrapped(c.env);

  let body: { username?: unknown; password?: unknown };
  try {
    body = (await c.req.json()) as { username?: unknown; password?: unknown };
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!password) {
    return c.json({ error: 'Password is required' }, 400);
  }

  let matchedUser: UserPublic | null = null;
  if (username) {
    const regRes = await forwardToRegistry(c.env, '/internal/registry/verify-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const regData = (await regRes.json()) as { user: UserPublic | null };
    matchedUser = regData.user;
  }

  // Backward-compatible fallback: allow direct ADMIN_PASSWORD login without username (or matching admin username)
  if (!matchedUser && c.env.ADMIN_PASSWORD) {
    const adminUser = (c.env.ADMIN_USERNAME || 'admin').toLowerCase();
    if ((!username || username.toLowerCase() === adminUser) && (await verifyAdminPassword(password, c.env))) {
      matchedUser = {
        id: 'admin',
        username: adminUser,
        role: 'admin',
        maxVms: 1,
        disabled: false,
        createdAt: new Date().toISOString(),
      };
    }
  }

  if (!matchedUser) {
    return c.json({ error: 'Invalid username or password' }, 401);
  }

  const token = await createSessionToken(c.env, {
    sub: matchedUser.id,
    username: matchedUser.username,
    role: matchedUser.role,
    email: `${matchedUser.username}@ragy.local`,
  });
  const isHttps = new URL(c.req.url).protocol === 'https:';
  const cookieAttrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'Max-Age=604800',
    isHttps ? 'SameSite=None; Secure' : 'SameSite=Lax',
  ].join('; ');

  c.header('Set-Cookie', cookieAttrs);
  return c.json({
    ok: true,
    token,
    user: {
      sub: matchedUser.id,
      username: matchedUser.username,
      role: matchedUser.role,
      email: `${matchedUser.username}@ragy.local`,
    },
  });
});

// ---- Admin User Management (multi-tenant) ----
app.get('/api/admin/users', async (c) => {
  const verified = await verifyUiRequest(c.req.raw, c.env);
  if (!verified) return c.json({ error: 'Unauthorized' }, 401);
  if (verified.user.role !== 'admin') return c.json({ error: 'Forbidden' }, 403);
  await ensureRegistryBootstrapped(c.env);
  return forwardToRegistry(c.env, '/internal/registry/users', { method: 'GET' });
});

app.post('/api/admin/users', async (c) => {
  const verified = await verifyUiRequest(c.req.raw, c.env);
  if (!verified) return c.json({ error: 'Unauthorized' }, 401);
  if (verified.user.role !== 'admin') return c.json({ error: 'Forbidden' }, 403);
  await ensureRegistryBootstrapped(c.env);
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const parsed = CreateUserInputSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || 'Invalid user payload' }, 400);
  }
  return forwardToRegistry(c.env, '/internal/registry/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(parsed.data),
  });
});

app.delete('/api/admin/users/:id', async (c) => {
  const verified = await verifyUiRequest(c.req.raw, c.env);
  if (!verified) return c.json({ error: 'Unauthorized' }, 401);
  if (verified.user.role !== 'admin') return c.json({ error: 'Forbidden' }, 403);
  const id = c.req.param('id');
  return forwardToRegistry(c.env, `/internal/registry/users/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
});

app.post('/api/admin/users/:id/reset-password', async (c) => {
  const verified = await verifyUiRequest(c.req.raw, c.env);
  if (!verified) return c.json({ error: 'Unauthorized' }, 401);
  if (verified.user.role !== 'admin') return c.json({ error: 'Forbidden' }, 403);
  const id = c.req.param('id');
  let body: { password?: string };
  try {
    body = (await c.req.json()) as { password?: string };
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  if (!body.password || body.password.length < 6) {
    return c.json({ error: 'Password must be at least 6 characters' }, 400);
  }
  return forwardToRegistry(c.env, `/internal/registry/users/${encodeURIComponent(id)}/reset-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: body.password }),
  });
});

// ---- Backblaze B2 / S3 Bucket Verification ----
app.post('/api/storage/verify', async (c) => {
  const verified = await verifyUiRequest(c.req.raw, c.env);
  if (!verified) return c.json({ error: 'Unauthorized' }, 401);
  let body: {
    endpoint?: string;
    bucketName?: string;
    accessKeyId?: string;
    secretAccessKey?: string;
  };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const result = await verifyS3Bucket({
    endpoint: body.endpoint ?? '',
    bucketName: body.bucketName ?? '',
    accessKeyId: body.accessKeyId ?? '',
    secretAccessKey: body.secretAccessKey ?? '',
  });
  if (!result.ok) {
    return c.json({ ok: false, error: result.error }, result.status >= 400 && result.status < 600 ? (result.status as 400 | 403 | 404 | 502) : 400);
  }
  return c.json({ ok: true });
});

// ---- Managed Freestyle VM Proxy (keeps FREESTYLE_API_KEY strictly on Worker) ----
app.get('/api/vms/managed', async (c) => {
  const verified = await verifyUiRequest(c.req.raw, c.env);
  if (!verified) return c.json({ error: 'Unauthorized' }, 401);
  const tenantId = verified.user.sub;
  const res = await forwardToDo(c.env, '/internal/state', { method: 'GET' }, tenantId);
  const data = (await res.json()) as { vms?: VmRecord[] };
  return c.json({
    freestyleConfigured: Boolean(c.env.FREESTYLE_API_KEY),
    maxActiveVms: 1,
    vms: data.vms ?? [],
  });
});

app.post('/api/vms/managed/create', async (c) => {
  const verified = await verifyUiRequest(c.req.raw, c.env);
  if (!verified) return c.json({ error: 'Unauthorized' }, 401);
  if (!c.env.FREESTYLE_API_KEY) {
    return c.json({ error: 'FREESTYLE_API_KEY is not configured on Worker' }, 503);
  }
  const tenantId = verified.user.sub;
  let body: { slug?: string; snapshot?: string; migrate?: boolean } = {};
  try {
    body = (await c.req.json()) as { slug?: string; snapshot?: string; migrate?: boolean };
  } catch {
    // defaults
  }

  const stateRes = await forwardToDo(c.env, '/internal/state', { method: 'GET' }, tenantId);
  const stateData = (await stateRes.json()) as { vms?: VmRecord[] };
  const existingVms = stateData.vms ?? [];
  const migrate = Boolean(body.migrate);

  // Enforce strict quota: 1 VM normally, up to 2 temporarily during migration
  if (existingVms.length >= 2) {
    return c.json(
      { error: 'Maximum VM limit reached (2 during migration). Please wait for the previous VM to be deleted or delete it first.' },
      409
    );
  }
  if (existingVms.length >= 1 && !migrate) {
    return c.json(
      { error: 'You already have 1 active VM. Use migrate mode to create a replacement (the previous VM will auto-delete after 24 hours).' },
      409
    );
  }

  const baseName = (body.slug || 'vm').trim();
  const slug = buildTenantVmSlug(tenantId, migrate ? `${baseName}-${Date.now().toString(36).slice(-4)}` : baseName);
  const snapshot = body.snapshot || 'freestyle/ubuntu';

  const createRes = await freestyleCreateVm(c.env, slug, snapshot);
  if (!createRes.ok) {
    return c.json({ error: createRes.error || 'Failed to create Freestyle VM', details: createRes.data }, createRes.status === 409 ? 409 : 502);
  }

  // If migrating, schedule the previous VM(s) for automatic deletion in 24 hours
  if (migrate && existingVms.length > 0) {
    const deleteAfter = new Date(Date.now() + MIGRATION_DELETE_DELAY_MS).toISOString();
    for (const oldVm of existingVms) {
      await forwardToDo(
        c.env,
        `/internal/vms/${encodeURIComponent(oldVm.id)}/schedule-delete`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deleteAfter, isMigrationTemp: true }),
        },
        tenantId
      );
    }
  }

  const saveRes = await forwardToDo(
    c.env,
    '/internal/vms',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug,
        snapshot,
        status: 'provisioning',
        primary: true,
        backupIntervalMin: 360,
        ownerUserId: tenantId,
        managed: true,
      }),
    },
    tenantId
  );
  const saved = (await saveRes.json()) as { vm?: VmRecord };

  return c.json({
    ok: true,
    vm: saved.vm,
    migratedFromCount: migrate ? existingVms.length : 0,
    oldVmDeleteAfterHours: migrate && existingVms.length > 0 ? 24 : null,
  });
});

app.delete('/api/vms/managed/:slug', async (c) => {
  const verified = await verifyUiRequest(c.req.raw, c.env);
  if (!verified) return c.json({ error: 'Unauthorized' }, 401);
  const tenantId = verified.user.sub;
  const slug = c.req.param('slug');
  if (verified.user.role !== 'admin' && !isTenantVmSlug(tenantId, slug)) {
    return c.json({ error: 'Forbidden: VM does not belong to this user' }, 403);
  }
  if (c.env.FREESTYLE_API_KEY) {
    await freestyleDeleteVm(c.env, slug);
  }
  await forwardToDo(c.env, `/internal/vms/${encodeURIComponent(slug)}`, { method: 'DELETE' }, tenantId);
  return c.json({ ok: true });
});

app.post('/api/vms/managed/:slug/exec', async (c) => {
  const verified = await verifyUiRequest(c.req.raw, c.env);
  if (!verified) return c.json({ error: 'Unauthorized' }, 401);
  if (!c.env.FREESTYLE_API_KEY) {
    return c.json({ error: 'FREESTYLE_API_KEY is not configured on Worker' }, 503);
  }
  const tenantId = verified.user.sub;
  const slug = c.req.param('slug');
  if (verified.user.role !== 'admin' && !isTenantVmSlug(tenantId, slug)) {
    return c.json({ error: 'Forbidden: VM does not belong to this user' }, 403);
  }
  const body = (await c.req.json()) as { command?: string };
  if (!body.command) return c.json({ error: 'command is required' }, 400);
  const res = await freestyleExecVm(c.env, slug, body.command);
  if (!res.ok) return c.json({ error: res.error || 'Exec failed' }, 502);
  return c.json({ ok: true, result: res.data });
});

// ---- Automated Antigravity CLI (agy) OAuth Login via Freestyle VM PTY ----
const AGY_LOGIN_PY = `
import fcntl, os, pty, re, select, struct, termios, time

URL_FILE = '/tmp/ragy_agy_url.txt'
CODE_FILE = '/tmp/ragy_agy_code.txt'
STATUS_FILE = '/tmp/ragy_agy_status.txt'
TAIL_FILE = '/tmp/ragy_agy_tail.txt'
STAGE_HOME = '/tmp/ragy_agy_stage_home'

def strip_ansi(s):
    return re.sub(r'\\x1b\\[[0-9;?]*[ -/]*[@-~]|\\x1b\\][^\\x07]*\\x07', '', s)

def write_file(path, text):
    with open(path, 'w') as f:
        f.write(text)

REAL_HOME = os.path.expanduser('~')
AGY_BIN = os.path.join(REAL_HOME, '.local', 'bin', 'agy')

def get_token_file(since_ts=0):
    exact_paths = [
        os.path.join(STAGE_HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
        os.path.join(STAGE_HOME, '.config', 'antigravity', 'credential-user-scope'),
    ]
    for p in exact_paths:
        try:
            st = os.stat(p)
            if st.st_size > 20 and (since_ts == 0 or st.st_mtime >= since_ts - 2):
                return p
        except OSError:
            pass
    return None

def has_auth_token(since_ts=0):
    return get_token_file(since_ts) is not None

import shutil
for p in (URL_FILE, CODE_FILE, STATUS_FILE, TAIL_FILE):
    try: os.remove(p)
    except OSError: pass
shutil.rmtree(STAGE_HOME, ignore_errors=True)
os.makedirs(STAGE_HOME, exist_ok=True)
os.symlink(os.path.join(REAL_HOME, '.local'), os.path.join(STAGE_HOME, '.local'))

write_file(STATUS_FILE, 'starting')

pid, fd = pty.fork()
if pid == 0:
    os.environ['HOME'] = STAGE_HOME
    os.execvp(AGY_BIN, [AGY_BIN])
else:
    # Wide terminal prevents OAuth URL line-wrapping
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 500, 0, 0))
    buf = ''
    sent_enter = False
    found_url = False
    sent_code = False
    sent_code_ts = 0
    start = time.time()
    while time.time() - start < 300:
        r, _, _ = select.select([fd], [], [], 0.3)
        if r:
            try:
                chunk = os.read(fd, 8192)
                if not chunk:
                    break
                buf += chunk.decode('utf-8', 'ignore')
            except OSError:
                break
        clean = strip_ansi(buf)
        if sent_code:
            try:
                write_file(TAIL_FILE, clean[-600:])
            except OSError:
                pass
        if not sent_enter and ('Continue with Google' in clean or 'Google OAuth' in clean):
            time.sleep(0.4)
            os.write(fd, b'\\r')
            sent_enter = True
            buf = ''
            continue
        if sent_enter and not found_url and 'https://accounts.google.com/' in clean:
            joined = re.sub(r'\\r?\\n\\s*', '', clean)
            m = re.search(r'(https://accounts\\.google\\.com/o/oauth2/auth\\?[^\\s]+)', joined)
            if m:
                write_file(URL_FILE, m.group(1))
                write_file(STATUS_FILE, 'waiting_code')
                found_url = True
        if found_url and not sent_code and os.path.exists(CODE_FILE):
            with open(CODE_FILE) as f:
                code = f.read().strip()
            if code:
                sent_code_ts = time.time()
                os.write(fd, code.encode('utf-8'))
                time.sleep(0.15)
                os.write(fd, b'\\r')
                sent_code = True
                write_file(STATUS_FILE, 'verifying')
                buf = ''
        if sent_code:
            low = clean.lower()
            tok_path = get_token_file(sent_code_ts)
            if tok_path:
                time.sleep(1.5)
                dst_dir = os.path.join(REAL_HOME, '.gemini', 'antigravity-cli')
                os.makedirs(dst_dir, exist_ok=True)
                shutil.copy2(tok_path, os.path.join(dst_dir, 'antigravity-oauth-token'))
                os.chmod(os.path.join(dst_dir, 'antigravity-oauth-token'), 0o600)
                shutil.rmtree(STAGE_HOME, ignore_errors=True)
                write_file(STATUS_FILE, 'done')
                break
            if 'not eligible for antigravity' in low:
                write_file(STATUS_FILE, 'error:Signed in, but Google reports this account is not eligible for Antigravity in its current location (patcher does not yet support this agy CLI version).')
                break
            if any(k in low for k in ('invalid_grant', 'invalid code', 'expired code', 'failed to exchange', 'bad verification code')):
                write_file(STATUS_FILE, 'error:Invalid or expired authorization code.')
                break
    try:
        os.kill(pid, 9)
    except Exception:
        pass
    try:
        with open(STATUS_FILE) as f:
            st = f.read().strip()
    except OSError:
        st = ''
    if st not in ('done',) and not st.startswith('error:'):
        if has_auth_token(sent_code_ts if sent_code else 0):
            write_file(STATUS_FILE, 'done')
        else:
            write_file(STATUS_FILE, 'error:Login session ended before completing authentication.')
`;

app.post('/api/vms/managed/:slug/agy-login/start', async (c) => {
  const verified = await verifyUiRequest(c.req.raw, c.env);
  if (!verified) return c.json({ error: 'Unauthorized' }, 401);
  if (!c.env.FREESTYLE_API_KEY) {
    return c.json({ error: 'FREESTYLE_API_KEY is not configured on Worker' }, 503);
  }
  const tenantId = verified.user.sub;
  const slug = c.req.param('slug');
  if (verified.user.role !== 'admin' && !isTenantVmSlug(tenantId, slug)) {
    return c.json({ error: 'Forbidden: VM does not belong to this user' }, 403);
  }

  const pyB64 = btoa(AGY_LOGIN_PY);
  const startCmd = [
    'bash -lc \'',
    'if [ ! -x "$HOME/.local/bin/agy" ]; then curl -fsSL https://antigravity.google/cli/install.sh | bash >/tmp/ragy_agy_install.log 2>&1 || { echo "error:Failed to install agy CLI: $(tail -n 3 /tmp/ragy_agy_install.log)"; exit 1; }; fi;',
    'if [ -f /tmp/ragy_agy_login.pid ]; then kill "$(cat /tmp/ragy_agy_login.pid)" 2>/dev/null || true; rm -f /tmp/ragy_agy_login.pid; fi;',
    'rm -f /tmp/ragy_agy_url.txt /tmp/ragy_agy_code.txt /tmp/ragy_agy_status.txt;',
    `echo ${pyB64} | base64 -d > /tmp/ragy_agy_login.py;`,
    'nohup python3 /tmp/ragy_agy_login.py >/tmp/ragy_agy_login.log 2>&1 &',
    'echo $! > /tmp/ragy_agy_login.pid;',
    'for i in $(seq 1 50); do',
    '  if [ -s /tmp/ragy_agy_url.txt ]; then cat /tmp/ragy_agy_url.txt; exit 0; fi;',
    '  if grep -q "^error:" /tmp/ragy_agy_status.txt 2>/dev/null; then cat /tmp/ragy_agy_status.txt; exit 1; fi;',
    '  sleep 0.5;',
    'done;',
    'echo "error:Timed out waiting for Google OAuth URL. Log: $(tail -n 3 /tmp/ragy_agy_login.log 2>/dev/null)"; exit 1',
    '\'',
  ].join(' ');

  const res = await freestyleExecVm(c.env, slug, startCmd, 120_000);
  const out = typeof res.data === 'object' && res.data && 'stdout' in res.data
    ? String((res.data as { stdout?: unknown }).stdout ?? '').trim()
    : '';
  const errOut = typeof res.data === 'object' && res.data && 'stderr' in res.data
    ? String((res.data as { stderr?: unknown }).stderr ?? '').trim()
    : '';

  if (!res.ok || !out.startsWith('https://accounts.google.com/')) {
    return c.json(
      { ok: false, error: out.replace(/^error:/, '') || errOut || res.error || 'Failed to start agy login session.' },
      502
    );
  }
  return c.json({ ok: true, authUrl: out });
});

app.post('/api/vms/managed/:slug/agy-login/submit', async (c) => {
  const verified = await verifyUiRequest(c.req.raw, c.env);
  if (!verified) return c.json({ error: 'Unauthorized' }, 401);
  if (!c.env.FREESTYLE_API_KEY) {
    return c.json({ error: 'FREESTYLE_API_KEY is not configured on Worker' }, 503);
  }
  const tenantId = verified.user.sub;
  const slug = c.req.param('slug');
  if (verified.user.role !== 'admin' && !isTenantVmSlug(tenantId, slug)) {
    return c.json({ error: 'Forbidden: VM does not belong to this user' }, 403);
  }
  let body: { code?: string; label?: string };
  try {
    body = (await c.req.json()) as { code?: string; label?: string };
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const code = (body.code ?? '').trim();
  const label = (body.label ?? 'primary').trim().replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48) || 'primary';
  if (!code) return c.json({ error: 'Authorization code is required.' }, 400);

  const codeB64 = btoa(code);
  const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, '-');
  const submitCmd = [
    'bash -lc \'',
    `echo ${codeB64} | base64 -d > /tmp/ragy_agy_code.txt;`,
    'for i in $(seq 1 50); do',
    '  ST=$(cat /tmp/ragy_agy_status.txt 2>/dev/null || true);',
    `  if [ "$ST" = "done" ]; then tmux kill-session -t agy 2>/dev/null || true; if [ -x "$HOME/.local/bin/ragy" ]; then "$HOME/.local/bin/ragy" account save "${safeLabel}" >/dev/null 2>&1 || true; "$HOME/.local/bin/ragy" account switch "${safeLabel}" >/dev/null 2>&1 || true; fi; rm -f /tmp/ragy_agy_url.txt /tmp/ragy_agy_code.txt /tmp/ragy_agy_status.txt /tmp/ragy_agy_tail.txt /tmp/ragy_agy_login.py /tmp/ragy_agy_login.pid; echo "done"; exit 0; fi;`,
    '  case "$ST" in error:*) echo "$ST"; exit 1;; esac;',
    '  sleep 0.5;',
    'done;',
    'echo "error:Timed out verifying code. Screen: $(tr -s "\\r\\n" " " < /tmp/ragy_agy_tail.txt 2>/dev/null | cut -c1-240)"; exit 1',
    '\'',
  ].join(' ');

  const res = await freestyleExecVm(c.env, slug, submitCmd, 60_000);
  const out = typeof res.data === 'object' && res.data && 'stdout' in res.data
    ? String((res.data as { stdout?: unknown }).stdout ?? '').trim()
    : '';

  if (!res.ok || out !== 'done') {
    return c.json(
      { ok: false, error: out.replace(/^error:/, '') || res.error || 'Failed to verify authorization code.' },
      400
    );
  }
  await forwardToDo(
    c.env,
    `/internal/accounts/${encodeURIComponent(label)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label, active: true, fileCount: 1 }),
    },
    tenantId
  ).catch(() => null);
  return c.json({ ok: true, status: 'done', label });
});

app.post('/api/auth/logout', (c) => {
  const isHttps = new URL(c.req.url).protocol === 'https:';
  const cookieAttrs = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'Max-Age=0',
    isHttps ? 'SameSite=None; Secure' : 'SameSite=Lax',
  ].join('; ');
  c.header('Set-Cookie', cookieAttrs);
  return c.json({ ok: true });
});

// Public device pairing endpoints (no prior token required to request/poll a 6-digit code)
app.post('/api/pair/request', async (c) => {
  const body = await c.req.text();
  return forwardToDo(c.env, '/internal/pair/request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
});

app.get('/api/pair/poll', async (c) => {
  const code = c.req.query('code') ?? '';
  return forwardToDo(c.env, `/internal/pair/poll?code=${encodeURIComponent(code)}`, { method: 'GET' });
});

// Authenticated UI pairing approval (routes paired device into the approving user's DO)
app.post('/api/pair/approve', async (c) => {
  const verified = await verifyUiRequest(c.req.raw, c.env);
  if (!verified) return c.json({ error: 'Unauthorized' }, 401);
  const tenantId = verified.user.sub;
  const rawBody = await c.req.text();
  const res = await forwardToDo(c.env, '/internal/pair/approve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: rawBody,
  }, 'admin');
  const data = (await res.json()) as {
    ok?: boolean;
    error?: string;
    deviceId?: string;
    deviceToken?: string;
    device?: { id: string; name: string; role: string; hostname: string; os: string; arch: string; vmSlug?: string | null };
  };
  if (!res.ok || !data.ok || !data.deviceToken || !data.device) {
    return c.json({ error: data.error || 'Failed to approve pairing code' }, (res.status >= 400 && res.status < 600 ? res.status : 400) as 400 | 404 | 410);
  }

  // Register device route in central registry so agent WS & API calls route to this tenant
  await forwardToRegistry(c.env, '/internal/registry/device-route', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: data.deviceToken, userId: tenantId, deviceId: data.device.id }),
  });

  // Also insert the device into this tenant's isolated DO so it appears immediately in Paired Clients
  if (tenantId !== 'admin' && tenantId !== 'dev-user') {
    await forwardToDo(
      c.env,
      '/internal/devices/import',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: data.deviceToken, device: data.device }),
      },
      tenantId
    );
  }

  return c.json({ ok: true, deviceId: data.deviceId });
});

// One-time bootstrap token for automated VM provisioning
app.post('/api/pair/bootstrap', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  const tenantId = await resolveRequestTenant(c.req.raw, c.env);
  const res = await forwardToDo(c.env, '/internal/pair/bootstrap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  }, tenantId);
  const data = (await res.json()) as { ok?: boolean; deviceToken?: string; deviceId?: string; error?: string };
  if (res.ok && data.ok && data.deviceToken) {
    await forwardToRegistry(c.env, '/internal/registry/device-route', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: data.deviceToken,
        userId: tenantId,
        deviceId: data.deviceId,
      }),
    });
  }
  return c.json(data, res.status as 200 | 400 | 401 | 500);
});

app.get('/api/accounts/:name', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/accounts/${encodeURIComponent(c.req.param('name'))}`, {
    method: 'GET',
  }, await resolveRequestTenant(c.req.raw, c.env));
});

app.put('/api/accounts/:name', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/accounts/${encodeURIComponent(c.req.param('name'))}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  }, await resolveRequestTenant(c.req.raw, c.env));
});

app.delete('/api/accounts/:name', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/accounts/${encodeURIComponent(c.req.param('name'))}`, {
    method: 'DELETE',
  }, await resolveRequestTenant(c.req.raw, c.env));
});

app.get('/api/github-vault', async (c) => {
  const isAgent = Boolean(await authenticateAgent(c.req.raw, c.env));
  if (!isAgent && !(await authenticateUi(c.req.raw, c.env))) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  const wantSecrets = isAgent && c.req.query('includeSecrets') === '1' ? '?includeSecrets=1' : '';
  return forwardToDo(c.env, `/internal/github-vault${wantSecrets}`, { method: 'GET' }, await resolveRequestTenant(c.req.raw, c.env));
});

app.put('/api/github-vault', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/github-vault', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  }, await resolveRequestTenant(c.req.raw, c.env));
});

const DEFAULT_GITHUB_CLIENT_ID = '178c6fc778ccc68e1d6a';

app.post('/api/github/oauth/start', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  const clientId = c.env.GITHUB_CLIENT_ID || DEFAULT_GITHUB_CLIENT_ID;
  const res = await fetch('https://github.com/login/device/code', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      client_id: clientId,
      scope: 'repo read:org workflow',
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    if (res.status === 429) {
      return c.json(
        {
          error:
            'GitHub rate-limited Cloudflare Worker shared egress IP (HTTP 429). Use Advanced / Manual Token below or retry in a few minutes.',
          code: 'ERR_GITHUB_RATE_LIMIT',
          clientId,
        },
        429
      );
    }
    return c.json({ error: `GitHub device flow start failed (${res.status}): ${text}` }, 502);
  }
  const data = (await res.json()) as {
    device_code: string;
    user_code: string;
    verification_uri: string;
    expires_in: number;
    interval: number;
    error?: string;
    error_description?: string;
  };
  if (data.error || !data.device_code) {
    return c.json({ error: data.error_description || data.error || 'Failed to initiate GitHub OAuth' }, 400);
  }
  return c.json({
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    expiresIn: data.expires_in,
    interval: data.interval ?? 5,
  });
});

app.post('/api/github/oauth/poll', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  const { deviceCode } = (await c.req.json()) as { deviceCode?: string };
  if (!deviceCode) return c.json({ error: 'deviceCode is required' }, 400);
  const clientId = c.env.GITHUB_CLIENT_ID || DEFAULT_GITHUB_CLIENT_ID;

  const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      client_id: clientId,
      device_code: deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }),
  });
  if (!tokenRes.ok) {
    if (tokenRes.status === 429) {
      return c.json(
        {
          error: 'GitHub rate-limited Cloudflare Worker shared egress IP (HTTP 429).',
          code: 'ERR_GITHUB_RATE_LIMIT',
        },
        429
      );
    }
    return c.json({ error: `GitHub token exchange failed (${tokenRes.status})` }, 502);
  }
  const tokenData = (await tokenRes.json()) as {
    access_token?: string;
    error?: string;
    error_description?: string;
    interval?: number;
  };
  if (tokenData.error === 'authorization_pending' || tokenData.error === 'slow_down') {
    return c.json({
      status: 'pending',
      error: tokenData.error,
      interval: tokenData.interval,
    });
  }
  if (tokenData.error || !tokenData.access_token) {
    return c.json(
      { status: 'error', error: tokenData.error_description || tokenData.error || 'Authorization failed' },
      400
    );
  }

  const userRes = await fetch('https://api.github.com/user', {
    headers: {
      Authorization: `Bearer ${tokenData.access_token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'remote-agy/0.14.0',
    },
  });
  if (!userRes.ok) {
    return c.json({ error: `Failed to fetch GitHub user (${userRes.status})` }, 502);
  }
  const user = (await userRes.json()) as { login?: string };
  const username = user.login || 'github-user';

  const saveRes = await forwardToDo(c.env, '/internal/github/accounts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username,
      pat: tokenData.access_token,
      active: true,
    }),
  }, await resolveRequestTenant(c.req.raw, c.env));
  if (!saveRes.ok) {
    const errText = await saveRes.text();
    return c.json({ error: `Failed to save GitHub account: ${errText}` }, 500);
  }

  return c.json({ status: 'authorized', username });
});

app.post('/api/github/oauth/complete', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  const { accessToken } = (await c.req.json()) as { accessToken?: string };
  if (!accessToken) return c.json({ error: 'accessToken is required' }, 400);

  const userRes = await fetch('https://api.github.com/user', {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'remote-agy/0.14.0',
    },
  });
  if (!userRes.ok) {
    return c.json({ error: `Failed to fetch GitHub user (${userRes.status})` }, 502);
  }
  const user = (await userRes.json()) as { login?: string };
  const username = user.login || 'github-user';

  const saveRes = await forwardToDo(c.env, '/internal/github/accounts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, pat: accessToken, active: true }),
  }, await resolveRequestTenant(c.req.raw, c.env));
  if (!saveRes.ok) {
    const errText = await saveRes.text();
    return c.json({ error: `Failed to save GitHub account: ${errText}` }, 500);
  }
  return c.json({ status: 'authorized', username });
});

app.post('/api/github/accounts/:id/switch', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/github/accounts/${encodeURIComponent(c.req.param('id'))}/switch`, {
    method: 'POST',
  }, await resolveRequestTenant(c.req.raw, c.env));
});

app.delete('/api/github/accounts/:id', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/github/accounts/${encodeURIComponent(c.req.param('id'))}`, {
    method: 'DELETE',
  }, await resolveRequestTenant(c.req.raw, c.env));
});

const DEFAULT_CF_OAUTH_CLIENT_ID = '54d11594-84e4-41aa-b438-e81b8fa78ee7';

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

app.get('/api/cloudflare/oauth/start', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  const clientId = c.env.CF_OAUTH_CLIENT_ID || DEFAULT_CF_OAUTH_CLIENT_ID;
  const reqOrigin = c.req.header('Origin') || new URL(c.req.url).origin;
  const redirectUri = c.req.query('redirect_uri') || `${reqOrigin.replace(/\/$/, '')}/`;

  const codeVerifier = toBase64Url(randomBytes(32));
  const challengeBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier));
  const codeChallenge = toBase64Url(new Uint8Array(challengeBuf));
  const state = toHex(randomBytes(16));

  await forwardToDo(c.env, '/internal/cloudflare/oauth/state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state, codeVerifier, redirectUri }),
  });

  const authUrl = new URL('https://dash.cloudflare.com/oauth2/auth');
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('scope', 'account:read workers_r2_storage:write user:read offline_access');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');

  return c.json({ authUrl: authUrl.toString(), state, redirectUri });
});

app.post('/api/cloudflare/oauth/callback', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  const body = (await c.req.json()) as {
    code?: string;
    state?: string;
    isPrimary?: boolean;
    bucketName?: string;
  };
  if (!body.code || !body.state) {
    return c.json({ error: 'code and state are required' }, 400);
  }

  const consumeRes = await forwardToDo(c.env, '/internal/cloudflare/oauth/consume', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state: body.state }),
  });
  if (!consumeRes.ok) {
    return c.json({ error: 'Invalid or expired Cloudflare OAuth state' }, 400);
  }
  const { codeVerifier, redirectUri } = (await consumeRes.json()) as {
    codeVerifier: string;
    redirectUri: string;
  };

  const clientId = c.env.CF_OAUTH_CLIENT_ID || DEFAULT_CF_OAUTH_CLIENT_ID;
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: clientId,
    code: body.code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  });

  const tokenRes = await fetch('https://dash.cloudflare.com/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  if (!tokenRes.ok) {
    const errText = await tokenRes.text();
    return c.json({ error: `Cloudflare OAuth token exchange failed (${tokenRes.status}): ${errText}` }, 502);
  }
  const tokenData = (await tokenRes.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!tokenData.access_token) {
    return c.json({ error: 'Cloudflare OAuth did not return an access_token' }, 502);
  }

  const accRes = await fetch('https://api.cloudflare.com/client/v4/accounts?per_page=5', {
    headers: { Authorization: `Bearer ${tokenData.access_token}` },
  });
  if (!accRes.ok) {
    return c.json({ error: `Failed to fetch Cloudflare accounts (${accRes.status})` }, 502);
  }
  const accData = (await accRes.json()) as {
    result?: Array<{ id: string; name?: string }>;
  };
  const account = accData.result?.[0];
  if (!account?.id) {
    return c.json({ error: 'No Cloudflare accounts found for this user' }, 400);
  }

  const expiresAt = tokenData.expires_in
    ? new Date(Date.now() + tokenData.expires_in * 1000).toISOString()
    : undefined;

  await forwardToDo(c.env, '/internal/cloudflare/accounts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      accountId: account.id,
      accountName: account.name,
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token,
      expiresAt,
    }),
  });

  const isPrimary = body.isPrimary ?? true;
  const bucketName = body.bucketName || (isPrimary ? 'ragy-primary' : `ragy-overflow-${Date.now().toString(36)}`);

  // Create R2 bucket (ignore already-exists 409)
  await fetch(`https://api.cloudflare.com/client/v4/accounts/${account.id}/r2/buckets`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${tokenData.access_token}`,
    },
    body: JSON.stringify({ name: bucketName }),
  }).catch(() => {});

  // Attempt to mint R2 S3 API token
  let credentialsRegistered = false;
  try {
    const r2TokRes = await fetch('https://api.cloudflare.com/client/v4/user/tokens', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenData.access_token}`,
      },
      body: JSON.stringify({
        name: `remote-agy-r2-${Date.now()}`,
        policies: [
          {
            effect: 'allow',
            resources: { [`com.cloudflare.api.account.${account.id}`]: '*' },
            permission_groups: [{ id: 'bf7481a1826f439697cb5b5211303f38' }],
          },
        ],
      }),
    });
    if (r2TokRes.ok) {
      const r2Tok = (await r2TokRes.json()) as {
        success?: boolean;
        result?: { id?: string; value?: string };
      };
      if (r2Tok.success && r2Tok.result?.id && r2Tok.result?.value) {
        const secretAccessKey = await sha256Hex(r2Tok.result.value);
        const regRes = await forwardToDo(c.env, '/internal/buckets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            label: isPrimary ? 'Primary R2' : `Overflow (${bucketName})`,
            accountId: account.id,
            bucketName,
            accessKeyId: r2Tok.result.id,
            secretAccessKey,
            quotaLimitGB: 9.5,
            priority: isPrimary ? 0 : 1,
            isPrimary,
            softThresholdPct: 85,
            retentionPolicy: { keepLast: 10, keepDaily: 7, keepWeekly: 4 },
          }),
        });
        credentialsRegistered = regRes.ok;
      }
    }
  } catch {
    // OAuth scope may not allow user token creation; UI will offer Manual S3 Credentials
  }

  return c.json({
    ok: true,
    accountId: account.id,
    accountName: account.name,
    bucketName,
    credentialsRegistered,
  });
});

app.get('/api/cloudflare/accounts', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/cloudflare/accounts', { method: 'GET' });
});

// State & Resources (UI or Paired Agent)
app.get('/api/state', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/state', { method: 'GET' }, await resolveRequestTenant(c.req.raw, c.env));
});

app.post('/api/devices/:id/revoke', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/devices/${encodeURIComponent(c.req.param('id'))}/revoke`, {
    method: 'POST',
  }, await resolveRequestTenant(c.req.raw, c.env));
});

app.post('/api/buckets', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/buckets', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  }, await resolveRequestTenant(c.req.raw, c.env));
});

app.delete('/api/buckets/:id', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/buckets/${encodeURIComponent(c.req.param('id'))}`, {
    method: 'DELETE',
  }, await resolveRequestTenant(c.req.raw, c.env));
});

// Paired agents fetch decrypted R2 credentials directly over TLS
app.get('/api/buckets/credentials', async (c) => {
  const deviceId = await authenticateAgent(c.req.raw, c.env);
  if (!deviceId) return c.json({ error: 'Agent token required' }, 401);
  return forwardToDo(c.env, '/internal/buckets/credentials', { method: 'GET' }, await resolveRequestTenant(c.req.raw, c.env));
});

app.post('/api/projects', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  }, await resolveRequestTenant(c.req.raw, c.env));
});

app.patch('/api/projects/:id', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/projects/${encodeURIComponent(c.req.param('id'))}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  }, await resolveRequestTenant(c.req.raw, c.env));
});

app.delete('/api/projects/:id', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/projects/${encodeURIComponent(c.req.param('id'))}`, {
    method: 'DELETE',
  }, await resolveRequestTenant(c.req.raw, c.env));
});

app.get('/api/env/:projectId', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/env/${encodeURIComponent(c.req.param('projectId'))}`, {
    method: 'GET',
  }, await resolveRequestTenant(c.req.raw, c.env));
});

app.put('/api/env/:projectId', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/env/${encodeURIComponent(c.req.param('projectId'))}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  }, await resolveRequestTenant(c.req.raw, c.env));
});

app.post('/api/vms', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/vms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  }, await resolveRequestTenant(c.req.raw, c.env));
});

app.delete('/api/vms/:id', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/vms/${encodeURIComponent(c.req.param('id'))}`, {
    method: 'DELETE',
  }, await resolveRequestTenant(c.req.raw, c.env));
});

app.get('/api/settings', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/settings', { method: 'GET' }, await resolveRequestTenant(c.req.raw, c.env));
});

app.put('/api/settings', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  }, await resolveRequestTenant(c.req.raw, c.env));
});

app.post('/api/jobs', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  }, await resolveRequestTenant(c.req.raw, c.env));
});

app.post('/api/alerts/:id/dismiss', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/alerts/${encodeURIComponent(c.req.param('id'))}/dismiss`, {
    method: 'POST',
  }, await resolveRequestTenant(c.req.raw, c.env));
});

// Telegram Bot & TelContent Receiver
app.get('/api/telegram/config', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/telegram/config', { method: 'GET' });
});

app.put('/api/telegram/config', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  let body: Record<string, unknown> = {};
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const publicOrigin = new URL(c.req.url).origin;
  return forwardToDo(c.env, '/internal/telegram/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, publicOrigin }),
  });
});

app.delete('/api/telegram/config', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/telegram/config', { method: 'DELETE' });
});

app.post('/api/telegram/allowed-ids', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/telegram/allowed-ids', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  });
});

app.delete('/api/telegram/allowed-ids/:id', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/telegram/allowed-ids/${encodeURIComponent(c.req.param('id'))}`, {
    method: 'DELETE',
  });
});

app.get('/api/telegram/items', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/telegram/items', { method: 'GET' });
});

app.post('/api/telegram/items/:id/retry', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/telegram/items/${encodeURIComponent(c.req.param('id'))}/retry`, {
    method: 'POST',
  });
});

app.delete('/api/telegram/items/:id', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/telegram/items/${encodeURIComponent(c.req.param('id'))}`, {
    method: 'DELETE',
  });
});

app.delete('/api/telegram/items', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/telegram/items', { method: 'DELETE' });
});

app.post('/api/telegram/webhook/:secret', async (c) => {
  return forwardToDo(c.env, `/internal/telegram/webhook/${encodeURIComponent(c.req.param('secret'))}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  });
});

app.get('/api/telegram/file/:fileId', async (c) => {
  const deviceId = await authenticateAgent(c.req.raw, c.env);
  if (!deviceId) return c.json({ error: 'Unauthorized' }, 401);

  const tokenRes = await forwardToDo(c.env, '/internal/telegram/bot-token', { method: 'GET' });
  if (!tokenRes.ok) return c.json({ error: 'Bot not configured' }, 404);
  const { botToken } = (await tokenRes.json()) as { botToken: string };

  const fileId = c.req.param('fileId');
  const metaRes = await fetch(
    `https://api.telegram.org/bot${encodeURIComponent(botToken)}/getFile?file_id=${encodeURIComponent(fileId)}`
  );
  const meta = (await metaRes.json()) as { ok: boolean; result?: { file_path?: string }; description?: string };
  if (!meta.ok || !meta.result?.file_path) {
    return c.json({ error: meta.description ?? 'Telegram getFile failed' }, 404);
  }

  const fileRes = await fetch(
    `https://api.telegram.org/file/bot${encodeURIComponent(botToken)}/${meta.result.file_path}`
  );
  if (!fileRes.ok || !fileRes.body) {
    return c.json({ error: `Failed to download Telegram file (${fileRes.status})` }, 502);
  }

  const headers = new Headers();
  const ct = fileRes.headers.get('Content-Type');
  if (ct) headers.set('Content-Type', ct);
  const cl = fileRes.headers.get('Content-Length');
  if (cl) headers.set('Content-Length', cl);
  return new Response(fileRes.body, { status: 200, headers });
});

// WebSocket Endpoint (/ws?role=ui | /ws?role=agent)
app.get('/ws', async (c) => {
  const upgradeHeader = c.req.header('Upgrade');
  if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
    return c.text('Expected Upgrade: websocket', 426);
  }

  const role = c.req.query('role');
  if (role === 'ui') {
    const verified = await verifyUiRequest(c.req.raw, c.env);
    if (!verified) {
      return c.text('Unauthorized UI WebSocket', 401);
    }
    const stub = getDoStub(c.env, verified.user.sub);
    return stub.fetch(new Request('https://do.internal/ws?role=ui', c.req.raw));
  }

  if (role === 'agent') {
    const agent = await resolveAgentAuth(c.req.raw, c.env);
    if (!agent) {
      return c.text('Unauthorized Agent WebSocket', 401);
    }
    const stub = getDoStub(c.env, agent.userId);
    return stub.fetch(
      new Request(`https://do.internal/ws?role=agent&deviceId=${encodeURIComponent(agent.deviceId)}`, c.req.raw)
    );
  }

  return c.text('Invalid role', 400);
});

app.all('/api/*', (c) => c.json({ error: 'Not Found' }, 404));

// Serve Web Dashboard static assets (SPA fallback) for all other routes
app.all('*', async (c) => {
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.text('Not Found', 404);
});

export default app;
