import { describe, it, expect } from 'vitest';
import { encryptString, decryptString, encryptJson, decryptJson, sha256Hex } from '../crypto.js';

describe('crypto', () => {
  it('encrypts and decrypts a string with AES-256-GCM', async () => {
    const secret = 'API_KEY=super-secret-value\nPORT=3000\n';
    const passphrase = 'correct-horse-battery-staple';
    const envelope = await encryptString(secret, passphrase);
    expect(envelope.v).toBe(1);
    expect(envelope.alg).toBe('AES-256-GCM');
    expect(envelope.ct).not.toContain('super-secret-value');

    const decrypted = await decryptString(envelope, passphrase);
    expect(decrypted).toBe(secret);
  });

  it('fails decryption with wrong passphrase', async () => {
    const envelope = await encryptJson({ hello: 'world' }, 'key-1');
    await expect(decryptJson(envelope, 'key-2')).rejects.toThrow(/decrypt/i);
  });

  it('computes deterministic SHA-256 hex digest', async () => {
    const h1 = await sha256Hex('remote-agy');
    const h2 = await sha256Hex('remote-agy');
    expect(h1).toHaveLength(64);
    expect(h1).toBe(h2);
  });
});
