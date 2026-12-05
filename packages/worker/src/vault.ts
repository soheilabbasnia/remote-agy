import { decryptJson, encryptJson, type EncryptedEnvelope, RagyError } from '@remote-agy/core';

export function requireEncryptionKey(key: string | undefined): string {
  if (!key || key.trim().length < 8) {
    throw new RagyError({
      code: 'ERR_CRYPTO_FAILED',
      message: 'Worker ENCRYPTION_KEY is not configured or too short.',
      remediation: 'Set ENCRYPTION_KEY (32+ random characters) via `wrangler secret put ENCRYPTION_KEY`.',
    });
  }
  return key;
}

export async function sealSecret<T>(data: T, encryptionKey: string): Promise<string> {
  const envelope = await encryptJson(data, encryptionKey);
  return JSON.stringify(envelope);
}

export async function unsealSecret<T>(serialized: string, encryptionKey: string): Promise<T> {
  const envelope = JSON.parse(serialized) as EncryptedEnvelope;
  return decryptJson<T>(envelope, encryptionKey);
}
