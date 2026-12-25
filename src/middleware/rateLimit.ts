import type { NextFunction, Request, Response } from 'express';
import { Redis } from 'ioredis';
import { Errors } from '../utils/errors.js';

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetUnixSec: number;
  retryAfterSec: number;
}

/**
 * Sliding-window Rate Limiter (Bonus feature).
 * Uses Redis Sorted Sets when REDIS_URL is configured, with an in-memory fallback
 * for single-process deployments.
 */
export class RateLimiter {
  private readonly redis: Redis | null;
  private readonly memoryBuckets = new Map<string, number[]>();

  constructor(redisUrl?: string) {
    this.redis = redisUrl ? new Redis(redisUrl, { maxRetriesPerRequest: 2 }) : null;
  }

  async check(key: string, maxRequests: number, windowSeconds: number): Promise<RateLimitResult> {
    const nowMs = Date.now();
    const windowMs = windowSeconds * 1000;
    const resetUnixSec = Math.ceil((nowMs + windowMs) / 1000);

    if (this.redis) {
      try {
        const redisKey = `rl:${key}`;
        const member = `${nowMs}:${Math.random().toString(36).slice(2, 8)}`;
        const pipeline = this.redis.pipeline();
        pipeline.zremrangebyscore(redisKey, '-inf', nowMs - windowMs);
        pipeline.zadd(redisKey, nowMs, member);
        pipeline.zcard(redisKey);
        pipeline.pexpire(redisKey, windowMs);
        const results = await pipeline.exec();
        const count = Number(results?.[2]?.[1] ?? 1);
        const allowed = count <= maxRequests;
        return {
          allowed,
          remaining: Math.max(0, maxRequests - count),
          resetUnixSec,
          retryAfterSec: allowed ? 0 : Math.max(1, windowSeconds),
        };
      } catch {
        // Fallback to memory window if Redis temporarily errors
      }
    }

    const cutoff = nowMs - windowMs;
    const existing = (this.memoryBuckets.get(key) ?? []).filter((ts) => ts > cutoff);
    if (existing.length >= maxRequests) {
      const oldest = existing[0] ?? nowMs;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
      this.memoryBuckets.set(key, existing);
      return {
        allowed: false,
        remaining: 0,
        resetUnixSec: Math.ceil((oldest + windowMs) / 1000),
        retryAfterSec,
      };
    }

    existing.push(nowMs);
    this.memoryBuckets.set(key, existing);
    return {
      allowed: true,
      remaining: Math.max(0, maxRequests - existing.length),
      resetUnixSec,
      retryAfterSec: 0,
    };
  }

  middleware(options: {
    enabled: boolean;
    bucket: string;
    maxRequests: number;
    windowSeconds: number;
    keyFn?: (req: Request) => string;
  }) {
    return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      if (!options.enabled) {
        next();
        return;
      }
      const identity = options.keyFn
        ? options.keyFn(req)
        : (req.auth?.sub ?? req.ip ?? 'anonymous');
      const key = `${options.bucket}:${identity}`;
      const result = await this.check(key, options.maxRequests, options.windowSeconds);

      res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
      res.setHeader('X-RateLimit-Remaining', String(result.remaining));
      res.setHeader('X-RateLimit-Reset', String(result.resetUnixSec));

      if (!result.allowed) {
        res.setHeader('Retry-After', String(result.retryAfterSec));
        next(Errors.rateLimited(result.retryAfterSec));
        return;
      }
      next();
    };
  }

  async close(): Promise<void> {
    if (this.redis) await this.redis.quit();
  }
}
