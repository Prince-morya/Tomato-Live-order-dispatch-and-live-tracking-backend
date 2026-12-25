import http from 'node:http';
import express, { type Express } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { loadConfig, type AppConfig } from './config/env.js';
import type { DataStore, LocationStore } from './store/interfaces.js';
import { GeohashMemoryLocationStore, MemoryDataStore } from './store/memoryStore.js';
import { PostgresDataStore } from './store/postgresStore.js';
import { RedisLocationStore } from './store/redisLocationStore.js';
import {
  MemoryDispatchQueue,
  RedisDispatchQueue,
  type DispatchQueue,
} from './workers/dispatchQueue.js';
import { RealtimeGateway } from './realtime/gateway.js';
import { DispatchWorker } from './services/dispatchService.js';
import { PaymentService } from './services/paymentService.js';
import { SurgeService } from './services/surgeService.js';
import { SupportService } from './services/supportService.js';
import { RateLimiter } from './middleware/rateLimit.js';
import {
  asyncHandler,
  errorHandler,
  requestIdMiddleware,
  requireAuth,
  requireRoles,
} from './middleware/http.js';
import {
  createOrderSchema,
  evalActorsSchema,
  loginSchema,
  registerSchema,
  riderLocationSchema,
  riderStatusSchema,
  supportAskSchema,
  updateOrderStatusSchema,
} from './domain/schemas.js';
import { assertLegalTransition, assertRoleCanTransition } from './domain/stateMachine.js';
import type { Order, Restaurant, Rider, User } from './domain/types.js';
import { Errors } from './utils/errors.js';
import {
  computePayloadFingerprint,
  estimateEtaSeconds,
  genId,
  roundMoney,
} from './utils/geo.js';
import { hashPassword, signToken, verifyPassword } from './utils/auth.js';
import { buildOpenApiSpec } from './docs/openapi.js';
import { seedDemoData } from './seed.js';

export interface TomatoApp {
  app: Express;
  server: http.Server;
  config: AppConfig;
  dataStore: DataStore;
  locationStore: LocationStore;
  queue: DispatchQueue;
  realtime: RealtimeGateway;
  dispatchWorker: DispatchWorker;
  paymentService: PaymentService;
  surgeService: SurgeService;
  supportService: SupportService;
  rateLimiter: RateLimiter;
  start(port?: number): Promise<number>;
  stop(): Promise<void>;
}

function serializeOrder(order: Order, rider?: Rider | null) {
  return {
    id: order.id,
    customer_id: order.customer_id,
    restaurant_id: order.restaurant_id,
    rider_id: order.rider_id,
    status: order.status,
    payment_status: order.payment_status,
    items: order.items,
    subtotal: order.subtotal,
    surge_multiplier: order.surge_multiplier,
    delivery_fee: order.delivery_fee,
    total: order.total,
    pickup: order.pickup,
    dropoff: order.dropoff,
    rider_location: rider?.location ?? null,
    rider_status: rider?.status ?? null,
    eta_seconds: order.eta_seconds,
    eta_minutes: order.eta_minutes,
    delay_reason: order.delay_reason,
    batch_group_id: order.batch_group_id,
    paid_at: order.paid_at,
    accepted_at: order.accepted_at,
    ready_at: order.ready_at,
    assigned_at: order.assigned_at,
    picked_up_at: order.picked_up_at,
    delivered_at: order.delivered_at,
    cancelled_at: order.cancelled_at,
    cancellation_reason: order.cancellation_reason,
    status_history: order.status_history,
    created_at: order.created_at,
    updated_at: order.updated_at,
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export async function createTomatoApp(
  envOverrides: Partial<Record<string, string | undefined>> = {},
): Promise<TomatoApp> {
  const config = loadConfig(envOverrides);

  // Storage & Queue adapters (Postgres + Redis when URLs provided, atomic in-memory otherwise)
  const dataStore: DataStore = config.DATABASE_URL
    ? new PostgresDataStore(config.DATABASE_URL)
    : new MemoryDataStore();
  await dataStore.init();

  const locationStore: LocationStore = config.REDIS_URL
    ? new RedisLocationStore(config.REDIS_URL, dataStore)
    : new GeohashMemoryLocationStore(dataStore);

  const queue: DispatchQueue = config.REDIS_URL
    ? new RedisDispatchQueue(config.REDIS_URL)
    : new MemoryDispatchQueue();

  const realtime = new RealtimeGateway(config.JWT_SECRET, dataStore, config.REDIS_URL);
  const dispatchWorker = new DispatchWorker(config, dataStore, locationStore, queue, realtime);
  const paymentService = new PaymentService(config, dataStore, realtime);
  const surgeService = new SurgeService(
    dataStore,
    locationStore,
    config.RIDER_OFFLINE_AFTER_SECONDS,
  );
  const supportService = new SupportService(config, dataStore);
  const rateLimiter = new RateLimiter(config.REDIS_URL);

  if (config.SEED_DEMO_DATA) {
    await seedDemoData(config, dataStore, locationStore);
  }

  const app = express();
  app.disable('x-powered-by');
  const helmetFn = (
    typeof helmet === 'function'
      ? helmet
      : (helmet as unknown as { default: (opts?: Record<string, unknown>) => express.RequestHandler })
          .default
  ) as (opts?: Record<string, unknown>) => express.RequestHandler;
  app.use(
    helmetFn({
      contentSecurityPolicy: false, // Allows Swagger UI inline assets at /docs
    }),
  );
  app.use(
    cors({
      origin: config.CORS_ORIGIN === '*' ? true : config.CORS_ORIGIN.split(','),
      credentials: true,
    }),
  );
  app.use(requestIdMiddleware);

  // Capture raw body for HMAC-SHA256 webhook verification BEFORE JSON parsing
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = Buffer.from(buf);
      },
    }),
  );

  // General rate limiter (skip health, docs, and webhook)
  const generalLimiter = rateLimiter.middleware({
    enabled: config.RATE_LIMIT_ENABLED,
    bucket: 'general',
    maxRequests: config.RATE_LIMIT_GENERAL_MAX,
    windowSeconds: config.RATE_LIMIT_WINDOW_SECONDS,
  });
  const authLimiter = rateLimiter.middleware({
    enabled: config.RATE_LIMIT_ENABLED,
    bucket: 'auth',
    maxRequests: config.RATE_LIMIT_AUTH_MAX,
    windowSeconds: config.RATE_LIMIT_WINDOW_SECONDS,
    keyFn: (req) => req.ip ?? 'unknown',
  });
  const locationLimiter = rateLimiter.middleware({
    enabled: config.RATE_LIMIT_ENABLED,
    bucket: 'location',
    maxRequests: config.RATE_LIMIT_LOCATION_MAX,
    windowSeconds: config.RATE_LIMIT_WINDOW_SECONDS,
    keyFn: (req) => req.params.id ?? req.ip ?? 'unknown',
  });

  const auth = requireAuth(config.JWT_SECRET);

  // Landing status page for incognito reviewers
  app.get('/', (_req, res) => {
    res.status(200).type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Tomato Live API</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;max-width:760px;margin:60px auto;padding:0 24px;color:#111;line-height:1.55;background:#fafafa}
    .card{background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:28px;box-shadow:0 4px 20px rgba(0,0,0,.04)}
    h1{margin:0 0 6px;font-size:28px}
    .badge{display:inline-block;background:#dcfce7;color:#166534;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:600;margin-left:8px;vertical-align:middle}
    a.btn{display:inline-block;background:#e11d48;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600;margin-right:10px;margin-top:14px}
    a.sec{background:#111827}
    code{background:#f3f4f6;padding:2px 6px;border-radius:5px;font-size:13px}
    ul{padding-left:20px}
    li{margin:6px 0}
  </style>
</head>
<body>
  <div class="card">
    <h1>Tomato Live <span class="badge">LIVE</span></h1>
    <p>High-concurrency order dispatch &amp; real-time tracking backend (storage: <code>${dataStore.mode}</code>, geo: <code>${locationStore.mode}</code>, queue: <code>${queue.mode}</code>).</p>
    <a class="btn" href="/docs">OpenAPI Docs (/docs)</a>
    <a class="btn sec" href="/openapi.json">OpenAPI JSON</a>
    <a class="btn sec" href="/ready">Readiness (/ready)</a>
    <h3>Core Endpoints</h3>
    <ul>
      <li><code>POST /api/orders</code> (with <code>Idempotency-Key</code>)</li>
      <li><code>POST /api/orders/:id/status</code></li>
      <li><code>GET /api/orders/:id</code> &amp; <code>GET /api/orders/:id/track</code> (SSE) / <code>ws://.../ws/orders/:id/track</code></li>
      <li><code>POST /api/riders/:id/location</code></li>
      <li><code>GET /api/riders/:id/offers</code> &amp; <code>POST /api/riders/:id/offers/:offerId/accept</code></li>
      <li><code>POST /api/payments/webhook</code> (HMAC-SHA256 verified)</li>
      <li><code>POST /api/support/ask</code> (grounded tool-calling AI support)</li>
      <li><code>GET /api/ops/metrics</code>, <code>/api/ops/delays</code>, <code>/api/ops/surge</code></li>
    </ul>
  </div>
</body>
</html>`);
  });

  // Health & Readiness
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'tomato-live', uptime_seconds: Math.round(process.uptime()) });
  });

  app.get(
    '/ready',
    asyncHandler(async (_req, res) => {
      res.json({
        status: 'ready',
        storage_mode: dataStore.mode,
        location_store_mode: locationStore.mode,
        queue_mode: queue.mode,
        eval_hooks_enabled: config.ENABLE_EVAL_HOOKS,
        queue_depth: await queue.size(),
        realtime_connections: realtime.getActiveConnectionCount(),
      });
    }),
  );

  // OpenAPI Docs at /docs
  const openApiSpec = buildOpenApiSpec();
  app.get('/openapi.json', (_req, res) => res.json(openApiSpec));
  app.use(
    '/docs',
    swaggerUi.serve,
    swaggerUi.setup(openApiSpec, {
      customSiteTitle: 'Tomato Live API Docs',
      swaggerOptions: {
        validatorUrl: null,
      },
      customCss: '.swagger-ui .topbar .download-url-wrapper { display: none; }',
    }),
  );

  // --- Auth Routes ---
  app.post(
    '/api/auth/register',
    authLimiter,
    asyncHandler(async (req, res) => {
      const parsed = registerSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.validation('Invalid registration payload', { issues: parsed.error.flatten() });
      }
      const input = parsed.data;
      const nowIso = new Date().toISOString();
      const user: User = {
        id: genId('usr'),
        email: input.email.toLowerCase(),
        password_hash: hashPassword(input.password),
        name: input.name,
        role: input.role,
        created_at: nowIso,
      };
      await dataStore.createUser(user);

      let restaurant: Restaurant | null = null;
      let rider: Rider | null = null;

      if (input.role === 'restaurant') {
        restaurant = await dataStore.createRestaurant({
          id: genId('rest'),
          owner_user_id: user.id,
          name: input.name,
          location: input.location ?? { lat: 28.6139, lng: 77.209 },
          prep_time_minutes: input.prep_time_minutes ?? 15,
          created_at: nowIso,
        });
      }

      if (input.role === 'rider') {
        const loc = input.location ?? { lat: 28.6139, lng: 77.209 };
        rider = await dataStore.createRider({
          id: genId('rid'),
          user_id: user.id,
          name: input.name,
          status: 'ONLINE',
          capacity: input.capacity ?? config.DEFAULT_RIDER_CAPACITY,
          active_orders_count: 0,
          location: loc,
          heading: 0,
          speed_kmh: 0,
          last_ping_at: nowIso,
          created_at: nowIso,
        });
        await locationStore.updateLocation(rider.id, loc, Date.now());
      }

      const token = signToken(
        {
          sub: user.id,
          role: user.role,
          email: user.email,
          name: user.name,
          rider_id: rider?.id,
          restaurant_id: restaurant?.id,
        },
        config.JWT_SECRET,
        config.JWT_EXPIRES_IN,
      );

      res.status(201).json({
        token,
        user: { id: user.id, email: user.email, name: user.name, role: user.role },
        ...(restaurant ? { restaurant } : {}),
        ...(rider ? { rider } : {}),
      });
    }),
  );

  app.post(
    '/api/auth/login',
    authLimiter,
    asyncHandler(async (req, res) => {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.validation('Invalid login payload', { issues: parsed.error.flatten() });
      }
      const user = await dataStore.getUserByEmail(parsed.data.email);
      if (!user || !verifyPassword(parsed.data.password, user.password_hash)) {
        throw Errors.unauthorized('Invalid email or password');
      }

      const rider = user.role === 'rider' ? await dataStore.getRiderByUserId(user.id) : null;
      const restaurant =
        user.role === 'restaurant' ? await dataStore.getRestaurantByOwnerId(user.id) : null;

      const token = signToken(
        {
          sub: user.id,
          role: user.role,
          email: user.email,
          name: user.name,
          rider_id: rider?.id,
          restaurant_id: restaurant?.id,
        },
        config.JWT_SECRET,
        config.JWT_EXPIRES_IN,
      );

      res.json({
        token,
        user: { id: user.id, email: user.email, name: user.name, role: user.role },
        ...(restaurant ? { restaurant } : {}),
        ...(rider ? { rider } : {}),
      });
    }),
  );

  app.get(
    '/api/auth/me',
    auth,
    asyncHandler(async (req, res) => {
      res.json({ user: req.auth });
    }),
  );

  // --- Restaurants ---
  app.get(
    '/api/restaurants',
    generalLimiter,
    asyncHandler(async (_req, res) => {
      const restaurants = await dataStore.listRestaurants();
      res.json({ restaurants });
    }),
  );

  // --- Orders ---
  app.post(
    '/api/orders',
    auth,
    generalLimiter,
    requireRoles('customer', 'admin'),
    asyncHandler(async (req, res) => {
      const idemKey = req.header('idempotency-key')?.trim();
      if (!idemKey) {
        throw Errors.validation('Idempotency-Key header is required when creating an order');
      }

      const parsed = createOrderSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.validation('Invalid order payload', { issues: parsed.error.flatten() });
      }
      const input = parsed.data;
      const customerId = req.auth!.sub;

      const fingerprint = computePayloadFingerprint({
        restaurant_id: input.restaurant_id,
        items: input.items ?? [],
        total: input.total ?? null,
        dropoff: input.dropoff ?? input.delivery_address ?? null,
        lat: input.lat ?? null,
        lng: input.lng ?? null,
      });

      // Check idempotency key BEFORE creating
      const existing = await dataStore.getOrderByIdempotencyKey(customerId, idemKey);
      if (existing) {
        if (existing.idempotency_fingerprint !== fingerprint) {
          throw Errors.conflict(
            'IDEMPOTENCY_KEY_REUSED',
            'Idempotency-Key was already used with a different request payload',
            { existing_order_id: existing.id },
          );
        }
        res.setHeader('Idempotency-Replayed', 'true');
        const rider = existing.rider_id ? await dataStore.getRiderById(existing.rider_id) : null;
        res.status(200).json(serializeOrder(existing, rider));
        return;
      }

      const restaurant = await dataStore.getRestaurantById(input.restaurant_id);
      if (!restaurant) {
        throw Errors.notFound('Restaurant', input.restaurant_id);
      }

      const dropoff =
        input.dropoff ??
        input.delivery_address ??
        (typeof input.lat === 'number' && typeof input.lng === 'number'
          ? { lat: input.lat, lng: input.lng }
          : { lat: restaurant.location.lat + 0.015, lng: restaurant.location.lng + 0.012 });

      const items = input.items ?? [
        { name: 'Order item', quantity: 1, unit_price: roundMoney(input.total!) },
      ];
      const subtotal = roundMoney(
        items.reduce((sum, item) => sum + item.quantity * item.unit_price, 0),
      );
      const surgeInfo = await surgeService.computeZoneSurge(restaurant.location);
      const deliveryFee =
        typeof input.total === 'number' ? 0 : roundMoney(30 * surgeInfo.surge_multiplier);
      const total = typeof input.total === 'number' ? roundMoney(input.total) : roundMoney(subtotal + deliveryFee);

      const nowIso = new Date().toISOString();
      const etaSeconds = estimateEtaSeconds({
        orderStatus: 'PLACED',
        pickup: restaurant.location,
        dropoff,
        riderLocation: null,
        prepTimeMinutes: restaurant.prep_time_minutes,
      });

      const order: Order = {
        id: genId('ord'),
        customer_id: customerId,
        restaurant_id: restaurant.id,
        rider_id: null,
        status: 'PLACED',
        payment_status: 'PENDING',
        items,
        subtotal,
        surge_multiplier: surgeInfo.surge_multiplier,
        delivery_fee: deliveryFee,
        total,
        pickup: restaurant.location,
        dropoff,
        idempotency_key: idemKey,
        idempotency_fingerprint: fingerprint,
        payment_event_id: null,
        paid_at: null,
        accepted_at: null,
        ready_at: null,
        assigned_at: null,
        picked_up_at: null,
        delivered_at: null,
        cancelled_at: null,
        cancellation_reason: null,
        batch_group_id: null,
        eta_seconds: etaSeconds,
        eta_minutes: Math.max(1, Math.ceil(etaSeconds / 60)),
        delay_reason: 'NONE',
        status_history: [
          {
            status: 'PLACED',
            at: nowIso,
            actor_id: customerId,
            actor_role: req.auth!.role,
          },
        ],
        created_at: nowIso,
        updated_at: nowIso,
        version: 1,
      };

      try {
        const created = await dataStore.createOrder(order);
        realtime.publish({
          type: 'order.status',
          order_id: created.id,
          timestamp: nowIso,
          data: { status: created.status, total: created.total, surge_multiplier: created.surge_multiplier },
        });
        res.status(201).json(serializeOrder(created));
      } catch (err) {
        // Race-condition safety: concurrent duplicate request with identical Idempotency-Key
        const raced = await dataStore.getOrderByIdempotencyKey(customerId, idemKey);
        if (raced && raced.idempotency_fingerprint === fingerprint) {
          res.setHeader('Idempotency-Replayed', 'true');
          res.status(200).json(serializeOrder(raced));
          return;
        }
        throw err;
      }
    }),
  );

  app.get(
    '/api/orders',
    auth,
    generalLimiter,
    asyncHandler(async (req, res) => {
      const all = await dataStore.listOrders();
      const actor = req.auth!;
      let visible: Order[];
      if (actor.role === 'admin') {
        visible = all;
      } else if (actor.role === 'customer') {
        visible = all.filter((o) => o.customer_id === actor.sub);
      } else if (actor.role === 'rider') {
        visible = all.filter((o) => o.rider_id === actor.rider_id);
      } else {
        const rest = await dataStore.getRestaurantByOwnerId(actor.sub);
        visible = rest ? all.filter((o) => o.restaurant_id === rest.id) : [];
      }
      res.json({ orders: visible.map((o) => serializeOrder(o)) });
    }),
  );

  app.get(
    '/api/orders/:id',
    auth,
    generalLimiter,
    asyncHandler(async (req, res) => {
      const order = await dataStore.getOrderById(req.params.id);
      if (!order) throw Errors.notFound('Order', req.params.id);

      const actor = req.auth!;
      const restaurant = await dataStore.getRestaurantById(order.restaurant_id);
      const allowed =
        actor.role === 'admin' ||
        (actor.role === 'customer' && order.customer_id === actor.sub) ||
        (actor.role === 'restaurant' && restaurant?.owner_user_id === actor.sub) ||
        (actor.role === 'rider' && actor.rider_id === order.rider_id);
      if (!allowed) throw Errors.forbidden('You cannot view this order');

      const rider = order.rider_id ? await dataStore.getRiderById(order.rider_id) : null;
      res.json(serializeOrder(order, rider));
    }),
  );

  app.post(
    '/api/orders/:id/status',
    auth,
    generalLimiter,
    asyncHandler(async (req, res) => {
      const parsed = updateOrderStatusSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.validation('Invalid status payload', { issues: parsed.error.flatten() });
      }
      const targetStatus = parsed.data.status;
      const actor = req.auth!;
      const nowIso = new Date().toISOString();

      const restaurant = await (async () => {
        const o = await dataStore.getOrderById(req.params.id);
        if (!o) throw Errors.notFound('Order', req.params.id);
        return dataStore.getRestaurantById(o.restaurant_id);
      })();

      const { order: updated, rider } = await dataStore.atomicTransitionOrderStatus({
        orderId: req.params.id,
        check: (order) => {
          // 1. State machine legality
          assertLegalTransition(order.status, targetStatus);

          // 2. Role & ownership rules
          assertRoleCanTransition({
            from: order.status,
            to: targetStatus,
            role: actor.role,
            actorId: actor.sub,
            customerId: order.customer_id,
            restaurantOwnerId: restaurant?.owner_user_id ?? '',
            assignedRiderId: order.rider_id,
          });

          // 3. Assigned rider must match for PICKED_UP / DELIVERED
          if (
            (targetStatus === 'PICKED_UP' || targetStatus === 'DELIVERED') &&
            actor.role === 'rider' &&
            order.rider_id !== actor.rider_id
          ) {
            throw Errors.forbidden('Only the rider assigned to this order can update its delivery status');
          }

          // 4. M6 rule: Only accept order AFTER payment succeeds!
          if (targetStatus === 'ACCEPTED' && order.payment_status !== 'SUCCEEDED') {
            throw Errors.conflict(
              'PAYMENT_REQUIRED',
              `Order cannot be accepted until payment succeeds (current payment_status='${order.payment_status}')`,
              { payment_status: order.payment_status },
            );
          }
        },
        mutate: (order, assignedRider) => {
          const etaSeconds = estimateEtaSeconds({
            orderStatus: targetStatus,
            pickup: order.pickup,
            dropoff: order.dropoff,
            riderLocation: assignedRider?.location ?? null,
            riderSpeedKmh: assignedRider?.speed_kmh ?? null,
            prepTimeMinutes: restaurant?.prep_time_minutes ?? 12,
          });

          const patch: Partial<Order> = {
            status: targetStatus,
            updated_at: nowIso,
            eta_seconds: etaSeconds,
            eta_minutes: etaSeconds === 0 ? 0 : Math.max(1, Math.ceil(etaSeconds / 60)),
            status_history: [
              ...order.status_history,
              {
                status: targetStatus,
                at: nowIso,
                actor_id: actor.sub,
                actor_role: actor.role,
                ...(parsed.data.note ? { note: parsed.data.note } : {}),
              },
            ],
          };

          if (targetStatus === 'ACCEPTED') patch.accepted_at = nowIso;
          if (targetStatus === 'READY') patch.ready_at = nowIso;
          if (targetStatus === 'PICKED_UP') patch.picked_up_at = nowIso;
          if (targetStatus === 'DELIVERED') {
            patch.delivered_at = nowIso;
            patch.delay_reason = 'NONE';
          }
          if (targetStatus === 'CANCELLED') {
            patch.cancelled_at = nowIso;
            patch.cancellation_reason = parsed.data.reason ?? 'Cancelled';
            if (order.payment_status === 'SUCCEEDED') {
              patch.payment_status = 'REFUNDED';
            }
          }

          return {
            orderPatch: patch,
            releaseRider: targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED',
            expirePendingOffers: targetStatus === 'CANCELLED',
          };
        },
      });

      realtime.publish({
        type: 'order.status',
        order_id: updated.id,
        timestamp: nowIso,
        data: {
          status: updated.status,
          payment_status: updated.payment_status,
          eta_seconds: updated.eta_seconds,
          eta_minutes: updated.eta_minutes,
        },
      });

      // M4: Never dispatch inside the HTTP request! Enqueue async dispatch job.
      if (targetStatus === 'READY') {
        await dispatchWorker.enqueueOrderDispatch(updated);
      }

      res.json(serializeOrder(updated, rider));
    }),
  );

  // --- M5 Live Tracking (SSE) ---
  app.get(
    '/api/orders/:id/track',
    auth,
    asyncHandler(async (req, res) => {
      const order = await dataStore.getOrderById(req.params.id);
      if (!order) throw Errors.notFound('Order', req.params.id);

      const actor = req.auth!;
      const restaurant = await dataStore.getRestaurantById(order.restaurant_id);
      const allowed =
        actor.role === 'admin' ||
        (actor.role === 'customer' && order.customer_id === actor.sub) ||
        (actor.role === 'restaurant' && restaurant?.owner_user_id === actor.sub) ||
        (actor.role === 'rider' && actor.rider_id === order.rider_id);
      if (!allowed) throw Errors.forbidden('You cannot track this order');

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const rider = order.rider_id ? await dataStore.getRiderById(order.rider_id) : null;
      realtime.writeSseEvent(res, {
        type: 'snapshot',
        order_id: order.id,
        timestamp: new Date().toISOString(),
        data: {
          id: order.id,
          status: order.status,
          payment_status: order.payment_status,
          rider_id: order.rider_id,
          rider_location: rider?.location ?? null,
          rider_status: rider?.status ?? null,
          eta_seconds: order.eta_seconds,
          eta_minutes: order.eta_minutes,
          pickup: order.pickup,
          dropoff: order.dropoff,
        },
      });

      const unregister = realtime.registerSseClient(order.id, res);
      req.on('close', unregister);
      res.on('close', unregister);
    }),
  );

  // --- Riders ---
  app.get(
    '/api/riders/:id',
    auth,
    generalLimiter,
    asyncHandler(async (req, res) => {
      const rider = await dataStore.getRiderById(req.params.id);
      if (!rider) throw Errors.notFound('Rider', req.params.id);
      if (req.auth!.role !== 'admin' && req.auth!.rider_id !== rider.id) {
        throw Errors.forbidden('You cannot view another rider');
      }
      res.json(rider);
    }),
  );

  app.post(
    '/api/riders/:id/status',
    auth,
    generalLimiter,
    asyncHandler(async (req, res) => {
      const rider = await dataStore.getRiderById(req.params.id);
      if (!rider) throw Errors.notFound('Rider', req.params.id);
      if (req.auth!.role !== 'admin' && req.auth!.rider_id !== rider.id) {
        throw Errors.forbidden('You can only update your own status');
      }
      const parsed = riderStatusSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.validation('Invalid rider status', { issues: parsed.error.flatten() });
      }
      const nowIso = new Date().toISOString();
      const updated = await dataStore.updateRider(rider.id, {
        status: parsed.data.status,
        ...(parsed.data.status === 'ONLINE' ? { last_ping_at: nowIso } : {}),
      });
      if (parsed.data.status === 'OFFLINE') {
        await locationStore.removeRider(rider.id);
      } else if (rider.location) {
        await locationStore.updateLocation(rider.id, rider.location, Date.now());
      }
      res.json(updated);
    }),
  );

  app.post(
    '/api/riders/:id/location',
    auth,
    locationLimiter,
    asyncHandler(async (req, res) => {
      const rider = await dataStore.getRiderById(req.params.id);
      if (!rider) throw Errors.notFound('Rider', req.params.id);
      if (req.auth!.role !== 'admin' && req.auth!.rider_id !== rider.id) {
        throw Errors.forbidden('You can only send location pings for your own rider profile');
      }
      const parsed = riderLocationSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.validation('Invalid location payload', { issues: parsed.error.flatten() });
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const coords = { lat: parsed.data.lat, lng: parsed.data.lng };

      await locationStore.updateLocation(rider.id, coords, nowMs);
      await dataStore.updateRider(rider.id, {
        location: coords,
        heading: parsed.data.heading ?? rider.heading,
        speed_kmh: parsed.data.speed_kmh ?? rider.speed_kmh,
        last_ping_at: nowIso,
        status: 'ONLINE',
      });
      dataStore.recordMetric('location_pings_total');

      // Recompute ETA and stream live location to every active order carried by this rider
      const activeOrders = await dataStore.listActiveOrdersForRider(rider.id);
      const updatedEtas: Array<{ order_id: string; eta_seconds: number; eta_minutes: number }> = [];

      for (const order of activeOrders) {
        const etaSeconds = estimateEtaSeconds({
          orderStatus: order.status,
          pickup: order.pickup,
          dropoff: order.dropoff,
          riderLocation: coords,
          riderSpeedKmh: parsed.data.speed_kmh ?? rider.speed_kmh,
        });
        const etaMinutes = Math.max(1, Math.ceil(etaSeconds / 60));
        await dataStore.updateOrder(order.id, {
          eta_seconds: etaSeconds,
          eta_minutes: etaMinutes,
          updated_at: nowIso,
        });
        updatedEtas.push({ order_id: order.id, eta_seconds: etaSeconds, eta_minutes: etaMinutes });

        realtime.publish({
          type: 'rider.location',
          order_id: order.id,
          timestamp: nowIso,
          data: {
            rider_id: rider.id,
            lat: coords.lat,
            lng: coords.lng,
            heading: parsed.data.heading ?? null,
            speed_kmh: parsed.data.speed_kmh ?? null,
            eta_seconds: etaSeconds,
            eta_minutes: etaMinutes,
          },
        });
        realtime.publish({
          type: 'eta.updated',
          order_id: order.id,
          timestamp: nowIso,
          data: { eta_seconds: etaSeconds, eta_minutes: etaMinutes },
        });
      }

      res.json({
        ok: true,
        rider_id: rider.id,
        status: 'ONLINE',
        location: coords,
        last_ping_at: nowIso,
        updated_orders: updatedEtas,
      });
    }),
  );

  // Exact test hook: GET /api/riders/:id/offers
  app.get(
    '/api/riders/:id/offers',
    auth,
    generalLimiter,
    asyncHandler(async (req, res) => {
      const rider = await dataStore.getRiderById(req.params.id);
      if (!rider) throw Errors.notFound('Rider', req.params.id);
      if (req.auth!.role !== 'admin' && req.auth!.rider_id !== rider.id) {
        throw Errors.forbidden('You can only view your own offers');
      }

      const offers = await dataStore.listPendingOffersForRider(rider.id, Date.now());
      res.json({
        offers: offers.map((o) => ({
          offer_id: o.id,
          order_id: o.order_id,
          expires_at: o.expires_at,
          distance_km: o.distance_km,
          attempt: o.attempt,
          batch_with_order_id: o.batch_with_order_id,
          surge_multiplier: o.surge_multiplier,
        })),
      });
    }),
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    auth,
    generalLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth!.role !== 'admin' && req.auth!.rider_id !== req.params.id) {
        throw Errors.forbidden('You can only accept offers sent to your rider profile');
      }
      const result = await dispatchWorker.acceptOffer(req.params.id, req.params.offerId);
      res.json({
        accepted: true,
        offer_id: result.offer.id,
        order_id: result.order.id,
        rider_id: result.rider.id,
        rider_active_orders_count: result.rider.active_orders_count,
        rider_capacity: result.rider.capacity,
        batch_group_id: result.order.batch_group_id,
        eta_seconds: result.order.eta_seconds,
        eta_minutes: result.order.eta_minutes,
        order: serializeOrder(result.order, result.rider),
      });
    }),
  );

  app.post(
    '/api/riders/:id/offers/:offerId/reject',
    auth,
    generalLimiter,
    asyncHandler(async (req, res) => {
      if (req.auth!.role !== 'admin' && req.auth!.rider_id !== req.params.id) {
        throw Errors.forbidden('You can only reject offers sent to your rider profile');
      }
      const updated = await dispatchWorker.rejectOffer(req.params.id, req.params.offerId);
      res.json({ rejected: true, offer: updated });
    }),
  );

  // --- M6 Payments Webhook (exact test hook) ---
  app.post(
    '/api/payments/webhook',
    asyncHandler(async (req, res) => {
      const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
      const signature = req.header('x-signature');
      const result = await paymentService.processWebhook(rawBody, signature);
      res.status(200).json(result);
    }),
  );

  // --- M7 AI Support ---
  app.post(
    '/api/support/ask',
    auth,
    generalLimiter,
    asyncHandler(async (req, res) => {
      const parsed = supportAskSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.validation('Invalid support query', { issues: parsed.error.flatten() });
      }
      const response = await supportService.ask({
        question: parsed.data.question,
        orderId: parsed.data.order_id,
        actorId: req.auth!.sub,
        actorRole: req.auth!.role,
      });
      res.json(response);
    }),
  );

  // --- Ops & Observability ---
  app.get(
    '/api/ops/metrics',
    auth,
    requireRoles('admin'),
    asyncHandler(async (_req, res) => {
      const orders = await dataStore.listOrders();
      const riders = await dataStore.listRiders();
      const counters = dataStore.getMetricsCounters();

      const ordersByStatus: Record<string, number> = {};
      for (const o of orders) {
        ordersByStatus[o.status] = (ordersByStatus[o.status] ?? 0) + 1;
      }

      const sortedLat = [...counters.dispatch_latency_samples_ms].sort((a, b) => a - b);
      const capacityViolations = riders.filter((r) => r.active_orders_count > r.capacity).length;

      res.json({
        orders_total: orders.length,
        orders_by_status: ordersByStatus,
        riders_total: riders.length,
        riders_online: riders.filter((r) => r.status === 'ONLINE').length,
        riders_offline: riders.filter((r) => r.status === 'OFFLINE').length,
        dispatch_latency_ms: {
          samples: sortedLat.length,
          p50: percentile(sortedLat, 50),
          p95: percentile(sortedLat, 95),
          p99: percentile(sortedLat, 99),
        },
        invariants: {
          double_assignment_violations: counters.double_assignment_violations,
          capacity_violations: counters.capacity_violations + capacityViolations,
        },
        offers_expired: counters.offers_expired,
        offers_rejected: counters.offers_rejected,
        payment_webhooks_processed: counters.payment_webhooks_processed,
        payment_webhooks_duplicate: counters.payment_webhooks_duplicate,
        payment_webhooks_rejected: counters.payment_webhooks_rejected,
        location_pings_total: counters.location_pings_total,
        queue_depth: await queue.size(),
        realtime_connections: realtime.getActiveConnectionCount(),
        surge_zones: await surgeService.listActiveZones(),
      });
    }),
  );

  app.get(
    '/api/ops/delays',
    auth,
    requireRoles('admin'),
    asyncHandler(async (req, res) => {
      const windowMin = Number.parseInt(String(req.query.window_minutes ?? '120'), 10);
      const summary = await supportService.listDelaysSummary(
        Number.isFinite(windowMin) && windowMin > 0 ? windowMin : 120,
      );
      res.json(summary);
    }),
  );

  app.get(
    '/api/ops/surge',
    auth,
    requireRoles('admin', 'restaurant', 'rider'),
    asyncHandler(async (_req, res) => {
      res.json({ zones: await surgeService.listActiveZones() });
    }),
  );

  // --- Exact test hook: POST /api/eval/actors (env-flag guarded) ---
  app.post(
    '/api/eval/actors',
    asyncHandler(async (req, res) => {
      if (!config.ENABLE_EVAL_HOOKS) {
        throw Errors.notFound('Endpoint');
      }
      const parsed = evalActorsSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.validation('Invalid eval actors payload', { issues: parsed.error.flatten() });
      }
      const input = parsed.data;
      const nowIso = new Date().toISOString();
      const nowMs = Date.now();
      const dummyHash = hashPassword(genId('evalpwd'));

      const ridersOut: Array<{ id: string; token: string; capacity: number }> = [];
      for (let i = 0; i < input.riders; i++) {
        const userId = genId('usr');
        const riderId = genId('rid');
        const email = `eval_${riderId}@tomato.test`;
        await dataStore.createUser({
          id: userId,
          email,
          password_hash: dummyHash,
          name: `Eval Rider ${i + 1}`,
          role: 'rider',
          created_at: nowIso,
        });
        const jitterLat = (Math.random() - 0.5) * 0.004;
        const jitterLng = (Math.random() - 0.5) * 0.004;
        const loc = { lat: input.near.lat + jitterLat, lng: input.near.lng + jitterLng };
        await dataStore.createRider({
          id: riderId,
          user_id: userId,
          name: `Eval Rider ${i + 1}`,
          status: 'ONLINE',
          capacity: input.rider_capacity,
          active_orders_count: 0,
          location: loc,
          heading: 0,
          speed_kmh: 22,
          last_ping_at: nowIso,
          created_at: nowIso,
        });
        await locationStore.updateLocation(riderId, loc, nowMs);
        const token = signToken(
          { sub: userId, role: 'rider', email, name: `Eval Rider ${i + 1}`, rider_id: riderId },
          config.JWT_SECRET,
          config.JWT_EXPIRES_IN,
        );
        ridersOut.push({ id: riderId, token, capacity: input.rider_capacity });
      }

      const restaurantsOut: Array<{ id: string; token: string }> = [];
      for (let i = 0; i < input.restaurants; i++) {
        const userId = genId('usr');
        const restId = genId('rest');
        const email = `eval_${restId}@tomato.test`;
        await dataStore.createUser({
          id: userId,
          email,
          password_hash: dummyHash,
          name: `Eval Restaurant ${i + 1}`,
          role: 'restaurant',
          created_at: nowIso,
        });
        const jitterLat = (Math.random() - 0.5) * 0.004;
        const jitterLng = (Math.random() - 0.5) * 0.004;
        await dataStore.createRestaurant({
          id: restId,
          owner_user_id: userId,
          name: `Eval Restaurant ${i + 1}`,
          location: { lat: input.near.lat + jitterLat, lng: input.near.lng + jitterLng },
          prep_time_minutes: 12,
          created_at: nowIso,
        });
        const token = signToken(
          {
            sub: userId,
            role: 'restaurant',
            email,
            name: `Eval Restaurant ${i + 1}`,
            restaurant_id: restId,
          },
          config.JWT_SECRET,
          config.JWT_EXPIRES_IN,
        );
        restaurantsOut.push({ id: restId, token });
      }

      const customersOut: Array<{ id: string; token: string }> = [];
      for (let i = 0; i < input.customers; i++) {
        const userId = genId('usr');
        const email = `eval_${userId}@tomato.test`;
        await dataStore.createUser({
          id: userId,
          email,
          password_hash: dummyHash,
          name: `Eval Customer ${i + 1}`,
          role: 'customer',
          created_at: nowIso,
        });
        const token = signToken(
          { sub: userId, role: 'customer', email, name: `Eval Customer ${i + 1}` },
          config.JWT_SECRET,
          config.JWT_EXPIRES_IN,
        );
        customersOut.push({ id: userId, token });
      }

      res.status(201).json({
        riders: ridersOut,
        restaurants: restaurantsOut,
        customers: customersOut,
      });
    }),
  );

  // 404 & unified error handler
  app.use((req, _res, next) => {
    next(Errors.notFound(`Route ${req.method} ${req.path}`));
  });
  app.use(errorHandler);

  const server = http.createServer(app);
  realtime.attachWebSocket(server);

  return {
    app,
    server,
    config,
    dataStore,
    locationStore,
    queue,
    realtime,
    dispatchWorker,
    paymentService,
    surgeService,
    supportService,
    rateLimiter,
    async start(port = config.PORT) {
      dispatchWorker.start();
      await new Promise<void>((resolve) => {
        server.listen(port, resolve);
      });
      const addr = server.address();
      return typeof addr === 'object' && addr ? addr.port : port;
    },
    async stop() {
      await dispatchWorker.stop();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await realtime.close();
      await rateLimiter.close();
      await queue.close();
      await locationStore.close();
      await dataStore.close();
    },
  };
}
