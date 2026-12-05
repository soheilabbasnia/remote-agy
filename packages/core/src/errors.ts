export type RagyErrorCode =
  | 'ERR_DEPENDENCY_MISSING'
  | 'ERR_INVALID_INPUT'
  | 'ERR_AUTH_UNAUTHORIZED'
  | 'ERR_PAIRING_EXPIRED'
  | 'ERR_R2_CONNECTION'
  | 'ERR_R2_QUOTA_EXCEEDED'
  | 'ERR_RESTIC_FAILED'
  | 'ERR_GIT_CONFLICT'
  | 'ERR_GIT_DIRTY'
  | 'ERR_FREESTYLE_FAILED'
  | 'ERR_VM_EXPIRED'
  | 'ERR_CRYPTO_FAILED'
  | 'ERR_LOCK_CONTENTION'
  | 'ERR_AGENT_OFFLINE'
  | 'ERR_LARGE_FILE_BLOCKED'
  | 'ERR_TIMEOUT'
  | 'ERR_INTERNAL';

export interface RagyErrorDetails {
  code: RagyErrorCode;
  message: string;
  remediation: string;
  retryable?: boolean;
  cause?: unknown;
}

export class RagyError extends Error {
  public readonly code: RagyErrorCode;
  public readonly remediation: string;
  public readonly retryable: boolean;

  constructor(details: RagyErrorDetails) {
    super(details.message, { cause: details.cause });
    this.name = 'RagyError';
    this.code = details.code;
    this.remediation = details.remediation;
    this.retryable = details.retryable ?? false;
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      remediation: this.remediation,
      retryable: this.retryable,
    };
  }
}

export function formatErrorMessage(err: unknown): { message: string; remediation?: string; code?: string } {
  if (err instanceof RagyError) {
    return {
      code: err.code,
      message: err.message,
      remediation: err.remediation,
    };
  }
  if (err instanceof Error) {
    return { message: err.message };
  }
  return { message: String(err) };
}
