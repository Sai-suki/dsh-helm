import type { ApiError, ErrorResponse } from '@helm/shared';

/** Stable business error codes used by identity and persistence routes. */
export type RelayErrorCode =
  | 'INVALID_REQUEST'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN_ORIGIN'
  | 'CSRF_INVALID'
  | 'ENROLL_DISABLED'
  | 'INVALID_ENROLL_TOKEN'
  | 'PAIRING_UNAVAILABLE'
  | 'NOT_FOUND'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR';

export class RelayError extends Error {
  readonly statusCode: number;
  readonly code: RelayErrorCode | string;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: RelayErrorCode | string,
    message: string,
    retryable = false,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'RelayError';
    this.statusCode = statusCode;
    this.code = code;
    this.retryable = retryable;
    if (details !== undefined) this.details = details;
  }

  toApiError(): ApiError {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

export function errorEnvelope(error: ApiError): ErrorResponse {
  return { error };
}

export function sendErrorBody(statusCode: number, error: ApiError): { statusCode: number; body: ErrorResponse } {
  return { statusCode, body: errorEnvelope(error) };
}

export function invalidRequest(message = '请求参数无效'): RelayError {
  return new RelayError(400, 'INVALID_REQUEST', message);
}

export function unauthenticated(message = '登录状态已失效，请重新配对'): RelayError {
  return new RelayError(401, 'UNAUTHENTICATED', message);
}

export function forbiddenOrigin(): RelayError {
  return new RelayError(403, 'FORBIDDEN_ORIGIN', '请求来源不被允许');
}

export function invalidCsrf(): RelayError {
  return new RelayError(403, 'CSRF_INVALID', '请求校验失败，请刷新后重试');
}

export function pairingUnavailable(): RelayError {
  return new RelayError(400, 'PAIRING_UNAVAILABLE', '配对码不可用，请重新生成配对码');
}

export function rateLimited(retryAfterSeconds: number): RelayError {
  return new RelayError(
    429,
    'RATE_LIMITED',
    '请求过于频繁，请稍后再试',
    true,
    { retryAfterSeconds: Math.max(1, Math.ceil(retryAfterSeconds)) },
  );
}
