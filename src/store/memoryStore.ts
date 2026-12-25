import type {
  Coordinates,
  DispatchOffer,
  Order,
  PaymentEvent,
  Restaurant,
  Rider,
  User,
} from '../domain/types.js';
import type { DataStore, LocationStore, NearbyRiderResult } from './interfaces.js';
import { Errors } from '../utils/errors.js';
import { encodeGeohash, haversineKm, KeyedMutex, neighborGeohashes } from '../utils/geo.js';

function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * High-performance in-process atomic DataStore with keyed mutexes
 * ensuring zero double-assignment and zero over-capacity under concurrency.
 */
export class MemoryDataStore implements DataStore {
  public readonly mode = 'memory' as const;

  private readonly users = new Map<string, User>();
  private readonly usersByEmail = new Map<string, string>();
  private readonly restaurants = new Map<string, Restaurant>();
  private readonly restaurantsByOwner = new Map<string, string>();
  private readonly riders = new Map<string, Rider>();
  private readonly ridersByUser = new Map<string, string>();
  private readonly orders = new Map<string, Order>();
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly offers = new Map<string, DispatchOffer>();
  private readonly offersByOrder = new Map<string, Set<string>>();
  private readonly offersByRider = new Map<string, Set<string>>();
  private readonly paymentEvents = new Map<string, PaymentEvent>();
  private readonly mutex = new KeyedMutex();

  private readonly counters = {
    offers_expired: 0,
    offers_rejected: 0,
    dispatch_latency_samples_ms: [] as number[],
    double_assignment_violations: 0,
    capacity_violations: 0,
    payment_webhooks_processed: 0,
    payment_webhooks_rejected: 0,
    payment_webhooks_duplicate: 0,
    location_pings_total: 0,
  };

  async init(): Promise<void> {}
  async close(): Promise<void> {}

  // Users
  async createUser(user: User): Promise<User> {
    const emailLower = user.email.toLowerCase();
    if (this.usersByEmail.has(emailLower)) {
      throw Errors.conflict('EMAIL_ALREADY_EXISTS', `User with email '${user.email}' already exists`);
    }
    const stored = clone({ ...user, email: emailLower });
    this.users.set(stored.id, stored);
    this.usersByEmail.set(emailLower, stored.id);
    return clone(stored);
  }

  async getUserById(id: string): Promise<User | null> {
    const u = this.users.get(id);
    return u ? clone(u) : null;
  }

  async getUserByEmail(email: string): Promise<User | null> {
    const id = this.usersByEmail.get(email.toLowerCase());
    if (!id) return null;
    const u = this.users.get(id);
    return u ? clone(u) : null;
  }

  async listUsers(): Promise<User[]> {
    return [...this.users.values()].map(clone);
  }

  // Restaurants
  async createRestaurant(restaurant: Restaurant): Promise<Restaurant> {
    const stored = clone(restaurant);
    this.restaurants.set(stored.id, stored);
    this.restaurantsByOwner.set(stored.owner_user_id, stored.id);
    return clone(stored);
  }

  async getRestaurantById(id: string): Promise<Restaurant | null> {
    const r = this.restaurants.get(id);
    return r ? clone(r) : null;
  }

  async getRestaurantByOwnerId(ownerUserId: string): Promise<Restaurant | null> {
    const id = this.restaurantsByOwner.get(ownerUserId);
    if (!id) return null;
    const r = this.restaurants.get(id);
    return r ? clone(r) : null;
  }

  async listRestaurants(): Promise<Restaurant[]> {
    return [...this.restaurants.values()].map(clone);
  }

  // Riders
  async createRider(rider: Rider): Promise<Rider> {
    const stored = clone(rider);
    this.riders.set(stored.id, stored);
    this.ridersByUser.set(stored.user_id, stored.id);
    return clone(stored);
  }

  async getRiderById(id: string): Promise<Rider | null> {
    const r = this.riders.get(id);
    return r ? clone(r) : null;
  }

  async getRiderByUserId(userId: string): Promise<Rider | null> {
    const id = this.ridersByUser.get(userId);
    if (!id) return null;
    const r = this.riders.get(id);
    return r ? clone(r) : null;
  }

  async listRiders(): Promise<Rider[]> {
    return [...this.riders.values()].map(clone);
  }

  async updateRider(id: string, patch: Partial<Rider>): Promise<Rider | null> {
    return this.mutex.run(`rider:${id}`, () => {
      const existing = this.riders.get(id);
      if (!existing) return null;
      const updated = { ...existing, ...clone(patch), id: existing.id };
      this.riders.set(id, updated);
      return clone(updated);
    });
  }

  // Orders
  async createOrder(order: Order): Promise<Order> {
    const idemKey = `${order.customer_id}::${order.idempotency_key}`;
    return this.mutex.run(`idem:${idemKey}`, () => {
      if (this.idempotencyIndex.has(idemKey)) {
        const existingId = this.idempotencyIndex.get(idemKey)!;
        const existing = this.orders.get(existingId)!;
        throw Errors.conflict('IDEMPOTENCY_CONFLICT', 'Order with this idempotency key already exists', {
          order_id: existing.id,
        });
      }
      const stored = clone(order);
      this.orders.set(stored.id, stored);
      this.idempotencyIndex.set(idemKey, stored.id);
      return clone(stored);
    });
  }

  async getOrderById(id: string): Promise<Order | null> {
    const o = this.orders.get(id);
    return o ? clone(o) : null;
  }

  async getOrderByIdempotencyKey(customerId: string, key: string): Promise<Order | null> {
    const id = this.idempotencyIndex.get(`${customerId}::${key}`);
    if (!id) return null;
    const o = this.orders.get(id);
    return o ? clone(o) : null;
  }

  async listOrders(): Promise<Order[]> {
    return [...this.orders.values()].map(clone);
  }

  async listActiveOrdersForRider(riderId: string): Promise<Order[]> {
    const active: Order[] = [];
    for (const o of this.orders.values()) {
      if (o.rider_id === riderId && (o.status === 'READY' || o.status === 'PICKED_UP')) {
        active.push(clone(o));
      }
    }
    return active;
  }

  async listRecentOrdersSince(sinceIso: string): Promise<Order[]> {
    const sinceMs = Date.parse(sinceIso);
    const result: Order[] = [];
    for (const o of this.orders.values()) {
      if (Date.parse(o.created_at) >= sinceMs) {
        result.push(clone(o));
      }
    }
    return result;
  }

  async updateOrder(id: string, patch: Partial<Order>): Promise<Order | null> {
    return this.mutex.run(`order:${id}`, () => {
      const existing = this.orders.get(id);
      if (!existing) return null;
      const updated = {
        ...existing,
        ...clone(patch),
        id: existing.id,
        version: existing.version + 1,
      };
      this.orders.set(id, updated);
      return clone(updated);
    });
  }

  // Offers
  async createOffer(offer: DispatchOffer): Promise<DispatchOffer> {
    const stored = clone(offer);
    this.offers.set(stored.id, stored);
    if (!this.offersByOrder.has(stored.order_id)) this.offersByOrder.set(stored.order_id, new Set());
    this.offersByOrder.get(stored.order_id)!.add(stored.id);
    if (!this.offersByRider.has(stored.rider_id)) this.offersByRider.set(stored.rider_id, new Set());
    this.offersByRider.get(stored.rider_id)!.add(stored.id);
    return clone(stored);
  }

  async getOfferById(id: string): Promise<DispatchOffer | null> {
    const o = this.offers.get(id);
    return o ? clone(o) : null;
  }

  async listPendingOffersForRider(riderId: string, nowMs: number): Promise<DispatchOffer[]> {
    const ids = this.offersByRider.get(riderId);
    if (!ids) return [];
    const result: DispatchOffer[] = [];
    for (const id of ids) {
      const o = this.offers.get(id);
      if (!o || o.status !== 'PENDING') continue;
      if (Date.parse(o.expires_at) <= nowMs) continue;
      const order = this.orders.get(o.order_id);
      if (!order || order.status !== 'READY' || order.rider_id !== null) continue;
      result.push(clone(o));
    }
    return result.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  }

  async listOffersForOrder(orderId: string): Promise<DispatchOffer[]> {
    const ids = this.offersByOrder.get(orderId);
    if (!ids) return [];
    const result: DispatchOffer[] = [];
    for (const id of ids) {
      const o = this.offers.get(id);
      if (o) result.push(clone(o));
    }
    return result.sort((a, b) => a.attempt - b.attempt);
  }

  async listExpiredPendingOffers(nowMs: number): Promise<DispatchOffer[]> {
    const result: DispatchOffer[] = [];
    for (const o of this.offers.values()) {
      if (o.status === 'PENDING' && Date.parse(o.expires_at) <= nowMs) {
        result.push(clone(o));
      }
    }
    return result;
  }

  async updateOffer(id: string, patch: Partial<DispatchOffer>): Promise<DispatchOffer | null> {
    const existing = this.offers.get(id);
    if (!existing) return null;
    const updated = { ...existing, ...clone(patch), id: existing.id };
    this.offers.set(id, updated);
    return clone(updated);
  }

  async atomicAcceptOffer(params: {
    offerId: string;
    riderId: string;
    nowIso: string;
    nowMs: number;
    etaSeconds: number;
    batchGroupId: string | null;
  }) {
    const initialOffer = this.offers.get(params.offerId);
    if (!initialOffer) {
      return { ok: false as const, reason: 'OFFER_NOT_FOUND' as const };
    }
    if (initialOffer.rider_id !== params.riderId) {
      return { ok: false as const, reason: 'WRONG_RIDER' as const };
    }

    // Lock both order and rider in deterministic order (deadlock-free)
    return this.mutex.runMulti([`order:${initialOffer.order_id}`, `rider:${params.riderId}`], () => {
      const offer = this.offers.get(params.offerId);
      if (!offer) return { ok: false as const, reason: 'OFFER_NOT_FOUND' as const };
      if (offer.rider_id !== params.riderId) return { ok: false as const, reason: 'WRONG_RIDER' as const };

      const order = this.orders.get(offer.order_id);
      if (!order) return { ok: false as const, reason: 'ORDER_NOT_FOUND' as const };

      const rider = this.riders.get(params.riderId);
      if (!rider) return { ok: false as const, reason: 'RIDER_NOT_FOUND' as const };

      // Check offer status & expiry first
      if (offer.status === 'EXPIRED') {
        return { ok: false as const, reason: 'OFFER_EXPIRED' as const };
      }
      if (offer.status !== 'PENDING') {
        if (order.rider_id && order.rider_id !== params.riderId) {
          return { ok: false as const, reason: 'ORDER_ALREADY_ASSIGNED' as const };
        }
        return { ok: false as const, reason: 'OFFER_NOT_PENDING' as const };
      }
      if (Date.parse(offer.expires_at) <= params.nowMs) {
        offer.status = 'EXPIRED';
        offer.responded_at = params.nowIso;
        this.counters.offers_expired++;
        return { ok: false as const, reason: 'OFFER_EXPIRED' as const };
      }

      if (order.status !== 'READY') {
        return { ok: false as const, reason: 'ORDER_NOT_READY' as const };
      }
      if (order.rider_id !== null) {
        return { ok: false as const, reason: 'ORDER_ALREADY_ASSIGNED' as const };
      }

      if (rider.status !== 'ONLINE') {
        return { ok: false as const, reason: 'RIDER_OFFLINE' as const };
      }
      if (rider.active_orders_count >= rider.capacity) {
        return { ok: false as const, reason: 'RIDER_AT_CAPACITY' as const };
      }

      // Commit all three mutations atomically inside the lock
      offer.status = 'ACCEPTED';
      offer.responded_at = params.nowIso;

      order.rider_id = rider.id;
      order.assigned_at = params.nowIso;
      order.updated_at = params.nowIso;
      order.eta_seconds = params.etaSeconds;
      order.eta_minutes = Math.max(1, Math.ceil(params.etaSeconds / 60));
      if (params.batchGroupId) {
        order.batch_group_id = params.batchGroupId;
      }
      order.version += 1;

      rider.active_orders_count += 1;

      // Invalidate all other PENDING offers for this order
      const cancelledOfferIds: string[] = [];
      const siblingIds = this.offersByOrder.get(order.id);
      if (siblingIds) {
        for (const sid of siblingIds) {
          if (sid === offer.id) continue;
          const sibling = this.offers.get(sid);
          if (sibling && sibling.status === 'PENDING') {
            sibling.status = 'CANCELLED';
            sibling.responded_at = params.nowIso;
            cancelledOfferIds.push(sid);
          }
        }
      }

      return {
        ok: true as const,
        offer: clone(offer),
        order: clone(order),
        rider: clone(rider),
        cancelledOfferIds,
      };
    });
  }

  async atomicTransitionOrderStatus(params: {
    orderId: string;
    check: (order: Order, rider: Rider | null) => void;
    mutate: (order: Order, rider: Rider | null) => {
      orderPatch: Partial<Order>;
      releaseRider?: boolean;
      expirePendingOffers?: boolean;
    };
  }) {
    const pre = this.orders.get(params.orderId);
    if (!pre) throw Errors.notFound('Order', params.orderId);

    const keys = [`order:${params.orderId}`];
    if (pre.rider_id) keys.push(`rider:${pre.rider_id}`);

    return this.mutex.runMulti(keys, () => {
      const order = this.orders.get(params.orderId);
      if (!order) throw Errors.notFound('Order', params.orderId);
      const rider = order.rider_id ? (this.riders.get(order.rider_id) ?? null) : null;

      params.check(clone(order), rider ? clone(rider) : null);
      const { orderPatch, releaseRider, expirePendingOffers } = params.mutate(
        clone(order),
        rider ? clone(rider) : null,
      );

      Object.assign(order, clone(orderPatch));
      order.version += 1;

      if (releaseRider && rider) {
        rider.active_orders_count = Math.max(0, rider.active_orders_count - 1);
      }

      const cancelledOfferIds: string[] = [];
      if (expirePendingOffers) {
        const siblingIds = this.offersByOrder.get(order.id);
        const nowIso = new Date().toISOString();
        if (siblingIds) {
          for (const sid of siblingIds) {
            const offer = this.offers.get(sid);
            if (offer && offer.status === 'PENDING') {
              offer.status = 'CANCELLED';
              offer.responded_at = nowIso;
              cancelledOfferIds.push(sid);
            }
          }
        }
      }

      return {
        order: clone(order),
        rider: rider ? clone(rider) : null,
        cancelledOfferIds,
      };
    });
  }

  async getPaymentEventById(id: string): Promise<PaymentEvent | null> {
    const e = this.paymentEvents.get(id);
    return e ? clone(e) : null;
  }

  async savePaymentEvent(event: PaymentEvent): Promise<boolean> {
    if (this.paymentEvents.has(event.id)) {
      return false;
    }
    this.paymentEvents.set(event.id, clone(event));
    return true;
  }

  recordMetric(
    key:
      | 'offers_expired'
      | 'offers_rejected'
      | 'double_assignment_violations'
      | 'capacity_violations'
      | 'payment_webhooks_processed'
      | 'payment_webhooks_rejected'
      | 'payment_webhooks_duplicate'
      | 'location_pings_total',
  ): void {
    this.counters[key] += 1;
  }

  recordDispatchLatency(ms: number): void {
    this.counters.dispatch_latency_samples_ms.push(ms);
    if (this.counters.dispatch_latency_samples_ms.length > 2000) {
      this.counters.dispatch_latency_samples_ms.shift();
    }
  }

  getMetricsCounters() {
    return {
      ...this.counters,
      dispatch_latency_samples_ms: [...this.counters.dispatch_latency_samples_ms],
    };
  }
}

interface GeoEntry {
  coords: Coordinates;
  timestampMs: number;
  geohash: string;
}

/**
 * In-memory spatial index using Geohash precision-5 cells (~5km x 5km buckets).
 * Provides O(1) location writes and fast localized radius queries without full scans.
 */
export class GeohashMemoryLocationStore implements LocationStore {
  public readonly mode = 'geohash-memory' as const;

  private readonly entries = new Map<string, GeoEntry>();
  private readonly buckets = new Map<string, Set<string>>();

  constructor(private readonly dataStore: DataStore) {}

  async updateLocation(riderId: string, coords: Coordinates, timestampMs: number): Promise<void> {
    const newHash = encodeGeohash(coords.lat, coords.lng, 5);
    const prev = this.entries.get(riderId);
    if (prev && prev.geohash !== newHash) {
      const oldBucket = this.buckets.get(prev.geohash);
      if (oldBucket) {
        oldBucket.delete(riderId);
        if (oldBucket.size === 0) this.buckets.delete(prev.geohash);
      }
    }
    this.entries.set(riderId, { coords, timestampMs, geohash: newHash });
    if (!this.buckets.has(newHash)) this.buckets.set(newHash, new Set());
    this.buckets.get(newHash)!.add(riderId);
  }

  async removeRider(riderId: string): Promise<void> {
    const prev = this.entries.get(riderId);
    if (!prev) return;
    const oldBucket = this.buckets.get(prev.geohash);
    if (oldBucket) {
      oldBucket.delete(riderId);
      if (oldBucket.size === 0) this.buckets.delete(prev.geohash);
    }
    this.entries.delete(riderId);
  }

  async findNearby(
    center: Coordinates,
    radiusKm: number,
    offlineAfterSeconds: number,
    nowMs: number,
  ): Promise<NearbyRiderResult[]> {
    const hashes = neighborGeohashes(center.lat, center.lng, radiusKm, 5);
    const staleBefore = nowMs - offlineAfterSeconds * 1000;
    const candidates: Array<{ riderId: string; distance_km: number }> = [];

    for (const h of hashes) {
      const bucket = this.buckets.get(h);
      if (!bucket) continue;
      for (const riderId of bucket) {
        const entry = this.entries.get(riderId);
        if (!entry || entry.timestampMs < staleBefore) continue;
        const dist = haversineKm(center, entry.coords);
        if (dist <= radiusKm) {
          candidates.push({ riderId, distance_km: dist });
        }
      }
    }

    candidates.sort((a, b) => a.distance_km - b.distance_km);

    const results: NearbyRiderResult[] = [];
    for (const c of candidates) {
      const rider = await this.dataStore.getRiderById(c.riderId);
      if (!rider || rider.status !== 'ONLINE') continue;
      results.push({ rider, distance_km: c.distance_km });
    }
    return results;
  }

  async getStaleRiderIds(offlineAfterSeconds: number, nowMs: number): Promise<string[]> {
    const staleBefore = nowMs - offlineAfterSeconds * 1000;
    const stale: string[] = [];
    for (const [riderId, entry] of this.entries.entries()) {
      if (entry.timestampMs < staleBefore) {
        stale.push(riderId);
      }
    }
    return stale;
  }

  async close(): Promise<void> {
    this.entries.clear();
    this.buckets.clear();
  }
}
