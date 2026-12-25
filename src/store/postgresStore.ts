import { Pool, type PoolClient } from 'pg';
import type {
  DispatchOffer,
  Order,
  PaymentEvent,
  Restaurant,
  Rider,
  User,
} from '../domain/types.js';
import type { DataStore } from './interfaces.js';
import { Errors } from '../utils/errors.js';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  location_lat DOUBLE PRECISION NOT NULL,
  location_lng DOUBLE PRECISION NOT NULL,
  prep_time_minutes INTEGER NOT NULL DEFAULT 15,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_restaurants_owner ON restaurants(owner_user_id);

CREATE TABLE IF NOT EXISTS riders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  capacity INTEGER NOT NULL CHECK (capacity >= 1),
  active_orders_count INTEGER NOT NULL DEFAULT 0 CHECK (active_orders_count >= 0 AND active_orders_count <= capacity),
  location_lat DOUBLE PRECISION,
  location_lng DOUBLE PRECISION,
  heading DOUBLE PRECISION,
  speed_kmh DOUBLE PRECISION,
  last_ping_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_riders_user ON riders(user_id);
CREATE INDEX IF NOT EXISTS idx_riders_status ON riders(status);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES users(id),
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  rider_id TEXT REFERENCES riders(id),
  status TEXT NOT NULL,
  payment_status TEXT NOT NULL,
  items JSONB NOT NULL,
  subtotal DOUBLE PRECISION NOT NULL,
  surge_multiplier DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  delivery_fee DOUBLE PRECISION NOT NULL DEFAULT 0,
  total DOUBLE PRECISION NOT NULL,
  pickup_lat DOUBLE PRECISION NOT NULL,
  pickup_lng DOUBLE PRECISION NOT NULL,
  dropoff_lat DOUBLE PRECISION NOT NULL,
  dropoff_lng DOUBLE PRECISION NOT NULL,
  idempotency_key TEXT NOT NULL,
  idempotency_fingerprint TEXT NOT NULL,
  payment_event_id TEXT,
  paid_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ,
  ready_at TIMESTAMPTZ,
  assigned_at TIMESTAMPTZ,
  picked_up_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  cancellation_reason TEXT,
  batch_group_id TEXT,
  eta_seconds INTEGER,
  eta_minutes INTEGER,
  delay_reason TEXT NOT NULL DEFAULT 'NONE',
  status_history JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE(customer_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_rider_active ON orders(rider_id) WHERE status IN ('READY', 'PICKED_UP');
CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at);

CREATE TABLE IF NOT EXISTS dispatch_offers (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  rider_id TEXT NOT NULL REFERENCES riders(id),
  status TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  distance_km DOUBLE PRECISION NOT NULL,
  score DOUBLE PRECISION NOT NULL,
  batch_with_order_id TEXT,
  surge_multiplier DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  responded_at TIMESTAMPTZ
);
-- Database-level safety net: at most ONE accepted offer per order ever!
CREATE UNIQUE INDEX IF NOT EXISTS ux_offers_one_accepted_per_order
  ON dispatch_offers(order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS idx_offers_rider_pending
  ON dispatch_offers(rider_id, expires_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_offers_order ON dispatch_offers(order_id);

CREATE TABLE IF NOT EXISTS payment_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  order_id TEXT NOT NULL,
  amount DOUBLE PRECISION NOT NULL,
  raw_body_hash TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL
);
`;

function iso(v: unknown): string {
  if (!v) return new Date().toISOString();
  return v instanceof Date ? v.toISOString() : String(v);
}

function optIso(v: unknown): string | null {
  if (!v) return null;
  return v instanceof Date ? v.toISOString() : String(v);
}

function mapUser(r: Record<string, unknown>): User {
  return {
    id: String(r.id),
    email: String(r.email),
    password_hash: String(r.password_hash),
    name: String(r.name),
    role: r.role as User['role'],
    created_at: iso(r.created_at),
  };
}

function mapRestaurant(r: Record<string, unknown>): Restaurant {
  return {
    id: String(r.id),
    owner_user_id: String(r.owner_user_id),
    name: String(r.name),
    location: { lat: Number(r.location_lat), lng: Number(r.location_lng) },
    prep_time_minutes: Number(r.prep_time_minutes),
    created_at: iso(r.created_at),
  };
}

function mapRider(r: Record<string, unknown>): Rider {
  return {
    id: String(r.id),
    user_id: String(r.user_id),
    name: String(r.name),
    status: r.status as Rider['status'],
    capacity: Number(r.capacity),
    active_orders_count: Number(r.active_orders_count),
    location:
      r.location_lat !== null && r.location_lat !== undefined
        ? { lat: Number(r.location_lat), lng: Number(r.location_lng) }
        : null,
    heading: r.heading !== null && r.heading !== undefined ? Number(r.heading) : null,
    speed_kmh: r.speed_kmh !== null && r.speed_kmh !== undefined ? Number(r.speed_kmh) : null,
    last_ping_at: optIso(r.last_ping_at),
    created_at: iso(r.created_at),
  };
}

function mapOrder(r: Record<string, unknown>): Order {
  return {
    id: String(r.id),
    customer_id: String(r.customer_id),
    restaurant_id: String(r.restaurant_id),
    rider_id: r.rider_id ? String(r.rider_id) : null,
    status: r.status as Order['status'],
    payment_status: r.payment_status as Order['payment_status'],
    items: (r.items ?? []) as Order['items'],
    subtotal: Number(r.subtotal),
    surge_multiplier: Number(r.surge_multiplier),
    delivery_fee: Number(r.delivery_fee),
    total: Number(r.total),
    pickup: { lat: Number(r.pickup_lat), lng: Number(r.pickup_lng) },
    dropoff: { lat: Number(r.dropoff_lat), lng: Number(r.dropoff_lng) },
    idempotency_key: String(r.idempotency_key),
    idempotency_fingerprint: String(r.idempotency_fingerprint),
    payment_event_id: r.payment_event_id ? String(r.payment_event_id) : null,
    paid_at: optIso(r.paid_at),
    accepted_at: optIso(r.accepted_at),
    ready_at: optIso(r.ready_at),
    assigned_at: optIso(r.assigned_at),
    picked_up_at: optIso(r.picked_up_at),
    delivered_at: optIso(r.delivered_at),
    cancelled_at: optIso(r.cancelled_at),
    cancellation_reason: r.cancellation_reason ? String(r.cancellation_reason) : null,
    batch_group_id: r.batch_group_id ? String(r.batch_group_id) : null,
    eta_seconds: r.eta_seconds !== null && r.eta_seconds !== undefined ? Number(r.eta_seconds) : null,
    eta_minutes: r.eta_minutes !== null && r.eta_minutes !== undefined ? Number(r.eta_minutes) : null,
    delay_reason: (r.delay_reason ?? 'NONE') as Order['delay_reason'],
    status_history: (r.status_history ?? []) as Order['status_history'],
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
    version: Number(r.version),
  };
}

function mapOffer(r: Record<string, unknown>): DispatchOffer {
  return {
    id: String(r.id),
    order_id: String(r.order_id),
    rider_id: String(r.rider_id),
    status: r.status as DispatchOffer['status'],
    attempt: Number(r.attempt),
    distance_km: Number(r.distance_km),
    score: Number(r.score),
    batch_with_order_id: r.batch_with_order_id ? String(r.batch_with_order_id) : null,
    surge_multiplier: Number(r.surge_multiplier),
    created_at: iso(r.created_at),
    expires_at: iso(r.expires_at),
    responded_at: optIso(r.responded_at),
  };
}

/**
 * PostgreSQL DataStore with ACID transactions, SELECT ... FOR UPDATE row locks,
 * CHECK constraints on rider capacity, and a partial unique index preventing double assignment.
 */
export class PostgresDataStore implements DataStore {
  public readonly mode = 'postgres' as const;
  private readonly pool: Pool;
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

  constructor(databaseUrl: string) {
    this.pool = new Pool({ connectionString: databaseUrl });
  }

  async init(): Promise<void> {
    await this.pool.query(SCHEMA_SQL);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async withTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  // Users
  async createUser(user: User): Promise<User> {
    try {
      const res = await this.pool.query(
        `INSERT INTO users (id, email, password_hash, name, role, created_at)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [user.id, user.email.toLowerCase(), user.password_hash, user.name, user.role, user.created_at],
      );
      return mapUser(res.rows[0]);
    } catch (err: unknown) {
      if ((err as { code?: string }).code === '23505') {
        throw Errors.conflict('EMAIL_ALREADY_EXISTS', `User with email '${user.email}' already exists`);
      }
      throw err;
    }
  }

  async getUserById(id: string): Promise<User | null> {
    const res = await this.pool.query('SELECT * FROM users WHERE id = $1', [id]);
    return res.rows[0] ? mapUser(res.rows[0]) : null;
  }

  async getUserByEmail(email: string): Promise<User | null> {
    const res = await this.pool.query('SELECT * FROM users WHERE email = $1', [email.toLowerCase()]);
    return res.rows[0] ? mapUser(res.rows[0]) : null;
  }

  async listUsers(): Promise<User[]> {
    const res = await this.pool.query('SELECT * FROM users');
    return res.rows.map(mapUser);
  }

  // Restaurants
  async createRestaurant(restaurant: Restaurant): Promise<Restaurant> {
    const res = await this.pool.query(
      `INSERT INTO restaurants (id, owner_user_id, name, location_lat, location_lng, prep_time_minutes, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [
        restaurant.id,
        restaurant.owner_user_id,
        restaurant.name,
        restaurant.location.lat,
        restaurant.location.lng,
        restaurant.prep_time_minutes,
        restaurant.created_at,
      ],
    );
    return mapRestaurant(res.rows[0]);
  }

  async getRestaurantById(id: string): Promise<Restaurant | null> {
    const res = await this.pool.query('SELECT * FROM restaurants WHERE id = $1', [id]);
    return res.rows[0] ? mapRestaurant(res.rows[0]) : null;
  }

  async getRestaurantByOwnerId(ownerUserId: string): Promise<Restaurant | null> {
    const res = await this.pool.query('SELECT * FROM restaurants WHERE owner_user_id = $1 LIMIT 1', [
      ownerUserId,
    ]);
    return res.rows[0] ? mapRestaurant(res.rows[0]) : null;
  }

  async listRestaurants(): Promise<Restaurant[]> {
    const res = await this.pool.query('SELECT * FROM restaurants');
    return res.rows.map(mapRestaurant);
  }

  // Riders
  async createRider(rider: Rider): Promise<Rider> {
    const res = await this.pool.query(
      `INSERT INTO riders (id, user_id, name, status, capacity, active_orders_count, location_lat, location_lng, heading, speed_kmh, last_ping_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [
        rider.id,
        rider.user_id,
        rider.name,
        rider.status,
        rider.capacity,
        rider.active_orders_count,
        rider.location?.lat ?? null,
        rider.location?.lng ?? null,
        rider.heading,
        rider.speed_kmh,
        rider.last_ping_at,
        rider.created_at,
      ],
    );
    return mapRider(res.rows[0]);
  }

  async getRiderById(id: string): Promise<Rider | null> {
    const res = await this.pool.query('SELECT * FROM riders WHERE id = $1', [id]);
    return res.rows[0] ? mapRider(res.rows[0]) : null;
  }

  async getRiderByUserId(userId: string): Promise<Rider | null> {
    const res = await this.pool.query('SELECT * FROM riders WHERE user_id = $1 LIMIT 1', [userId]);
    return res.rows[0] ? mapRider(res.rows[0]) : null;
  }

  async listRiders(): Promise<Rider[]> {
    const res = await this.pool.query('SELECT * FROM riders');
    return res.rows.map(mapRider);
  }

  async updateRider(id: string, patch: Partial<Rider>): Promise<Rider | null> {
    const existing = await this.getRiderById(id);
    if (!existing) return null;
    const next = { ...existing, ...patch, id };
    const res = await this.pool.query(
      `UPDATE riders SET status=$2, capacity=$3, active_orders_count=$4,
       location_lat=$5, location_lng=$6, heading=$7, speed_kmh=$8, last_ping_at=$9
       WHERE id=$1 RETURNING *`,
      [
        id,
        next.status,
        next.capacity,
        next.active_orders_count,
        next.location?.lat ?? null,
        next.location?.lng ?? null,
        next.heading,
        next.speed_kmh,
        next.last_ping_at,
      ],
    );
    return res.rows[0] ? mapRider(res.rows[0]) : null;
  }

  // Orders
  async createOrder(order: Order): Promise<Order> {
    try {
      const res = await this.pool.query(
        `INSERT INTO orders (
          id, customer_id, restaurant_id, rider_id, status, payment_status,
          items, subtotal, surge_multiplier, delivery_fee, total,
          pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
          idempotency_key, idempotency_fingerprint, payment_event_id,
          paid_at, accepted_at, ready_at, assigned_at, picked_up_at, delivered_at, cancelled_at,
          cancellation_reason, batch_group_id, eta_seconds, eta_minutes, delay_reason,
          status_history, created_at, updated_at, version
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34
        ) RETURNING *`,
        [
          order.id,
          order.customer_id,
          order.restaurant_id,
          order.rider_id,
          order.status,
          order.payment_status,
          JSON.stringify(order.items),
          order.subtotal,
          order.surge_multiplier,
          order.delivery_fee,
          order.total,
          order.pickup.lat,
          order.pickup.lng,
          order.dropoff.lat,
          order.dropoff.lng,
          order.idempotency_key,
          order.idempotency_fingerprint,
          order.payment_event_id,
          order.paid_at,
          order.accepted_at,
          order.ready_at,
          order.assigned_at,
          order.picked_up_at,
          order.delivered_at,
          order.cancelled_at,
          order.cancellation_reason,
          order.batch_group_id,
          order.eta_seconds,
          order.eta_minutes,
          order.delay_reason,
          JSON.stringify(order.status_history),
          order.created_at,
          order.updated_at,
          order.version,
        ],
      );
      return mapOrder(res.rows[0]);
    } catch (err: unknown) {
      if ((err as { code?: string }).code === '23505') {
        throw Errors.conflict('IDEMPOTENCY_CONFLICT', 'Order with this idempotency key already exists');
      }
      throw err;
    }
  }

  async getOrderById(id: string): Promise<Order | null> {
    const res = await this.pool.query('SELECT * FROM orders WHERE id = $1', [id]);
    return res.rows[0] ? mapOrder(res.rows[0]) : null;
  }

  async getOrderByIdempotencyKey(customerId: string, key: string): Promise<Order | null> {
    const res = await this.pool.query(
      'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2 LIMIT 1',
      [customerId, key],
    );
    return res.rows[0] ? mapOrder(res.rows[0]) : null;
  }

  async listOrders(): Promise<Order[]> {
    const res = await this.pool.query('SELECT * FROM orders ORDER BY created_at DESC');
    return res.rows.map(mapOrder);
  }

  async listActiveOrdersForRider(riderId: string): Promise<Order[]> {
    const res = await this.pool.query(
      `SELECT * FROM orders WHERE rider_id = $1 AND status IN ('READY','PICKED_UP')`,
      [riderId],
    );
    return res.rows.map(mapOrder);
  }

  async listRecentOrdersSince(sinceIso: string): Promise<Order[]> {
    const res = await this.pool.query('SELECT * FROM orders WHERE created_at >= $1', [sinceIso]);
    return res.rows.map(mapOrder);
  }

  async updateOrder(id: string, patch: Partial<Order>): Promise<Order | null> {
    return this.withTx(async (client) => {
      const cur = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
      if (!cur.rows[0]) return null;
      const next = { ...mapOrder(cur.rows[0]), ...patch, id };
      const res = await client.query(
        `UPDATE orders SET
          rider_id=$2, status=$3, payment_status=$4, payment_event_id=$5,
          paid_at=$6, accepted_at=$7, ready_at=$8, assigned_at=$9,
          picked_up_at=$10, delivered_at=$11, cancelled_at=$12,
          cancellation_reason=$13, batch_group_id=$14, eta_seconds=$15,
          eta_minutes=$16, delay_reason=$17, status_history=$18,
          updated_at=$19, version=version+1
         WHERE id=$1 RETURNING *`,
        [
          id,
          next.rider_id,
          next.status,
          next.payment_status,
          next.payment_event_id,
          next.paid_at,
          next.accepted_at,
          next.ready_at,
          next.assigned_at,
          next.picked_up_at,
          next.delivered_at,
          next.cancelled_at,
          next.cancellation_reason,
          next.batch_group_id,
          next.eta_seconds,
          next.eta_minutes,
          next.delay_reason,
          JSON.stringify(next.status_history),
          next.updated_at,
        ],
      );
      return mapOrder(res.rows[0]);
    });
  }

  // Offers
  async createOffer(offer: DispatchOffer): Promise<DispatchOffer> {
    const res = await this.pool.query(
      `INSERT INTO dispatch_offers (
        id, order_id, rider_id, status, attempt, distance_km, score,
        batch_with_order_id, surge_multiplier, created_at, expires_at, responded_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [
        offer.id,
        offer.order_id,
        offer.rider_id,
        offer.status,
        offer.attempt,
        offer.distance_km,
        offer.score,
        offer.batch_with_order_id,
        offer.surge_multiplier,
        offer.created_at,
        offer.expires_at,
        offer.responded_at,
      ],
    );
    return mapOffer(res.rows[0]);
  }

  async getOfferById(id: string): Promise<DispatchOffer | null> {
    const res = await this.pool.query('SELECT * FROM dispatch_offers WHERE id = $1', [id]);
    return res.rows[0] ? mapOffer(res.rows[0]) : null;
  }

  async listPendingOffersForRider(riderId: string, nowMs: number): Promise<DispatchOffer[]> {
    const res = await this.pool.query(
      `SELECT o.* FROM dispatch_offers o
       JOIN orders ord ON ord.id = o.order_id
       WHERE o.rider_id = $1 AND o.status = 'PENDING' AND o.expires_at > $2
         AND ord.status = 'READY' AND ord.rider_id IS NULL
       ORDER BY o.created_at ASC`,
      [riderId, new Date(nowMs).toISOString()],
    );
    return res.rows.map(mapOffer);
  }

  async listOffersForOrder(orderId: string): Promise<DispatchOffer[]> {
    const res = await this.pool.query(
      'SELECT * FROM dispatch_offers WHERE order_id = $1 ORDER BY attempt ASC',
      [orderId],
    );
    return res.rows.map(mapOffer);
  }

  async listExpiredPendingOffers(nowMs: number): Promise<DispatchOffer[]> {
    const res = await this.pool.query(
      `SELECT * FROM dispatch_offers WHERE status = 'PENDING' AND expires_at <= $1`,
      [new Date(nowMs).toISOString()],
    );
    return res.rows.map(mapOffer);
  }

  async updateOffer(id: string, patch: Partial<DispatchOffer>): Promise<DispatchOffer | null> {
    const existing = await this.getOfferById(id);
    if (!existing) return null;
    const next = { ...existing, ...patch, id };
    const res = await this.pool.query(
      `UPDATE dispatch_offers SET status=$2, responded_at=$3 WHERE id=$1 RETURNING *`,
      [id, next.status, next.responded_at],
    );
    return res.rows[0] ? mapOffer(res.rows[0]) : null;
  }

  async atomicAcceptOffer(params: {
    offerId: string;
    riderId: string;
    nowIso: string;
    nowMs: number;
    etaSeconds: number;
    batchGroupId: string | null;
  }) {
    return this.withTx(async (client) => {
      const offerRes = await client.query(
        'SELECT * FROM dispatch_offers WHERE id = $1 FOR UPDATE',
        [params.offerId],
      );
      if (!offerRes.rows[0]) return { ok: false as const, reason: 'OFFER_NOT_FOUND' as const };
      const offer = mapOffer(offerRes.rows[0]);
      if (offer.rider_id !== params.riderId) {
        return { ok: false as const, reason: 'WRONG_RIDER' as const };
      }

      const orderRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [
        offer.order_id,
      ]);
      if (!orderRes.rows[0]) return { ok: false as const, reason: 'ORDER_NOT_FOUND' as const };
      const order = mapOrder(orderRes.rows[0]);

      const riderRes = await client.query('SELECT * FROM riders WHERE id = $1 FOR UPDATE', [
        params.riderId,
      ]);
      if (!riderRes.rows[0]) return { ok: false as const, reason: 'RIDER_NOT_FOUND' as const };
      const rider = mapRider(riderRes.rows[0]);

      if (offer.status === 'EXPIRED') return { ok: false as const, reason: 'OFFER_EXPIRED' as const };
      if (offer.status !== 'PENDING') {
        if (order.rider_id && order.rider_id !== params.riderId) {
          return { ok: false as const, reason: 'ORDER_ALREADY_ASSIGNED' as const };
        }
        return { ok: false as const, reason: 'OFFER_NOT_PENDING' as const };
      }
      if (Date.parse(offer.expires_at) <= params.nowMs) {
        await client.query(
          `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = $2 WHERE id = $1`,
          [offer.id, params.nowIso],
        );
        this.counters.offers_expired++;
        return { ok: false as const, reason: 'OFFER_EXPIRED' as const };
      }
      if (order.status !== 'READY') return { ok: false as const, reason: 'ORDER_NOT_READY' as const };
      if (order.rider_id !== null) return { ok: false as const, reason: 'ORDER_ALREADY_ASSIGNED' as const };
      if (rider.status !== 'ONLINE') return { ok: false as const, reason: 'RIDER_OFFLINE' as const };
      if (rider.active_orders_count >= rider.capacity) {
        return { ok: false as const, reason: 'RIDER_AT_CAPACITY' as const };
      }

      // Conditional atomic claims (belt + suspenders with row locks & unique partial index)
      const updatedOrder = await client.query(
        `UPDATE orders SET rider_id=$2, assigned_at=$3, updated_at=$3,
         eta_seconds=$4, eta_minutes=$5, batch_group_id=COALESCE($6, batch_group_id), version=version+1
         WHERE id=$1 AND status='READY' AND rider_id IS NULL RETURNING *`,
        [
          order.id,
          rider.id,
          params.nowIso,
          params.etaSeconds,
          Math.max(1, Math.ceil(params.etaSeconds / 60)),
          params.batchGroupId,
        ],
      );
      if (!updatedOrder.rows[0]) {
        return { ok: false as const, reason: 'ORDER_ALREADY_ASSIGNED' as const };
      }

      const updatedRider = await client.query(
        `UPDATE riders SET active_orders_count = active_orders_count + 1
         WHERE id = $1 AND active_orders_count < capacity RETURNING *`,
        [rider.id],
      );
      if (!updatedRider.rows[0]) {
        throw new Error('RIDER_AT_CAPACITY_ROLLBACK');
      }

      const updatedOffer = await client.query(
        `UPDATE dispatch_offers SET status='ACCEPTED', responded_at=$2 WHERE id=$1 RETURNING *`,
        [offer.id, params.nowIso],
      );

      const cancelled = await client.query(
        `UPDATE dispatch_offers SET status='CANCELLED', responded_at=$3
         WHERE order_id=$1 AND id <> $2 AND status='PENDING' RETURNING id`,
        [order.id, offer.id, params.nowIso],
      );

      return {
        ok: true as const,
        offer: mapOffer(updatedOffer.rows[0]),
        order: mapOrder(updatedOrder.rows[0]),
        rider: mapRider(updatedRider.rows[0]),
        cancelledOfferIds: cancelled.rows.map((r) => String(r.id)),
      };
    }).catch((err: unknown) => {
      if ((err as Error).message === 'RIDER_AT_CAPACITY_ROLLBACK') {
        return { ok: false as const, reason: 'RIDER_AT_CAPACITY' as const };
      }
      throw err;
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
    return this.withTx(async (client) => {
      const oRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [
        params.orderId,
      ]);
      if (!oRes.rows[0]) throw Errors.notFound('Order', params.orderId);
      const order = mapOrder(oRes.rows[0]);

      let rider: Rider | null = null;
      if (order.rider_id) {
        const rRes = await client.query('SELECT * FROM riders WHERE id = $1 FOR UPDATE', [
          order.rider_id,
        ]);
        rider = rRes.rows[0] ? mapRider(rRes.rows[0]) : null;
      }

      params.check(order, rider);
      const { orderPatch, releaseRider, expirePendingOffers } = params.mutate(order, rider);
      const next = { ...order, ...orderPatch, id: order.id };

      const updOrder = await client.query(
        `UPDATE orders SET
          rider_id=$2, status=$3, payment_status=$4, accepted_at=$5, ready_at=$6,
          assigned_at=$7, picked_up_at=$8, delivered_at=$9, cancelled_at=$10,
          cancellation_reason=$11, eta_seconds=$12, eta_minutes=$13, delay_reason=$14,
          status_history=$15, updated_at=$16, version=version+1
         WHERE id=$1 RETURNING *`,
        [
          next.id,
          next.rider_id,
          next.status,
          next.payment_status,
          next.accepted_at,
          next.ready_at,
          next.assigned_at,
          next.picked_up_at,
          next.delivered_at,
          next.cancelled_at,
          next.cancellation_reason,
          next.eta_seconds,
          next.eta_minutes,
          next.delay_reason,
          JSON.stringify(next.status_history),
          next.updated_at,
        ],
      );

      let updatedRider: Rider | null = rider;
      if (releaseRider && rider) {
        const rUpd = await client.query(
          `UPDATE riders SET active_orders_count = GREATEST(0, active_orders_count - 1)
           WHERE id = $1 RETURNING *`,
          [rider.id],
        );
        updatedRider = rUpd.rows[0] ? mapRider(rUpd.rows[0]) : null;
      }

      let cancelledOfferIds: string[] = [];
      if (expirePendingOffers) {
        const cRes = await client.query(
          `UPDATE dispatch_offers SET status='CANCELLED', responded_at=$2
           WHERE order_id=$1 AND status='PENDING' RETURNING id`,
          [order.id, new Date().toISOString()],
        );
        cancelledOfferIds = cRes.rows.map((r) => String(r.id));
      }

      return {
        order: mapOrder(updOrder.rows[0]),
        rider: updatedRider,
        cancelledOfferIds,
      };
    });
  }

  async getPaymentEventById(id: string): Promise<PaymentEvent | null> {
    const res = await this.pool.query('SELECT * FROM payment_events WHERE id = $1', [id]);
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      id: String(r.id),
      type: String(r.type),
      order_id: String(r.order_id),
      amount: Number(r.amount),
      raw_body_hash: String(r.raw_body_hash),
      processed_at: iso(r.processed_at),
    };
  }

  async savePaymentEvent(event: PaymentEvent): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO payment_events (id, type, order_id, amount, raw_body_hash, processed_at)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING RETURNING id`,
      [event.id, event.type, event.order_id, event.amount, event.raw_body_hash, event.processed_at],
    );
    return res.rowCount === 1;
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
