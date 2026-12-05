import { RagyError } from './errors.js';

const PBKDF2_ITERATIONS = 100_000;
const IV_LENGTH = 12;
const SALT_LENGTH = 16;

function getSubtle() {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj?.subtle) {
    throw new RagyError({
      code: 'ERR_CRYPTO_FAILED',
      message: 'Web Crypto API (crypto.subtle) is not available in this runtime.',
      remediation: 'Ensure Node.js 20+ or Cloudflare Workers runtime is used.',
    });
  }
  return cryptoObj.subtle;
}

export function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

export function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const digest = await getSubtle().digest('SHA-256', copy.buffer);
  return toHex(new Uint8Array(digest));
}

export async function deriveAesKey(passphrase: string, salt: Uint8Array) {
  const subtle = getSubtle();
  const raw = new TextEncoder().encode(passphrase);
  const baseKey = await subtle.importKey('raw', raw, 'PBKDF2', false, ['deriveKey']);
  const saltCopy = new Uint8Array(salt.byteLength);
  saltCopy.set(salt);
  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltCopy.buffer,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export interface EncryptedEnvelope {
  v: 1;
  alg: 'AES-256-GCM';
  salt: string; // base64
  iv: string; // base64
  ct: string; // base64 (includes GCM auth tag)
}

export async function encryptString(plaintext: string, passphrase: string): Promise<EncryptedEnvelope> {
  try {
    const subtle = getSubtle();
    const salt = randomBytes(SALT_LENGTH);
    const iv = randomBytes(IV_LENGTH);
    const key = await deriveAesKey(passphrase, salt);
    const data = new TextEncoder().encode(plaintext);
    const ivCopy = new Uint8Array(iv.byteLength);
    ivCopy.set(iv);
    const cipherBuf = await subtle.encrypt({ name: 'AES-GCM', iv: ivCopy.buffer }, key, data);
    return {
      v: 1,
      alg: 'AES-256-GCM',
      salt: toBase64(salt),
      iv: toBase64(iv),
      ct: toBase64(new Uint8Array(cipherBuf)),
    };
  } catch (err) {
    if (err instanceof RagyError) throw err;
    throw new RagyError({
      code: 'ERR_CRYPTO_FAILED',
      message: 'Failed to encrypt payload.',
      remediation: 'Verify encryption key / Vault Master Key is non-empty.',
      cause: err,
    });
  }
}

export async function decryptString(envelope: EncryptedEnvelope, passphrase: string): Promise<string> {
  try {
    const subtle = getSubtle();
    const salt = fromBase64(envelope.salt);
    const iv = fromBase64(envelope.iv);
    const ct = fromBase64(envelope.ct);
    const key = await deriveAesKey(passphrase, salt);
    const ivCopy = new Uint8Array(iv.byteLength);
    ivCopy.set(iv);
    const ctCopy = new Uint8Array(ct.byteLength);
    ctCopy.set(ct);
    const plainBuf = await subtle.decrypt({ name: 'AES-GCM', iv: ivCopy.buffer }, key, ctCopy.buffer);
    return new TextDecoder().decode(plainBuf);
  } catch (err) {
    if (err instanceof RagyError) throw err;
    throw new RagyError({
      code: 'ERR_CRYPTO_FAILED',
      message: 'Failed to decrypt payload. Invalid key or corrupted ciphertext.',
      remediation: 'Ensure the Vault Master Key or Worker ENCRYPTION_KEY matches the key used to encrypt this data.',
      cause: err,
    });
  }
}

export async function encryptJson<T>(value: T, passphrase: string): Promise<EncryptedEnvelope> {
  return encryptString(JSON.stringify(value), passphrase);
}

export async function decryptJson<T>(envelope: EncryptedEnvelope, passphrase: string): Promise<T> {
  const raw = await decryptString(envelope, passphrase);
  return JSON.parse(raw) as T;
}
