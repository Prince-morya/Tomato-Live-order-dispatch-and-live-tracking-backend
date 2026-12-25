import type {
  Coordinates,
  DispatchOffer,
  Order,
  PaymentEvent,
  Restaurant,
  Rider,
  User,
} from '../domain/types.js';

export interface NearbyRiderResult {
  rider: Rider;
  distance_km: number;
}

export interface LocationStore {
  readonly mode: 'redis' | 'geohash-memory';
  updateLocation(
    riderId: string,
    coords: Coordinates,
    timestampMs: number,
  ): Promise<void>;
  removeRider(riderId: string): Promise<void>;
  findNearby(
    center: Coordinates,
    radiusKm: number,
    offlineAfterSeconds: number,
    nowMs: number,
  ): Promise<NearbyRiderResult[]>;
  getStaleRiderIds(offlineAfterSeconds: number, nowMs: number): Promise<string[]>;
  close(): Promise<void>;
}

export interface AppMetricsSnapshot {
  orders_total: number;
  orders_by_status: Record<string, number>;
  riders_online: number;
  riders_offline: number;
  offers_pending: number;
  offers_accepted: number;
  offers_expired: number;
  offers_rejected: number;
  dispatch_latency_samples_ms: number[];
  double_assignment_violations: number;
  capacity_violations: number;
  payment_webhooks_processed: number;
  payment_webhooks_rejected: number;
  payment_webhooks_duplicate: number;
  location_pings_total: number;
}

export interface DataStore {
  readonly mode: 'postgres' | 'memory';
  init(): Promise<void>;
  close(): Promise<void>;

  // Users
  createUser(user: User): Promise<User>;
  getUserById(id: string): Promise<User | null>;
  getUserByEmail(email: string): Promise<User | null>;
  listUsers(): Promise<User[]>;

  // Restaurants
  createRestaurant(restaurant: Restaurant): Promise<Restaurant>;
  getRestaurantById(id: string): Promise<Restaurant | null>;
  getRestaurantByOwnerId(ownerUserId: string): Promise<Restaurant | null>;
  listRestaurants(): Promise<Restaurant[]>;

  // Riders
  createRider(rider: Rider): Promise<Rider>;
  getRiderById(id: string): Promise<Rider | null>;
  getRiderByUserId(userId: string): Promise<Rider | null>;
  listRiders(): Promise<Rider[]>;
  updateRider(id: string, patch: Partial<Rider>): Promise<Rider | null>;

  // Orders
  createOrder(order: Order): Promise<Order>;
  getOrderById(id: string): Promise<Order | null>;
  getOrderByIdempotencyKey(customerId: string, key: string): Promise<Order | null>;
  listOrders(): Promise<Order[]>;
  listActiveOrdersForRider(riderId: string): Promise<Order[]>;
  listRecentOrdersSince(sinceIso: string): Promise<Order[]>;
  updateOrder(id: string, patch: Partial<Order>): Promise<Order | null>;

  // Dispatch Offers
  createOffer(offer: DispatchOffer): Promise<DispatchOffer>;
  getOfferById(id: string): Promise<DispatchOffer | null>;
  listPendingOffersForRider(riderId: string, nowMs: number): Promise<DispatchOffer[]>;
  listOffersForOrder(orderId: string): Promise<DispatchOffer[]>;
  listExpiredPendingOffers(nowMs: number): Promise<DispatchOffer[]>;
  updateOffer(id: string, patch: Partial<DispatchOffer>): Promise<DispatchOffer | null>;

  // Atomic multi-entity critical sections
  atomicAcceptOffer(params: {
    offerId: string;
    riderId: string;
    nowIso: string;
    nowMs: number;
    etaSeconds: number;
    batchGroupId: string | null;
  }): Promise<
    | { ok: true; offer: DispatchOffer; order: Order; rider: Rider; cancelledOfferIds: string[] }
    | {
        ok: false;
        reason:
          | 'OFFER_NOT_FOUND'
          | 'WRONG_RIDER'
          | 'OFFER_EXPIRED'
          | 'OFFER_NOT_PENDING'
          | 'ORDER_NOT_FOUND'
          | 'ORDER_NOT_READY'
          | 'ORDER_ALREADY_ASSIGNED'
          | 'RIDER_NOT_FOUND'
          | 'RIDER_OFFLINE'
          | 'RIDER_AT_CAPACITY';
      }
  >;

  atomicTransitionOrderStatus(params: {
    orderId: string;
    check: (order: Order, rider: Rider | null) => void;
    mutate: (order: Order, rider: Rider | null) => {
      orderPatch: Partial<Order>;
      releaseRider?: boolean;
      expirePendingOffers?: boolean;
    };
  }): Promise<{ order: Order; rider: Rider | null; cancelledOfferIds: string[] }>;

  // Payment events (idempotency store)
  getPaymentEventById(id: string): Promise<PaymentEvent | null>;
  savePaymentEvent(event: PaymentEvent): Promise<boolean>; // false if duplicate

  // Telemetry counters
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
  ): void;
  recordDispatchLatency(ms: number): void;
  getMetricsCounters(): {
    offers_expired: number;
    offers_rejected: number;
    dispatch_latency_samples_ms: number[];
    double_assignment_violations: number;
    capacity_violations: number;
    payment_webhooks_processed: number;
    payment_webhooks_rejected: number;
    payment_webhooks_duplicate: number;
    location_pings_total: number;
  };
}
