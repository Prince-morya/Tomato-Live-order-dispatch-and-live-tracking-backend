import { Redis } from 'ioredis';
import type { Coordinates } from '../domain/types.js';
import type { DataStore, LocationStore, NearbyRiderResult } from './interfaces.js';

const GEO_KEY = 'riders:geo';
const HEARTBEAT_KEY = 'riders:heartbeat';

/**
 * Redis-backed location store using:
 * - Redis GEO (GEOADD / GEOSEARCH) for O(log N) geospatial radius queries
 * - Redis Sorted Set (riders:heartbeat) scored by epoch ms for O(log N + M) 60s offline sweeps
 */
export class RedisLocationStore implements LocationStore {
  public readonly mode = 'redis' as const;
  private readonly redis: Redis;
  private readonly ownsClient: boolean;

  constructor(
    redisOrUrl: Redis | string,
    private readonly dataStore: DataStore,
  ) {
    if (typeof redisOrUrl === 'string') {
      this.redis = new Redis(redisOrUrl, { maxRetriesPerRequest: 3 });
      this.ownsClient = true;
    } else {
      this.redis = redisOrUrl;
      this.ownsClient = false;
    }
  }

  async updateLocation(riderId: string, coords: Coordinates, timestampMs: number): Promise<void> {
    const pipeline = this.redis.pipeline();
    pipeline.geoadd(GEO_KEY, coords.lng, coords.lat, riderId);
    pipeline.zadd(HEARTBEAT_KEY, timestampMs, riderId);
    await pipeline.exec();
  }

  async removeRider(riderId: string): Promise<void> {
    const pipeline = this.redis.pipeline();
    pipeline.zrem(GEO_KEY, riderId);
    pipeline.zrem(HEARTBEAT_KEY, riderId);
    await pipeline.exec();
  }

  async findNearby(
    center: Coordinates,
    radiusKm: number,
    offlineAfterSeconds: number,
    nowMs: number,
  ): Promise<NearbyRiderResult[]> {
    // GEOSEARCH riders:geo FROMLONLAT lng lat BYRADIUS radius km ASC WITHDIST
    const raw = (await this.redis.call(
      'GEOSEARCH',
      GEO_KEY,
      'FROMLONLAT',
      String(center.lng),
      String(center.lat),
      'BYRADIUS',
      String(radiusKm),
      'km',
      'ASC',
      'WITHDIST',
    )) as Array<[string, string]>;

    if (!raw || raw.length === 0) return [];

    const staleBefore = nowMs - offlineAfterSeconds * 1000;
    const riderIds = raw.map((item) => item[0]);

    // Check heartbeats in a single pipeline
    const hbPipeline = this.redis.pipeline();
    for (const id of riderIds) {
      hbPipeline.zscore(HEARTBEAT_KEY, id);
    }
    const hbResults = (await hbPipeline.exec()) ?? [];

    const results: NearbyRiderResult[] = [];
    for (let i = 0; i < raw.length; i++) {
      const [riderId, distStr] = raw[i];
      const hbScore = hbResults[i]?.[1];
      const lastPingMs = hbScore ? Number(hbScore) : 0;
      if (lastPingMs < staleBefore) continue;

      const rider = await this.dataStore.getRiderById(riderId);
      if (!rider || rider.status !== 'ONLINE') continue;
      results.push({ rider, distance_km: Number.parseFloat(distStr) });
    }
    return results;
  }

  async getStaleRiderIds(offlineAfterSeconds: number, nowMs: number): Promise<string[]> {
    const staleBefore = nowMs - offlineAfterSeconds * 1000;
    return this.redis.zrangebyscore(HEARTBEAT_KEY, '-inf', staleBefore);
  }

  async close(): Promise<void> {
    if (this.ownsClient) {
      await this.redis.quit();
    }
  }
}
