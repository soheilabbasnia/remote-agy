/**
 * Minimal AWS Signature V4 (S3-compatible) bucket verifier for Cloudflare Workers.
 * Works with Backblaze B2, Cloudflare R2, MinIO, and AWS S3 using only Web Crypto API.
 */

const enc = new TextEncoder();

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(input));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacRaw(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
  const keyBuf = key instanceof Uint8Array ? key : new Uint8Array(key);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBuf,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return crypto.subtle.sign('HMAC', cryptoKey, enc.encode(data));
}

async function hmacHex(key: ArrayBuffer, data: string): Promise<string> {
  const buf = await hmacRaw(key, data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function inferRegionFromEndpoint(hostname: string): string {
  // Backblaze B2: s3.us-west-004.backblazeb2.com -> us-west-004
  const b2 = hostname.match(/^s3\.([a-z0-9-]+)\.backblazeb2\.com$/i);
  if (b2?.[1]) return b2[1];
  // Cloudflare R2
  if (hostname.endsWith('.r2.cloudflarestorage.com')) return 'auto';
  return 'us-east-1';
}

export interface VerifyS3Params {
  endpoint: string;
  bucketName: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export async function verifyS3Bucket(
  params: VerifyS3Params
): Promise<{ ok: boolean; status: number; error?: string }> {
  let baseUrl: URL;
  try {
    const raw = params.endpoint.trim().startsWith('http')
      ? params.endpoint.trim()
      : `https://${params.endpoint.trim()}`;
    baseUrl = new URL(raw);
  } catch {
    return { ok: false, status: 400, error: 'Invalid S3 endpoint URL.' };
  }

  const bucket = params.bucketName.trim();
  const accessKeyId = params.accessKeyId.trim();
  const secretAccessKey = params.secretAccessKey.trim();
  if (!bucket || !accessKeyId || !secretAccessKey) {
    return { ok: false, status: 400, error: 'Bucket name, Access Key ID, and Secret Key are required.' };
  }

  const region = inferRegionFromEndpoint(baseUrl.hostname);
  const service = 's3';
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // YYYYMMDDTHHMMSSZ
  const dateStamp = amzDate.slice(0, 8);

  const canonicalUri = `/${encodeURIComponent(bucket)}`;
  const canonicalQuery = 'list-type=2&max-keys=1';
  const payloadHash = await sha256Hex('');
  const host = baseUrl.host;

  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';

  const canonicalRequest = [
    'GET',
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = await hmacRaw(enc.encode(`AWS4${secretAccessKey}`), dateStamp);
  const kRegion = await hmacRaw(kDate, region);
  const kService = await hmacRaw(kRegion, service);
  const kSigning = await hmacRaw(kService, 'aws4_request');
  const signature = await hmacHex(kSigning, stringToSign);

  const authHeader = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const targetUrl = `${baseUrl.origin}${canonicalUri}?${canonicalQuery}`;

  try {
    const res = await fetch(targetUrl, {
      method: 'GET',
      headers: {
        Host: host,
        'x-amz-content-sha256': payloadHash,
        'x-amz-date': amzDate,
        Authorization: authHeader,
      },
    });
    if (res.ok) {
      return { ok: true, status: res.status };
    }
    const text = await res.text();
    if (res.status === 403) {
      return {
        ok: false,
        status: 403,
        error: 'Access denied (403). Check your Key ID, Application Key, and Read/Write permission for this bucket.',
      };
    }
    if (res.status === 404) {
      return {
        ok: false,
        status: 404,
        error: `Bucket '${bucket}' not found (404) at ${baseUrl.hostname}.`,
      };
    }
    const codeMatch = text.match(/<Code>([^<]+)<\/Code>/);
    const msgMatch = text.match(/<Message>([^<]+)<\/Message>/);
    const detail = msgMatch?.[1] || codeMatch?.[1] || `HTTP ${res.status}`;
    return { ok: false, status: res.status, error: `Backblaze verification failed: ${detail}` };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: `Could not reach endpoint ${baseUrl.hostname}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
