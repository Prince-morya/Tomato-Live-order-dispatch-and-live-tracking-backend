export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const Errors = {
  unauthorized: (message = 'Authentication required') =>
    new AppError(401, 'UNAUTHORIZED', message),
  forbidden: (message = 'You do not have permission to perform this action') =>
    new AppError(403, 'FORBIDDEN', message),
  notFound: (resource: string, id?: string) =>
    new AppError(404, 'NOT_FOUND', id ? `${resource} '${id}' not found` : `${resource} not found`),
  validation: (message: string, details?: Record<string, unknown>) =>
    new AppError(400, 'VALIDATION_ERROR', message, details),
  conflict: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(409, code, message, details),
  gone: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(410, code, message, details),
  rateLimited: (retryAfterSeconds: number) =>
    new AppError(429, 'RATE_LIMIT_EXCEEDED', 'Too many requests, please retry later', {
      retry_after_seconds: retryAfterSeconds,
    }),
  internal: (message = 'Internal server error') =>
    new AppError(500, 'INTERNAL_ERROR', message),
};
