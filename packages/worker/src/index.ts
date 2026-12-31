import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { randomBytes, sha256Hex, toHex } from '@remote-agy/core';
import {
  createSessionToken,
  SESSION_COOKIE_NAME,
  verifyAdminPassword,
  verifyUiRequest,
} from './auth.js';
import type { WorkerEnv } from './env.js';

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

function getDoStub(env: WorkerEnv): DurableObjectStub {
  const id = env.CONTROL_PLANE.idFromName('global');
  return env.CONTROL_PLANE.get(id);
}

async function forwardToDo(env: WorkerEnv, path: string, init?: RequestInit): Promise<Response> {
  const stub = getDoStub(env);
  return stub.fetch(new Request(`https://do.internal${path}`, init));
}

async function authenticateUi(req: Request, env: WorkerEnv): Promise<boolean> {
  return (await verifyUiRequest(req, env)) !== null;
}

async function authenticateAgent(req: Request, env: WorkerEnv): Promise<string | null> {
  const auth = req.headers.get('Authorization') ?? '';
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice('Bearer '.length).trim();
  if (!token) return null;
  const res = await forwardToDo(env, '/internal/verify-device', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  const data = (await res.json()) as { device: { id: string } | null };
  return data.device?.id ?? null;
}

async function authenticateUiOrAgent(req: Request, env: WorkerEnv): Promise<boolean> {
  if (await authenticateAgent(req, env)) return true;
  return authenticateUi(req, env);
}

app.get('/api/health', (c) => {
  return c.json({ ok: true, service: 'remote-agy-control-plane', version: '0.13.0' });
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
  if (!c.env.ADMIN_PASSWORD) {
    return c.json({ error: 'ADMIN_PASSWORD is not configured on Worker' }, 400);
  }
  let body: { password?: unknown };
  try {
    body = (await c.req.json()) as { password?: unknown };
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const password = typeof body.password === 'string' ? body.password : '';
  if (!(await verifyAdminPassword(password, c.env))) {
    return c.json({ error: 'Invalid admin password' }, 401);
  }

  const token = await createSessionToken(c.env);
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
    user: { email: 'admin@ragy.local', sub: 'admin' },
  });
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

// Authenticated UI pairing approval
app.post('/api/pair/approve', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/pair/approve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  });
});

// One-time bootstrap token for automated VM provisioning
app.post('/api/pair/bootstrap', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/pair/bootstrap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  });
});

app.get('/api/accounts/:name', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/accounts/${encodeURIComponent(c.req.param('name'))}`, {
    method: 'GET',
  });
});

app.put('/api/accounts/:name', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/accounts/${encodeURIComponent(c.req.param('name'))}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  });
});

app.delete('/api/accounts/:name', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/accounts/${encodeURIComponent(c.req.param('name'))}`, {
    method: 'DELETE',
  });
});

app.get('/api/github-vault', async (c) => {
  const isAgent = Boolean(await authenticateAgent(c.req.raw, c.env));
  if (!isAgent && !(await authenticateUi(c.req.raw, c.env))) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  const wantSecrets = isAgent && c.req.query('includeSecrets') === '1' ? '?includeSecrets=1' : '';
  return forwardToDo(c.env, `/internal/github-vault${wantSecrets}`, { method: 'GET' });
});

app.put('/api/github-vault', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/github-vault', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  });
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
      'User-Agent': 'remote-agy/0.13.0',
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
  });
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
      'User-Agent': 'remote-agy/0.13.0',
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
  });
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
  });
});

app.delete('/api/github/accounts/:id', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/github/accounts/${encodeURIComponent(c.req.param('id'))}`, {
    method: 'DELETE',
  });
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
  return forwardToDo(c.env, '/internal/state', { method: 'GET' });
});

app.post('/api/devices/:id/revoke', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/devices/${encodeURIComponent(c.req.param('id'))}/revoke`, {
    method: 'POST',
  });
});

app.post('/api/buckets', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/buckets', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  });
});

app.delete('/api/buckets/:id', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/buckets/${encodeURIComponent(c.req.param('id'))}`, {
    method: 'DELETE',
  });
});

// Paired agents fetch decrypted R2 credentials directly over TLS
app.get('/api/buckets/credentials', async (c) => {
  const deviceId = await authenticateAgent(c.req.raw, c.env);
  if (!deviceId) return c.json({ error: 'Agent token required' }, 401);
  return forwardToDo(c.env, '/internal/buckets/credentials', { method: 'GET' });
});

app.post('/api/projects', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  });
});

app.patch('/api/projects/:id', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/projects/${encodeURIComponent(c.req.param('id'))}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  });
});

app.delete('/api/projects/:id', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/projects/${encodeURIComponent(c.req.param('id'))}`, {
    method: 'DELETE',
  });
});

app.get('/api/env/:projectId', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/env/${encodeURIComponent(c.req.param('projectId'))}`, {
    method: 'GET',
  });
});

app.put('/api/env/:projectId', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/env/${encodeURIComponent(c.req.param('projectId'))}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  });
});

app.post('/api/vms', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/vms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  });
});

app.delete('/api/vms/:id', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/vms/${encodeURIComponent(c.req.param('id'))}`, {
    method: 'DELETE',
  });
});

app.get('/api/settings', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/settings', { method: 'GET' });
});

app.put('/api/settings', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  });
});

app.post('/api/jobs', async (c) => {
  if (!(await authenticateUiOrAgent(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, '/internal/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: await c.req.text(),
  });
});

app.post('/api/alerts/:id/dismiss', async (c) => {
  if (!(await authenticateUi(c.req.raw, c.env))) return c.json({ error: 'Unauthorized' }, 401);
  return forwardToDo(c.env, `/internal/alerts/${encodeURIComponent(c.req.param('id'))}/dismiss`, {
    method: 'POST',
  });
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
    if (!(await authenticateUi(c.req.raw, c.env))) {
      return c.text('Unauthorized UI WebSocket', 401);
    }
    const stub = getDoStub(c.env);
    return stub.fetch(new Request('https://do.internal/ws?role=ui', c.req.raw));
  }

  if (role === 'agent') {
    const deviceId = await authenticateAgent(c.req.raw, c.env);
    if (!deviceId) {
      return c.text('Unauthorized Agent WebSocket', 401);
    }
    const stub = getDoStub(c.env);
    return stub.fetch(
      new Request(`https://do.internal/ws?role=agent&deviceId=${encodeURIComponent(deviceId)}`, c.req.raw)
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
