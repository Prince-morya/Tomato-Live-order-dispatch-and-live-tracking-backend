import type { NextFunction, Request, Response } from 'express';
import { genId } from '../utils/geo.js';
import { AppError, Errors } from '../utils/errors.js';
import { verifyToken, type AuthTokenPayload } from '../utils/auth.js';
import type { UserRole } from '../domain/types.js';

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      rawBody?: Buffer;
      auth?: AuthTokenPayload;
    }
  }
}

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const headerId = req.header('x-request-id');
  const id = headerId && headerId.trim().length > 0 ? headerId.trim() : genId('req');
  req.requestId = id;
  res.setHeader('X-Request-Id', id);
  next();
}

export function requireAuth(jwtSecret: string) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const authHeader = req.header('authorization');
    const queryToken = typeof req.query.token === 'string' ? req.query.token : undefined;
    const token =
      (authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null) ??
      (req.path.endsWith('/track') ? queryToken : null);

    if (!token) {
      next(Errors.unauthorized('Missing Bearer token'));
      return;
    }

    try {
      req.auth = verifyToken(token, jwtSecret);
      next();
    } catch {
      next(Errors.unauthorized('Invalid or expired JWT token'));
    }
  };
}

export function requireRoles(...roles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.auth) {
      next(Errors.unauthorized());
      return;
    }
    if (!roles.includes(req.auth.role)) {
      next(
        Errors.forbidden(
          `Role '${req.auth.role}' is not allowed. Required: ${roles.join(', ')}`,
        ),
      );
      return;
    }
    next();
  };
}

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        request_id: req.requestId,
        ...(err.details ? { details: err.details } : {}),
      },
    });
    return;
  }

  // Handle malformed JSON from express.json()
  if (
    err &&
    typeof err === 'object' &&
    'type' in err &&
    (err as { type?: string }).type === 'entity.parse.failed'
  ) {
    res.status(400).json({
      error: {
        code: 'INVALID_JSON',
        message: 'Request body contains invalid JSON',
        request_id: req.requestId,
      },
    });
    return;
  }

  console.error(`[${req.requestId}] Unhandled error:`, err);
  res.status(500).json({
    error: {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred',
      request_id: req.requestId,
    },
  });
}

export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void> | void,
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
