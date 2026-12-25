import crypto from 'node:crypto';
import type { Coordinates, Order } from '../domain/types.js';

export const EARTH_RADIUS_KM = 6371;
const ROAD_TORTUOSITY_FACTOR = 1.35;
const DEFAULT_CITY_SPEED_KMH = 22;
const PICKUP_HANDOVER_SECONDS = 120;
const DROPOFF_HANDOVER_SECONDS = 90;

export function haversineKm(a: Coordinates, b: Coordinates): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function estimateEtaSeconds(params: {
  orderStatus: Order['status'];
  pickup: Coordinates;
  dropoff: Coordinates;
  riderLocation: Coordinates | null;
  riderSpeedKmh?: number | null;
  prepTimeMinutes?: number;
}): number {
  const { orderStatus, pickup, dropoff, riderLocation, riderSpeedKmh, prepTimeMinutes = 12 } =
    params;

  if (orderStatus === 'DELIVERED' || orderStatus === 'CANCELLED') {
    return 0;
  }

  const speedKmh =
    riderSpeedKmh && riderSpeedKmh >= 5 && riderSpeedKmh <= 70
      ? 0.6 * riderSpeedKmh + 0.4 * DEFAULT_CITY_SPEED_KMH
      : DEFAULT_CITY_SPEED_KMH;

  const travelSeconds = (from: Coordinates, to: Coordinates) => {
    const roadKm = haversineKm(from, to) * ROAD_TORTUOSITY_FACTOR;
    return Math.round((roadKm / speedKmh) * 3600);
  };

  if (orderStatus === 'PICKED_UP') {
    const origin = riderLocation ?? pickup;
    return Math.max(60, travelSeconds(origin, dropoff) + DROPOFF_HANDOVER_SECONDS);
  }

  if (orderStatus === 'READY') {
    if (riderLocation) {
      return Math.max(
        120,
        travelSeconds(riderLocation, pickup) +
          PICKUP_HANDOVER_SECONDS +
          travelSeconds(pickup, dropoff) +
          DROPOFF_HANDOVER_SECONDS,
      );
    }
    // No rider assigned yet — add expected dispatch wait
    return Math.max(
      240,
      240 + PICKUP_HANDOVER_SECONDS + travelSeconds(pickup, dropoff) + DROPOFF_HANDOVER_SECONDS,
    );
  }

  // PLACED or ACCEPTED: remaining prep time + dispatch + transit
  const prepFactor = orderStatus === 'PLACED' ? 1.0 : 0.7;
  const prepSeconds = Math.round(prepTimeMinutes * 60 * prepFactor);
  return Math.max(
    300,
    prepSeconds +
      120 +
      PICKUP_HANDOVER_SECONDS +
      travelSeconds(pickup, dropoff) +
      DROPOFF_HANDOVER_SECONDS,
  );
}

const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

export function encodeGeohash(lat: number, lng: number, precision = 5): string {
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;
  let even = true;
  let bit = 0;
  let ch = 0;
  let hash = '';

  while (hash.length < precision) {
    if (even) {
      const mid = (lngMin + lngMax) / 2;
      if (lng >= mid) {
        ch |= 1 << (4 - bit);
        lngMin = mid;
      } else {
        lngMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) {
        ch |= 1 << (4 - bit);
        latMin = mid;
      } else {
        latMax = mid;
      }
    }
    even = !even;
    if (bit < 4) {
      bit++;
    } else {
      hash += BASE32[ch];
      bit = 0;
      ch = 0;
    }
  }
  return hash;
}

export function neighborGeohashes(lat: number, lng: number, radiusKm: number, precision = 5): string[] {
  // Exact geohash cell widths in degrees:
  // precision 5: 12 lat bits (180/4096 = 0.043945°), 13 lng bits (360/8192 = 0.043945°)
  // precision 6: 15 lat bits (0.005493°), 15 lng bits (0.010986°)
  const latBits = Math.floor((precision * 5) / 2);
  const lngBits = Math.ceil((precision * 5) / 2);
  const cellLatDeg = 180 / 2 ** latBits;
  const cellLngDeg = 360 / 2 ** lngBits;

  const dLat = radiusKm / 111.0;
  const cosLat = Math.max(0.1, Math.cos((lat * Math.PI) / 180));
  const dLng = radiusKm / (111.0 * cosLat);

  // Sample every half-cell so we never skip a cell boundary at any latitude
  const stepLat = cellLatDeg * 0.5;
  const stepLng = cellLngDeg * 0.5;
  const latSteps = Math.ceil(dLat / stepLat) + 1;
  const lngSteps = Math.ceil(dLng / stepLng) + 1;

  const set = new Set<string>();
  for (let i = -latSteps; i <= latSteps; i++) {
    for (let j = -lngSteps; j <= lngSteps; j++) {
      const nLat = Math.max(-89.999, Math.min(89.999, lat + i * stepLat));
      let nLng = lng + j * stepLng;
      if (nLng > 180) nLng -= 360;
      if (nLng < -180) nLng += 360;
      set.add(encodeGeohash(nLat, nLng, precision));
    }
  }
  return [...set];
}

export function genId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function roundMoney(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function computePayloadFingerprint(payload: unknown): string {
  const canonical = JSON.stringify(canonicalize(payload));
  return sha256Hex(canonical);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Simple in-process async mutex keyed by string for atomic critical sections
 * (e.g., offer accept, order claim, rider load increment).
 */
export class KeyedMutex {
  private readonly queues = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.queues.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.queues.get(key) === chained) {
        this.queues.delete(key);
      }
    }
  }

  async runMulti<T>(keys: string[], fn: () => Promise<T> | T): Promise<T> {
    // Always acquire in deterministic sorted order to prevent deadlocks
    const uniqueSorted = [...new Set(keys)].sort();
    const acquire = async (idx: number): Promise<T> => {
      if (idx >= uniqueSorted.length) return fn();
      return this.run(uniqueSorted[idx], () => acquire(idx + 1));
    };
    return acquire(0);
  }
}
