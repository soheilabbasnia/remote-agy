import type { WorkerEnv } from './env.js';

export const DEFAULT_FREESTYLE_API_BASE = 'https://api.freestyle.sh';
export const MIGRATION_DELETE_DELAY_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface FreestyleVmSummary {
  slug: string;
  id?: string;
  status?: string;
  createdAt?: string;
  raw?: unknown;
}

export function sanitizeUserPrefix(userId: string): string {
  const cleaned = userId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12);
  return cleaned || 'user';
}

export function buildTenantVmSlug(userId: string, requestedSlug: string): string {
  const prefix = `u-${sanitizeUserPrefix(userId)}-`;
  const clean = requestedSlug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  if (!clean) {
    return `${prefix}vm`;
  }
  if (clean.startsWith(prefix)) {
    return clean.slice(0, 63);
  }
  return `${prefix}${clean}`.slice(0, 63);
}

export function isTenantVmSlug(userId: string, slug: string): boolean {
  const prefix = `u-${sanitizeUserPrefix(userId)}-`;
  return slug.toLowerCase().startsWith(prefix);
}

function getApiBase(env: WorkerEnv): string {
  return (env.FREESTYLE_API_BASE || DEFAULT_FREESTYLE_API_BASE).replace(/\/$/, '');
}

function authHeaders(env: WorkerEnv): Record<string, string> {
  if (!env.FREESTYLE_API_KEY) {
    throw new Error('FREESTYLE_API_KEY is not configured on Worker.');
  }
  return {
    Authorization: `Bearer ${env.FREESTYLE_API_KEY}`,
    'Content-Type': 'application/json',
  };
}

export async function freestyleCreateVm(
  env: WorkerEnv,
  slug: string,
  snapshot = 'freestyle/ubuntu'
): Promise<{ ok: boolean; status: number; data: unknown; error?: string }> {
  const res = await fetch(`${getApiBase(env)}/v5/vms`, {
    method: 'POST',
    headers: authHeaders(env),
    body: JSON.stringify({
      slug,
      snapshotId: snapshot,
      firewall: {
        rules: [{ action: 'allow', source: {}, destination: { public: true } }],
      },
    }),
  });
  const text = await res.text();
  let data: unknown = text;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    // keep raw text
  }
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      data,
      error:
        typeof data === 'object' && data && 'message' in data
          ? String((data as { message: unknown }).message)
          : `Freestyle create VM failed (${res.status})`,
    };
  }
  return { ok: true, status: res.status, data };
}

export async function freestyleDeleteVm(
  env: WorkerEnv,
  slug: string
): Promise<{ ok: boolean; status: number; error?: string }> {
  const res = await fetch(`${getApiBase(env)}/v5/vms/${encodeURIComponent(slug)}`, {
    method: 'DELETE',
    headers: authHeaders(env),
  });
  if (res.ok || res.status === 404) {
    return { ok: true, status: res.status };
  }
  const text = await res.text();
  return {
    ok: false,
    status: res.status,
    error: text || `Freestyle delete VM failed (${res.status})`,
  };
}

export async function freestyleExecVm(
  env: WorkerEnv,
  slug: string,
  command: string,
  timeoutMs = 120_000
): Promise<{ ok: boolean; status: number; data: unknown; error?: string }> {
  const res = await fetch(`${getApiBase(env)}/v5/vms/${encodeURIComponent(slug)}/exec-await`, {
    method: 'POST',
    headers: authHeaders(env),
    body: JSON.stringify({ command, timeoutMs }),
  });
  const text = await res.text();
  let data: unknown = text;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    // keep raw text
  }
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      data,
      error:
        typeof data === 'object' && data && 'message' in data
          ? String((data as { message: unknown }).message)
          : `Freestyle exec failed (${res.status})`,
    };
  }
  return { ok: true, status: res.status, data };
}
