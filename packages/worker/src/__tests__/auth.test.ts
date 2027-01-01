import { describe, expect, it } from 'vitest';
import {
  createSessionToken,
  extractSessionToken,
  verifyAdminPassword,
  verifySessionToken,
  verifyUiRequest,
} from '../auth.js';
import type { WorkerEnv } from '../env.js';

const baseEnv = {
  CONTROL_PLANE: {} as DurableObjectNamespace,
  ADMIN_PASSWORD: 'test-admin-password-1234',
  ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
} satisfies WorkerEnv;

describe('worker admin auth', () => {
  it('verifies matching admin password and rejects wrong password', async () => {
    expect(await verifyAdminPassword('test-admin-password-1234', baseEnv)).toBe(true);
    expect(await verifyAdminPassword('wrong-password', baseEnv)).toBe(false);
    expect(await verifyAdminPassword('', baseEnv)).toBe(false);
  });

  it('creates and verifies HMAC-SHA256 session tokens', async () => {
    const token = await createSessionToken(baseEnv);
    const user = await verifySessionToken(token, baseEnv);
    expect(user).toEqual({
      email: 'admin@ragy.local',
      sub: 'admin',
      username: 'admin',
      role: 'admin',
    });

    const [payloadB64, sigB64] = token.split('.') as [string, string];
    const tampered = `${payloadB64}.${sigB64.startsWith('A') ? 'B' : 'A'}${sigB64.slice(1)}`;
    expect(await verifySessionToken(tampered, baseEnv)).toBeNull();
  });

  it('extracts session token from Bearer header, ragy_session cookie, and ?token=', () => {
    const reqBearer = new Request('https://example.workers.dev/api/state', {
      headers: { Authorization: 'Bearer tok_bearer' },
    });
    expect(extractSessionToken(reqBearer)).toBe('tok_bearer');

    const reqCookie = new Request('https://example.workers.dev/api/state', {
      headers: { Cookie: 'other=1; ragy_session=tok_cookie; foo=bar' },
    });
    expect(extractSessionToken(reqCookie)).toBe('tok_cookie');

    const reqQuery = new Request('https://example.workers.dev/ws?role=ui&token=tok_query');
    expect(extractSessionToken(reqQuery)).toBe('tok_query');
  });

  it('authenticates UI request via session token', async () => {
    const token = await createSessionToken(baseEnv);
    const req = new Request('https://example.workers.dev/ws?role=ui&token=' + encodeURIComponent(token));
    const verified = await verifyUiRequest(req, baseEnv);
    expect(verified?.authMethod).toBe('session');
    expect(verified?.user.sub).toBe('admin');

    const unauth = await verifyUiRequest(new Request('https://example.workers.dev/api/state'), baseEnv);
    expect(unauth).toBeNull();
  });
});
