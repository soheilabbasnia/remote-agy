import type { WorkerEnv } from './env.js';

interface JwkKey {
  kid: string;
  kty: string;
  n: string;
  e: string;
  alg?: string;
}

let cachedJwks: { keys: JwkKey[]; fetchedAt: number } | null = null;
const JWKS_TTL_MS = 5 * 60 * 1000;

export const SESSION_COOKIE_NAME = 'ragy_session';
const DEFAULT_SESSION_TTL_SEC = 60 * 60 * 24 * 7; // 7 days

function base64UrlToUint8Array(b64u: string): Uint8Array {
  const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(b64u.length / 4) * 4, '=');
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function uint8ArrayToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function getSessionHmacKey(env: WorkerEnv): Promise<CryptoKey | null> {
  const secret = env.ADMIN_PASSWORD || env.ENCRYPTION_KEY;
  if (!secret) return null;
  const material = `${env.ADMIN_PASSWORD ?? ''}:${env.ENCRYPTION_KEY ?? ''}`;
  const raw = new TextEncoder().encode(material);
  return crypto.subtle.importKey(
    'raw',
    raw,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

const PBKDF2_ITERATIONS = 100_000;

export async function hashPassword(
  password: string,
  saltB64?: string
): Promise<{ hash: string; salt: string }> {
  const saltBytes = saltB64
    ? base64UrlToUint8Array(saltB64)
    : crypto.getRandomValues(new Uint8Array(16));
  const saltCopy = new Uint8Array(saltBytes.byteLength);
  saltCopy.set(saltBytes);
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltCopy.buffer,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  return {
    hash: uint8ArrayToBase64Url(new Uint8Array(bits)),
    salt: uint8ArrayToBase64Url(saltCopy),
  };
}

export async function verifyPasswordHash(
  password: string,
  expectedHash: string,
  salt: string
): Promise<boolean> {
  if (!password || !expectedHash || !salt) return false;
  const { hash } = await hashPassword(password, salt);
  const a = new TextEncoder().encode(hash);
  const b = new TextEncoder().encode(expectedHash);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

/**
 * Constant-time admin password verification using SHA-256 digests.
 */
export async function verifyAdminPassword(password: string, env: WorkerEnv): Promise<boolean> {
  if (!env.ADMIN_PASSWORD || !password) return false;
  const enc = new TextEncoder();
  const [aBuf, bBuf] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(password)),
    crypto.subtle.digest('SHA-256', enc.encode(env.ADMIN_PASSWORD)),
  ]);
  const a = new Uint8Array(aBuf);
  const b = new Uint8Array(bBuf);
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

export interface SessionIdentity {
  sub: string;
  username: string;
  role: 'admin' | 'user';
  email?: string;
}

export async function createSessionToken(
  env: WorkerEnv,
  identity?: SessionIdentity,
  ttlSeconds = DEFAULT_SESSION_TTL_SEC
): Promise<string> {
  const key = await getSessionHmacKey(env);
  if (!key) {
    throw new Error('ADMIN_PASSWORD or ENCRYPTION_KEY is not configured');
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const sub = identity?.sub ?? 'admin';
  const username = identity?.username ?? 'admin';
  const role = identity?.role ?? 'admin';
  const payload = {
    sub,
    username,
    role,
    email: identity?.email ?? `${username}@ragy.local`,
    iat: nowSec,
    exp: nowSec + ttlSeconds,
  };
  const payloadB64 = uint8ArrayToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64));
  const sigB64 = uint8ArrayToBase64Url(new Uint8Array(sigBuf));
  return `${payloadB64}.${sigB64}`;
}

export async function verifySessionToken(
  token: string,
  env: WorkerEnv
): Promise<VerifiedUiUser | null> {
  if (!token) return null;
  const key = await getSessionHmacKey(env);
  if (!key) return null;

  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts as [string, string];

  try {
    const sigBytes = base64UrlToUint8Array(sigB64);
    const sigCopy = new Uint8Array(sigBytes.byteLength);
    sigCopy.set(sigBytes);

    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      sigCopy.buffer,
      new TextEncoder().encode(payloadB64)
    );
    if (!valid) return null;

    const payload = JSON.parse(
      new TextDecoder().decode(base64UrlToUint8Array(payloadB64))
    ) as { sub?: string; username?: string; role?: 'admin' | 'user'; email?: string; exp?: number };

    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.exp || payload.exp < nowSec) return null;

    const sub = payload.sub ?? 'admin';
    const username = payload.username ?? (sub === 'admin' ? 'admin' : sub);
    const role = payload.role === 'user' ? 'user' : 'admin';

    return {
      email: payload.email ?? `${username}@ragy.local`,
      sub,
      username,
      role,
    };
  } catch {
    return null;
  }
}

export function extractSessionToken(req: Request): string | null {
  const auth = req.headers.get('Authorization') ?? '';
  if (auth.startsWith('Bearer ')) {
    const bearer = auth.slice('Bearer '.length).trim();
    if (bearer) return bearer;
  }

  const cookieHeader = req.headers.get('Cookie') ?? '';
  if (cookieHeader) {
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const name = part.slice(0, idx).trim();
      if (name === SESSION_COOKIE_NAME) {
        const val = decodeURIComponent(part.slice(idx + 1).trim());
        if (val) return val;
      }
    }
  }

  try {
    const url = new URL(req.url);
    const qToken = url.searchParams.get('token');
    if (qToken) return qToken;
  } catch {
    // ignore malformed URL
  }

  return null;
}

async function getAccessJwks(teamDomain: string): Promise<JwkKey[]> {
  const now = Date.now();
  if (cachedJwks && now - cachedJwks.fetchedAt < JWKS_TTL_MS) {
    return cachedJwks.keys;
  }
  const url = `${teamDomain.replace(/\/$/, '')}/cdn-cgi/access/certs`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch Cloudflare Access JWKS (${res.status})`);
  }
  const data = (await res.json()) as { keys?: JwkKey[] };
  const keys = data.keys ?? [];
  cachedJwks = { keys, fetchedAt: now };
  return keys;
}

export interface VerifiedUiUser {
  email: string;
  sub: string;
  username: string;
  role: 'admin' | 'user';
}

export async function verifyCloudflareAccessJwt(
  token: string,
  env: WorkerEnv
): Promise<VerifiedUiUser | null> {
  if (env.DEV_AUTH_BYPASS === 'true') {
    return { email: 'dev@localhost', sub: 'dev-user', username: 'dev', role: 'admin' };
  }

  const teamDomain = env.CF_ACCESS_TEAM_DOMAIN;
  const aud = env.CF_ACCESS_AUD;
  if (!teamDomain || !aud || !token) {
    return null;
  }

  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

  try {
    const header = JSON.parse(new TextDecoder().decode(base64UrlToUint8Array(headerB64))) as {
      kid?: string;
      alg?: string;
    };
    const payload = JSON.parse(new TextDecoder().decode(base64UrlToUint8Array(payloadB64))) as {
      aud?: string | string[];
      exp?: number;
      email?: string;
      sub?: string;
    };

    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.exp || payload.exp < nowSec) return null;

    const audList = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audList.includes(aud)) return null;

    const keys = await getAccessJwks(teamDomain);
    const jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk) return null;

    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      jwk as JsonWebKey,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );

    const signedData = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const sigBytes = base64UrlToUint8Array(sigB64);
    const sigCopy = new Uint8Array(sigBytes.byteLength);
    sigCopy.set(sigBytes);

    const valid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      cryptoKey,
      sigCopy.buffer,
      signedData
    );

    if (!valid) return null;
    const email = payload.email ?? 'access-user';
    return {
      email,
      sub: payload.sub ?? 'access-sub',
      username: email.split('@')[0] || 'access-user',
      role: 'admin',
    };
  } catch {
    return null;
  }
}

export async function verifyUiRequest(
  req: Request,
  env: WorkerEnv
): Promise<{ user: VerifiedUiUser; authMethod: 'dev' | 'access' | 'session' } | null> {
  if (env.DEV_AUTH_BYPASS === 'true') {
    return {
      user: { email: 'dev@localhost', sub: 'dev-user', username: 'dev', role: 'admin' },
      authMethod: 'dev',
    };
  }

  const jwt = req.headers.get('Cf-Access-Jwt-Assertion') ?? '';
  if (jwt && env.CF_ACCESS_TEAM_DOMAIN && env.CF_ACCESS_AUD) {
    const accessUser = await verifyCloudflareAccessJwt(jwt, env);
    if (accessUser) {
      return { user: accessUser, authMethod: 'access' };
    }
  }

  const token = extractSessionToken(req);
  if (token) {
    const sessionUser = await verifySessionToken(token, env);
    if (sessionUser) {
      return { user: sessionUser, authMethod: 'session' };
    }
  }

  return null;
}
