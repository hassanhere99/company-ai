import { ApiErrorSchema, type ApiError } from '@company-ai/contracts';

export class AppError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details?: unknown,
    /** Extra response headers, e.g. `Retry-After` on a 429. */
    readonly headers?: Record<string, string>,
  ) {
    super(message);
    this.name = 'AppError';
  }

  static badRequest(message: string, details?: unknown): AppError {
    return new AppError('bad_request', 400, message, details);
  }
  static unauthorized(message = 'Authentication required'): AppError {
    return new AppError('unauthorized', 401, message);
  }
  static forbidden(message = 'Not allowed'): AppError {
    return new AppError('forbidden', 403, message);
  }
  static notFound(message = 'Not found'): AppError {
    return new AppError('not_found', 404, message);
  }
  /** 429 with a `Retry-After` (whole seconds, at least 1). `code` says which limit was hit. */
  static tooManyRequests(code: string, message: string, retryAfterSeconds: number): AppError {
    const seconds = Math.max(1, Math.ceil(retryAfterSeconds));
    return new AppError(
      code,
      429,
      message,
      { retryAfterSeconds: seconds },
      {
        'Retry-After': String(seconds),
      },
    );
  }
  static unavailable(message: string, details?: unknown): AppError {
    return new AppError('service_unavailable', 503, message, details);
  }
}

/** Turn any thrown value into the JSON error contract. Unknown errors never leak their message. */
export function toErrorResponse(
  err: unknown,
  requestId?: string,
): { status: number; body: ApiError } {
  const known = err instanceof AppError;
  const body: ApiError = ApiErrorSchema.parse({
    error: {
      code: known ? err.code : 'internal_error',
      message: known ? err.message : 'Internal server error',
      requestId,
      details: known ? err.details : undefined,
    },
  });
  return { status: known ? err.status : 500, body };
}
