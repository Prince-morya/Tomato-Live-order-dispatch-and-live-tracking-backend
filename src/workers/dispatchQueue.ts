import { Redis } from 'ioredis';
import type { DispatchJob } from '../domain/types.js';

export interface DispatchQueue {
  readonly mode: 'redis' | 'memory';
  enqueue(job: DispatchJob): Promise<void>;
  dequeueReady(nowMs: number, limit?: number): Promise<DispatchJob[]>;
  size(): Promise<number>;
  close(): Promise<void>;
}

/**
 * In-memory priority + delayed queue.
 * Jobs are ordered by run_at (ready time), then descending priority (surge orders first).
 */
export class MemoryDispatchQueue implements DispatchQueue {
  public readonly mode = 'memory' as const;
  private readonly jobs: DispatchJob[] = [];

  async enqueue(job: DispatchJob): Promise<void> {
    this.jobs.push(job);
    this.jobs.sort((a, b) => {
      if (a.run_at !== b.run_at) return a.run_at - b.run_at;
      return b.priority - a.priority;
    });
  }

  async dequeueReady(nowMs: number, limit = 25): Promise<DispatchJob[]> {
    const ready: DispatchJob[] = [];
    while (ready.length < limit && this.jobs.length > 0 && this.jobs[0].run_at <= nowMs) {
      ready.push(this.jobs.shift()!);
    }
    return ready;
  }

  async size(): Promise<number> {
    return this.jobs.length;
  }

  async close(): Promise<void> {
    this.jobs.length = 0;
  }
}

const REDIS_QUEUE_KEY = 'tomato:dispatch:queue';

/**
 * Redis Sorted Set delayed dispatch queue scored by run_at epoch ms.
 * Uses Lua script for atomic dequeue-by-score across multiple worker replicas.
 */
export class RedisDispatchQueue implements DispatchQueue {
  public readonly mode = 'redis' as const;
  private readonly redis: Redis;

  private static readonly DEQUEUE_LUA = `
    local key = KEYS[1]
    local maxScore = ARGV[1]
    local limit = tonumber(ARGV[2])
    local items = redis.call('ZRANGEBYSCORE', key, '-inf', maxScore, 'LIMIT', 0, limit)
    if #items > 0 then
      redis.call('ZREM', key, unpack(items))
    end
    return items
  `;

  constructor(redisUrl: string) {
    this.redis = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
  }

  async enqueue(job: DispatchJob): Promise<void> {
    // Score encodes run_at with tiny sub-ms priority bias so surge orders pop first
    const score = job.run_at - Math.min(0.99, Math.max(0, job.priority) * 0.05);
    await this.redis.zadd(REDIS_QUEUE_KEY, score, JSON.stringify(job));
  }

  async dequeueReady(nowMs: number, limit = 25): Promise<DispatchJob[]> {
    const raw = (await this.redis.eval(
      RedisDispatchQueue.DEQUEUE_LUA,
      1,
      REDIS_QUEUE_KEY,
      String(nowMs + 1),
      String(limit),
    )) as string[];
    return (raw ?? []).map((item) => JSON.parse(item) as DispatchJob);
  }

  async size(): Promise<number> {
    return this.redis.zcard(REDIS_QUEUE_KEY);
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}
