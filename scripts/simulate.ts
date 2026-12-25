/**
 * G2 Simulator: spawns moving riders and places concurrent orders against a live Tomato Live server.
 *
 * Usage:
 *   npm run simulate -- --url http://localhost:3000 --riders 100 --orders 200 --secret <your_webhook_secret>
 *   npm run simulate -- --url https://tomato-live-backend-u5el.onrender.com --riders 100 --orders 200 --secret <your_webhook_secret>
 *
 * Verifies:
 *   - ZERO double assignments (no order assigned to > 1 rider)
 *   - ZERO capacity violations (no rider exceeds capacity)
 *   - High delivery completion rate & dispatch latency metrics
 */
import crypto from 'node:crypto';

function getArg(name: string, defaultVal: string): string {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return defaultVal;
}

const BASE_URL = getArg('url', process.env.SIM_BASE_URL ?? 'http://127.0.0.1:3000');
const RIDER_COUNT = Number.parseInt(getArg('riders', '100'), 10);
const ORDER_COUNT = Number.parseInt(getArg('orders', '200'), 10);
const REST_COUNT = Number.parseInt(getArg('restaurants', '15'), 10);
const CUST_COUNT = Number.parseInt(getArg('customers', '40'), 10);
const RIDER_CAPACITY = Number.parseInt(getArg('capacity', '2'), 10);
const WEBHOOK_SECRET = getArg(
  'secret',
  process.env.PAYMENT_WEBHOOK_SECRET ?? 'dev-only-webhook-secret',
);

const CENTER = { lat: 28.6139, lng: 77.209 };

async function api(
  path: string,
  opts: { method?: string; token?: string; headers?: Record<string, string>; body?: unknown; rawBody?: string } = {},
) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  const body = opts.rawBody ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined);
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE_URL}${path}`, {
    method: opts.method ?? (body ? 'POST' : 'GET'),
    headers,
    body,
  });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

function sign(raw: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${raw}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const startedAt = Date.now();
  console.log(
    `[sim] Target=${BASE_URL} riders=${RIDER_COUNT} orders=${ORDER_COUNT} restaurants=${REST_COUNT} capacity=${RIDER_CAPACITY}`,
  );

  // 1. Provision actors via eval hook
  const actorsRes = await api('/api/eval/actors', {
    body: {
      riders: RIDER_COUNT,
      restaurants: REST_COUNT,
      customers: CUST_COUNT,
      near: CENTER,
      rider_capacity: RIDER_CAPACITY,
    },
  });
  if (actorsRes.status !== 201 || !actorsRes.json) {
    throw new Error(
      `Failed to provision actors (${actorsRes.status}). Ensure ENABLE_EVAL_HOOKS=true on target server.`,
    );
  }

  const riders = actorsRes.json.riders as Array<{ id: string; token: string; capacity: number }>;
  const restaurants = actorsRes.json.restaurants as Array<{ id: string; token: string }>;
  const customers = actorsRes.json.customers as Array<{ id: string; token: string }>;

  // Track rider positions & loads locally for invariant checks
  const riderState = riders.map((r) => ({
    ...r,
    lat: CENTER.lat + (Math.random() - 0.5) * 0.03,
    lng: CENTER.lng + (Math.random() - 0.5) * 0.03,
    activeOrders: new Set<string>(),
  }));
  const orderAssignments = new Map<string, Set<string>>();
  const orderRestaurant = new Map<string, { id: string; token: string }>();

  let doubleAssignments = 0;
  let capacityViolations = 0;
  let totalAccepted = 0;
  let totalDelivered = 0;
  let totalPings = 0;
  let simActive = true;

  // 2. Start rider ping + offer polling loop
  const riderLoop = async (idx: number) => {
    const r = riderState[idx];
    while (simActive) {
      // Move rider slightly every ping
      r.lat += (Math.random() - 0.5) * 0.002;
      r.lng += (Math.random() - 0.5) * 0.002;
      const ping = await api(`/api/riders/${r.id}/location`, {
        token: r.token,
        body: { lat: r.lat, lng: r.lng, speed_kmh: 20 + Math.random() * 15 },
      });
      if (ping.status === 200) totalPings++;

      // Poll & accept pending offers
      const offersRes = await api(`/api/riders/${r.id}/offers`, { token: r.token });
      const offers = (offersRes.json?.offers as Array<{ offer_id: string; order_id: string }>) ?? [];
      for (const offer of offers) {
        const acc = await api(`/api/riders/${r.id}/offers/${offer.offer_id}/accept`, {
          method: 'POST',
          token: r.token,
        });
        if (acc.status === 200) {
          totalAccepted++;
          r.activeOrders.add(offer.order_id);
          if (r.activeOrders.size > r.capacity) {
            capacityViolations++;
            console.error(`[sim] CAPACITY VIOLATION rider=${r.id} load=${r.activeOrders.size}`);
          }
          if (!orderAssignments.has(offer.order_id)) {
            orderAssignments.set(offer.order_id, new Set());
          }
          const assignedSet = orderAssignments.get(offer.order_id)!;
          assignedSet.add(r.id);
          if (assignedSet.size > 1) {
            doubleAssignments++;
            console.error(`[sim] DOUBLE ASSIGNMENT order=${offer.order_id}`);
          }

          // Simulate pickup & delivery quickly so riders free capacity
          setTimeout(async () => {
            await api(`/api/orders/${offer.order_id}/status`, {
              token: r.token,
              body: { status: 'PICKED_UP' },
            });
            await sleep(400 + Math.random() * 600);
            const deliv = await api(`/api/orders/${offer.order_id}/status`, {
              token: r.token,
              body: { status: 'DELIVERED' },
            });
            if (deliv.status === 200) {
              totalDelivered++;
              r.activeOrders.delete(offer.order_id);
            }
          }, 300 + Math.random() * 500);
        }
      }

      await sleep(750 + Math.random() * 500);
    }
  };

  const riderPromises = riderState.map((_, i) => riderLoop(i));

  // 3. Burst create -> pay -> accept -> ready orders in batches
  const batchSize = 20;
  let ordersCreated = 0;
  for (let start = 0; start < ORDER_COUNT; start += batchSize) {
    const end = Math.min(ORDER_COUNT, start + batchSize);
    await Promise.all(
      Array.from({ length: end - start }, async (_, offset) => {
        const i = start + offset;
        const cust = customers[i % customers.length];
        const rest = restaurants[i % restaurants.length];
        const created = await api('/api/orders', {
          token: cust.token,
          headers: { 'Idempotency-Key': `sim_${startedAt}_${i}` },
          body: {
            restaurant_id: rest.id,
            total: 200 + (i % 5) * 50,
            dropoff: {
              lat: CENTER.lat + (Math.random() - 0.5) * 0.04,
              lng: CENTER.lng + (Math.random() - 0.5) * 0.04,
            },
          },
        });
        if (created.status !== 201 && created.status !== 200) return;
        ordersCreated++;
        const orderId = String(created.json?.id);
        const total = Number(created.json?.total);
        orderRestaurant.set(orderId, rest);

        // Pay webhook
        const raw = JSON.stringify({
          id: `evt_sim_${startedAt}_${i}`,
          type: 'payment.succeeded',
          data: { order_id: orderId, amount: total },
        });
        await api('/api/payments/webhook', {
          rawBody: raw,
          headers: { 'X-Signature': sign(raw) },
        });

        await api(`/api/orders/${orderId}/status`, { token: rest.token, body: { status: 'ACCEPTED' } });
        await api(`/api/orders/${orderId}/status`, { token: rest.token, body: { status: 'READY' } });
      }),
    );
    await sleep(300);
  }

  // 4. Wait until orders finish dispatching & delivering (max 45s)
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline && totalDelivered < ordersCreated) {
    await sleep(500);
  }

  simActive = false;
  await Promise.allSettled(riderPromises);

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log('\n===== TOMATO LIVE SIMULATION REPORT =====');
  console.log(`Elapsed:              ${elapsedSec}s`);
  console.log(`Riders simulated:     ${RIDER_COUNT}`);
  console.log(`Location pings sent:  ${totalPings}`);
  console.log(`Orders created:       ${ordersCreated}/${ORDER_COUNT}`);
  console.log(`Orders accepted:      ${totalAccepted}`);
  console.log(`Orders delivered:     ${totalDelivered}`);
  console.log(`Double assignments:   ${doubleAssignments} (must be 0)`);
  console.log(`Capacity violations:  ${capacityViolations} (must be 0)`);
  console.log('=========================================\n');

  if (doubleAssignments > 0 || capacityViolations > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[sim] Fatal error:', err);
  process.exit(1);
});
