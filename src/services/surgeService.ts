import type { Coordinates } from '../domain/types.js';
import type { DataStore, LocationStore } from '../store/interfaces.js';
import { encodeGeohash, roundMoney } from '../utils/geo.js';

export interface SurgeZoneInfo {
  zone: string;
  demand_orders_10m: number;
  online_free_riders: number;
  demand_supply_ratio: number;
  surge_multiplier: number;
}

/**
 * Computes real-time surge pricing and dispatch priority per geohash-5 zone (~5km x 5km).
 * Smoothly scales multiplier from 1.0x up to 2.5x when demand/supply exceeds 1.5.
 */
export class SurgeService {
  constructor(
    private readonly dataStore: DataStore,
    private readonly locationStore: LocationStore,
    private readonly offlineAfterSeconds: number,
  ) {}

  async computeZoneSurge(coords: Coordinates, nowMs = Date.now()): Promise<SurgeZoneInfo> {
    const zone = encodeGeohash(coords.lat, coords.lng, 5);
    const tenMinAgoIso = new Date(nowMs - 10 * 60 * 1000).toISOString();
    const recentOrders = await this.dataStore.listRecentOrdersSince(tenMinAgoIso);

    let demand = 0;
    for (const order of recentOrders) {
      if (order.status === 'DELIVERED' || order.status === 'CANCELLED') continue;
      if (encodeGeohash(order.pickup.lat, order.pickup.lng, 5) === zone) {
        demand += 1;
      }
    }

    const nearby = await this.locationStore.findNearby(
      coords,
      5.0,
      this.offlineAfterSeconds,
      nowMs,
    );
    const supply = nearby.filter((r) => r.rider.active_orders_count < r.rider.capacity).length;

    const ratio = supply === 0 ? (demand > 0 ? demand + 1 : 0) : demand / supply;
    let multiplier = 1.0;
    if (ratio > 1.5) {
      multiplier = Math.min(2.5, 1.0 + (ratio - 1.5) * 0.35);
    }

    return {
      zone,
      demand_orders_10m: demand,
      online_free_riders: supply,
      demand_supply_ratio: roundMoney(ratio),
      surge_multiplier: roundMoney(multiplier),
    };
  }

  async listActiveZones(nowMs = Date.now()): Promise<SurgeZoneInfo[]> {
    const restaurants = await this.dataStore.listRestaurants();
    const seen = new Set<string>();
    const zones: SurgeZoneInfo[] = [];

    for (const rest of restaurants) {
      const zone = encodeGeohash(rest.location.lat, rest.location.lng, 5);
      if (seen.has(zone)) continue;
      seen.add(zone);
      zones.push(await this.computeZoneSurge(rest.location, nowMs));
    }

    return zones.sort((a, b) => b.surge_multiplier - a.surge_multiplier);
  }
}
