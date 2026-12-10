import { ApiErrorSchema, type ApiError } from '@company-ai/contracts';

export class AppError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details?: unknown,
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
