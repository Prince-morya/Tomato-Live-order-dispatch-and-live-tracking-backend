import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createTomatoApp, type TomatoApp } from '../src/app.js';

const WEBHOOK_SECRET = 'test_webhook_secret_unit_123';
const BASE_LAT = 12.9716;
const BASE_LNG = 77.5946;

function signWebhookBody(rawBody: string, secret: string, timestampSec = Math.floor(Date.now() / 1000)) {
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest('hex');
  return `t=${timestampSec},v1=${sig}`;
}

async function jsonReq(
  baseUrl: string,
  path: string,
  opts: {
    method?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
    rawBody?: string;
  } = {},
) {
  const headers: Record<string, string> = {
    ...(opts.headers ?? {}),
  };
  if (opts.token) {
    headers.Authorization = `Bearer ${opts.token}`;
  }
  let bodyToSend: string | undefined;
  if (opts.rawBody !== undefined) {
    bodyToSend = opts.rawBody;
    headers['Content-Type'] = headers['Content-Type'] ?? 'application/json';
  } else if (opts.body !== undefined) {
    bodyToSend = JSON.stringify(opts.body);
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? (bodyToSend ? 'POST' : 'GET'),
    headers,
    body: bodyToSend,
  });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, text };
}

describe('Tomato Live integration suite', () => {
  let tomato: TomatoApp;
  let baseUrl: string;

  beforeEach(async () => {
    tomato = await createTomatoApp({
      PORT: '0',
      NODE_ENV: 'test',
      ENABLE_EVAL_HOOKS: 'true',
      PAYMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
      PAYMENT_WEBHOOK_TOLERANCE_SECONDS: '300',
      DISPATCH_OFFER_TIMEOUT_SECONDS: '1',
      DISPATCH_SWEEP_INTERVAL_MS: '100',
      RIDER_OFFLINE_AFTER_SECONDS: '2',
      RATE_LIMIT_ENABLED: 'false',
      SEED_DEMO_DATA: 'true',
      DEMO_PASSWORD: 'test-password-123',
      DATABASE_URL: '',
      REDIS_URL: '',
    });
    const port = await tomato.start(0);
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await tomato.stop();
  });

  async function provisionActors(riders = 3, restaurants = 1, customers = 1, capacity = 2) {
    const res = await jsonReq(baseUrl, '/api/eval/actors', {
      body: {
        riders,
        restaurants,
        customers,
        near: { lat: BASE_LAT, lng: BASE_LNG },
        rider_capacity: capacity,
      },
    });
    assert.equal(res.status, 201);
    return res.json as {
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
  }

  async function payOrder(orderId: string, amount: number, eventId = `evt_${crypto.randomUUID()}`) {
    const raw = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount },
    });
    return jsonReq(baseUrl, '/api/payments/webhook', {
      rawBody: raw,
      headers: { 'X-Signature': signWebhookBody(raw, WEBHOOK_SECRET) },
    });
  }

  it('M1: enforces auth, roles, validation, consistent error format, and OpenAPI docs', async () => {
    const docs = await fetch(`${baseUrl}/openapi.json`);
    assert.equal(docs.status, 200);
    const spec = (await docs.json()) as { openapi: string; paths: Record<string, unknown> };
    assert.equal(spec.openapi, '3.1.0');
    assert.ok('/api/orders' in spec.paths);
    assert.ok('/api/payments/webhook' in spec.paths);
    assert.ok('/api/support/ask' in spec.paths);

    // Unauthenticated request returns consistent error format
    const unauth = await jsonReq(baseUrl, '/api/orders');
    assert.equal(unauth.status, 401);
    assert.equal((unauth.json?.error as Record<string, unknown>).code, 'UNAUTHORIZED');
    assert.ok((unauth.json?.error as Record<string, unknown>).request_id);

    // Login demo admin
    const login = await jsonReq(baseUrl, '/api/auth/login', {
      body: { email: 'admin@tomato.local', password: 'test-password-123' },
    });
    assert.equal(login.status, 200);
    assert.ok(login.json?.token);

    // Customer cannot access ops metrics
    const actors = await provisionActors(1, 1, 1);
    const forbidden = await jsonReq(baseUrl, '/api/ops/metrics', {
      token: actors.customers[0].token,
    });
    assert.equal(forbidden.status, 403);
    assert.equal((forbidden.json?.error as Record<string, unknown>).code, 'FORBIDDEN');
  });

  it('M2: enforces idempotent order creation, legal state machine, and payment gating', async () => {
    const { restaurants, customers } = await provisionActors(1, 1, 1);

    // Missing Idempotency-Key rejected
    const missingKey = await jsonReq(baseUrl, '/api/orders', {
      token: customers[0].token,
      body: {
        restaurant_id: restaurants[0].id,
        items: [{ name: 'Paneer Tikka', quantity: 2, unit_price: 150 }],
      },
    });
    assert.equal(missingKey.status, 400);

    // Create order
    const payload = {
      restaurant_id: restaurants[0].id,
      items: [{ name: 'Paneer Tikka', quantity: 2, unit_price: 150 }],
      dropoff: { lat: BASE_LAT + 0.015, lng: BASE_LNG + 0.015 },
    };
    const o1 = await jsonReq(baseUrl, '/api/orders', {
      token: customers[0].token,
      headers: { 'Idempotency-Key': 'idem-key-001' },
      body: payload,
    });
    assert.equal(o1.status, 201);
    assert.equal(o1.json?.status, 'PLACED');
    assert.ok(typeof o1.json?.total === 'number');

    // Replay same Idempotency-Key returns same order
    const o2 = await jsonReq(baseUrl, '/api/orders', {
      token: customers[0].token,
      headers: { 'Idempotency-Key': 'idem-key-001' },
      body: payload,
    });
    assert.equal(o2.status, 200);
    assert.equal(o2.json?.id, o1.json?.id);
    assert.equal(o2.headers.get('idempotency-replayed'), 'true');

    // Reusing key with different payload fails with 409
    const oConflict = await jsonReq(baseUrl, '/api/orders', {
      token: customers[0].token,
      headers: { 'Idempotency-Key': 'idem-key-001' },
      body: { ...payload, items: [{ name: 'Biryani', quantity: 1, unit_price: 400 }] },
    });
    assert.equal(oConflict.status, 409);

    const orderId = String(o1.json?.id);

    // Illegal transition PLACED -> DELIVERED rejected
    const illegal = await jsonReq(baseUrl, `/api/orders/${orderId}/status`, {
      token: restaurants[0].token,
      body: { status: 'DELIVERED' },
    });
    assert.equal(illegal.status, 409);
    assert.equal((illegal.json?.error as Record<string, unknown>).code, 'INVALID_STATE_TRANSITION');

    // Cannot ACCEPT before payment succeeds
    const unpaid = await jsonReq(baseUrl, `/api/orders/${orderId}/status`, {
      token: restaurants[0].token,
      body: { status: 'ACCEPTED' },
    });
    assert.equal(unpaid.status, 409);
    assert.equal((unpaid.json?.error as Record<string, unknown>).code, 'PAYMENT_REQUIRED');

    // Pay, then accept succeeds
    const paid = await payOrder(orderId, Number(o1.json?.total));
    assert.equal(paid.status, 200);

    const accepted = await jsonReq(baseUrl, `/api/orders/${orderId}/status`, {
      token: restaurants[0].token,
      body: { status: 'ACCEPTED' },
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.json?.status, 'ACCEPTED');

    // Customer cannot cancel after READY
    const ready = await jsonReq(baseUrl, `/api/orders/${orderId}/status`, {
      token: restaurants[0].token,
      body: { status: 'READY' },
    });
    assert.equal(ready.status, 200);

    const badCancel = await jsonReq(baseUrl, `/api/orders/${orderId}/status`, {
      token: customers[0].token,
      body: { status: 'CANCELLED' },
    });
    assert.equal(badCancel.status, 403);
  });

  it('M6: rejects forged, tampered, replayed, and mismatched payment webhooks; deduplicates repeats', async () => {
    const { restaurants, customers } = await provisionActors(1, 1, 1);
    const created = await jsonReq(baseUrl, '/api/orders', {
      token: customers[0].token,
      headers: { 'Idempotency-Key': 'idem-pay-test' },
      body: { restaurant_id: restaurants[0].id, total: 250 },
    });
    const orderId = String(created.json?.id);

    const validBody = JSON.stringify({
      id: 'evt_unique_100',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 250 },
    });

    // Forged signature
    const forged = await jsonReq(baseUrl, '/api/payments/webhook', {
      rawBody: validBody,
      headers: { 'X-Signature': signWebhookBody(validBody, 'wrong_secret') },
    });
    assert.equal(forged.status, 401);

    // Replayed old timestamp
    const oldTs = Math.floor(Date.now() / 1000) - 600;
    const replayed = await jsonReq(baseUrl, '/api/payments/webhook', {
      rawBody: validBody,
      headers: { 'X-Signature': signWebhookBody(validBody, WEBHOOK_SECRET, oldTs) },
    });
    assert.equal(replayed.status, 401);

    // Tampered body
    const tamperedBody = JSON.stringify({
      id: 'evt_unique_100',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 1 },
    });
    const tampered = await jsonReq(baseUrl, '/api/payments/webhook', {
      rawBody: tamperedBody,
      headers: { 'X-Signature': signWebhookBody(validBody, WEBHOOK_SECRET) },
    });
    assert.equal(tampered.status, 401);

    // Wrong amount
    const wrongAmtBody = JSON.stringify({
      id: 'evt_wrong_amt',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 99 },
    });
    const wrongAmt = await jsonReq(baseUrl, '/api/payments/webhook', {
      rawBody: wrongAmtBody,
      headers: { 'X-Signature': signWebhookBody(wrongAmtBody, WEBHOOK_SECRET) },
    });
    assert.equal(wrongAmt.status, 409);

    // Valid webhook
    const ok1 = await jsonReq(baseUrl, '/api/payments/webhook', {
      rawBody: validBody,
      headers: { 'X-Signature': signWebhookBody(validBody, WEBHOOK_SECRET) },
    });
    assert.equal(ok1.status, 200);
    assert.equal(ok1.json?.duplicate, false);

    // Duplicate event id is acknowledged idempotently
    const ok2 = await jsonReq(baseUrl, '/api/payments/webhook', {
      rawBody: validBody,
      headers: { 'X-Signature': signWebhookBody(validBody, WEBHOOK_SECRET) },
    });
    assert.equal(ok2.status, 200);
    assert.equal(ok2.json?.duplicate, true);
  });

  it('M3: detects silent riders and marks them OFFLINE after threshold', async () => {
    const { riders } = await provisionActors(1, 0, 0);
    const riderId = riders[0].id;

    // Fresh ping keeps rider ONLINE
    const ping = await jsonReq(baseUrl, `/api/riders/${riderId}/location`, {
      token: riders[0].token,
      body: { lat: BASE_LAT, lng: BASE_LNG, speed_kmh: 25 },
    });
    assert.equal(ping.status, 200);
    assert.equal(ping.json?.status, 'ONLINE');

    // Advance sweep clock past RIDER_OFFLINE_AFTER_SECONDS (2s in test config)
    const offlined = await tomato.dispatchWorker.sweepOfflineRiders(Date.now() + 5000);
    assert.ok(offlined.includes(riderId));

    const fetched = await jsonReq(baseUrl, `/api/riders/${riderId}`, { token: riders[0].token });
    assert.equal(fetched.json?.status, 'OFFLINE');
  });

  it('M4 & G1: prevents double assignment under 25 parallel accepts and cascades after timeout', async () => {
    const { riders, restaurants, customers } = await provisionActors(2, 1, 1, 1);

    // Place rider 0 closer than rider 1
    await jsonReq(baseUrl, `/api/riders/${riders[0].id}/location`, {
      token: riders[0].token,
      body: { lat: BASE_LAT + 0.001, lng: BASE_LNG + 0.001, speed_kmh: 20 },
    });
    await jsonReq(baseUrl, `/api/riders/${riders[1].id}/location`, {
      token: riders[1].token,
      body: { lat: BASE_LAT + 0.01, lng: BASE_LNG + 0.01, speed_kmh: 20 },
    });

    const created = await jsonReq(baseUrl, '/api/orders', {
      token: customers[0].token,
      headers: { 'Idempotency-Key': 'idem-race-1' },
      body: { restaurant_id: restaurants[0].id, total: 300 },
    });
    const orderId = String(created.json?.id);
    await payOrder(orderId, 300);
    await jsonReq(baseUrl, `/api/orders/${orderId}/status`, {
      token: restaurants[0].token,
      body: { status: 'ACCEPTED' },
    });
    await jsonReq(baseUrl, `/api/orders/${orderId}/status`, {
      token: restaurants[0].token,
      body: { status: 'READY' },
    });

    await tomato.dispatchWorker.tick();

    // Nearest rider receives offer first
    const offers0 = await jsonReq(baseUrl, `/api/riders/${riders[0].id}/offers`, {
      token: riders[0].token,
    });
    const list0 = offers0.json?.offers as Array<{ offer_id: string; order_id: string }>;
    assert.equal(list0.length, 1);
    const expiredOfferId = list0[0].offer_id;

    // Wait for 1s offer timeout + sweep so it cascades to rider 1
    await new Promise((r) => setTimeout(r, 1250));
    await tomato.dispatchWorker.tick();

    // Post-timeout acceptance by rider 0 MUST be rejected (410 Gone)!
    const lateAccept = await jsonReq(
      baseUrl,
      `/api/riders/${riders[0].id}/offers/${expiredOfferId}/accept`,
      { method: 'POST', token: riders[0].token },
    );
    assert.equal(lateAccept.status, 410);
    assert.equal((lateAccept.json?.error as Record<string, unknown>).code, 'OFFER_EXPIRED');

    // Rider 1 should now have the cascaded offer
    const offers1 = await jsonReq(baseUrl, `/api/riders/${riders[1].id}/offers`, {
      token: riders[1].token,
    });
    const list1 = offers1.json?.offers as Array<{ offer_id: string; order_id: string }>;
    assert.equal(list1.length, 1);
    const validOfferId = list1[0].offer_id;

    // Fire 25 concurrent accept requests on the SAME offer -> strictly 1 succeeds!
    const race = await Promise.all(
      Array.from({ length: 25 }, () =>
        jsonReq(baseUrl, `/api/riders/${riders[1].id}/offers/${validOfferId}/accept`, {
          method: 'POST',
          token: riders[1].token,
        }),
      ),
    );
    const successes = race.filter((r) => r.status === 200);
    assert.equal(successes.length, 1, 'Expected strictly 1 winning accept under parallel race');

    const rider1Info = await jsonReq(baseUrl, `/api/riders/${riders[1].id}`, {
      token: riders[1].token,
    });
    assert.equal(rider1Info.json?.active_orders_count, 1);
  });

  it('M4 capacity: never exceeds rider capacity when accepting two offers simultaneously', async () => {
    const { riders, restaurants, customers } = await provisionActors(1, 2, 1, 1);
    const rider = riders[0];

    await jsonReq(baseUrl, `/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: { lat: BASE_LAT, lng: BASE_LNG, speed_kmh: 25 },
    });

    const createReadyOrder = async (restIdx: number, key: string) => {
      const o = await jsonReq(baseUrl, '/api/orders', {
        token: customers[0].token,
        headers: { 'Idempotency-Key': key },
        body: { restaurant_id: restaurants[restIdx].id, total: 200 },
      });
      const id = String(o.json?.id);
      await payOrder(id, 200);
      await jsonReq(baseUrl, `/api/orders/${id}/status`, {
        token: restaurants[restIdx].token,
        body: { status: 'ACCEPTED' },
      });
      await jsonReq(baseUrl, `/api/orders/${id}/status`, {
        token: restaurants[restIdx].token,
        body: { status: 'READY' },
      });
      return id;
    };

    const ordA = await createReadyOrder(0, 'idem-cap-a');
    const ordB = await createReadyOrder(1, 'idem-cap-b');
    await tomato.dispatchWorker.tick();

    const offersRes = await jsonReq(baseUrl, `/api/riders/${rider.id}/offers`, {
      token: rider.token,
    });
    const offers = offersRes.json?.offers as Array<{ offer_id: string; order_id: string }>;
    assert.equal(offers.length, 2);

    // Accept both simultaneously when capacity === 1 -> strictly 1 succeeds!
    const [resA, resB] = await Promise.all(
      offers.map((o) =>
        jsonReq(baseUrl, `/api/riders/${rider.id}/offers/${o.offer_id}/accept`, {
          method: 'POST',
          token: rider.token,
        }),
      ),
    );
    const okCount = [resA, resB].filter((r) => r.status === 200).length;
    assert.equal(okCount, 1);

    const riderState = await jsonReq(baseUrl, `/api/riders/${rider.id}`, { token: rider.token });
    assert.equal(riderState.json?.active_orders_count, 1);
    assert.ok(ordA && ordB);
  });

  it('M5 & M7: streams live SSE location/ETA updates and returns grounded AI support answers', async () => {
    const { riders, restaurants, customers } = await provisionActors(1, 1, 1, 2);
    const rider = riders[0];
    await jsonReq(baseUrl, `/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: { lat: BASE_LAT, lng: BASE_LNG, speed_kmh: 22 },
    });

    const created = await jsonReq(baseUrl, '/api/orders', {
      token: customers[0].token,
      headers: { 'Idempotency-Key': 'idem-track-1' },
      body: {
        restaurant_id: restaurants[0].id,
        total: 420,
        dropoff: { lat: BASE_LAT + 0.02, lng: BASE_LNG + 0.02 },
      },
    });
    const orderId = String(created.json?.id);
    await payOrder(orderId, 420);
    await jsonReq(baseUrl, `/api/orders/${orderId}/status`, {
      token: restaurants[0].token,
      body: { status: 'ACCEPTED' },
    });
    await jsonReq(baseUrl, `/api/orders/${orderId}/status`, {
      token: restaurants[0].token,
      body: { status: 'READY' },
    });
    await tomato.dispatchWorker.tick();

    const offers = await jsonReq(baseUrl, `/api/riders/${rider.id}/offers`, {
      token: rider.token,
    });
    const offerId = (offers.json?.offers as Array<{ offer_id: string }>)[0].offer_id;
    const accRes = await jsonReq(baseUrl, `/api/riders/${rider.id}/offers/${offerId}/accept`, {
      method: 'POST',
      token: rider.token,
    });
    assert.equal(accRes.status, 200);

    // Open SSE stream
    const abort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { Authorization: `Bearer ${customers[0].token}` },
      signal: abort.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);

    // Trigger rider ping -> should emit rider.location and eta.updated events
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let collected = '';

    const readPromise = (async () => {
      while (!collected.includes('event: rider.location')) {
        const { value, done } = await reader.read();
        if (done) break;
        collected += decoder.decode(value, { stream: true });
      }
    })();

    await jsonReq(baseUrl, `/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: { lat: BASE_LAT + 0.005, lng: BASE_LNG + 0.005, speed_kmh: 30 },
    });

    await readPromise;
    abort.abort();
    assert.ok(collected.includes('event: snapshot'));
    assert.ok(collected.includes('event: rider.location'));

    // Grounded AI Support check
    const ask = await jsonReq(baseUrl, '/api/support/ask', {
      token: customers[0].token,
      body: { order_id: orderId, question: 'Where is my order and why is it late?' },
    });
    assert.equal(ask.status, 200);
    assert.equal(ask.json?.grounded, true);
    assert.equal(ask.json?.status, 'READY');
    const tools = (ask.json?.tools_called as Array<{ tool: string }>).map((t) => t.tool);
    assert.ok(tools.includes('get_order_status'));
    assert.ok(tools.includes('classify_delay_reason'));

    // Non-existent order -> never invents status
    const missing = await jsonReq(baseUrl, '/api/support/ask', {
      token: customers[0].token,
      body: { order_id: 'ord_does_not_exist', question: 'Where is my order?' },
    });
    assert.equal(missing.status, 200);
    assert.equal(missing.json?.status, null);
  });

  it('Bonus: supports route batching 2 orders onto 1 rider and enforces rate limiting', async () => {
    const { riders, restaurants, customers } = await provisionActors(1, 1, 1, 2);
    const rider = riders[0];
    await jsonReq(baseUrl, `/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: { lat: BASE_LAT, lng: BASE_LNG, speed_kmh: 25 },
    });

    // Order 1
    const o1 = await jsonReq(baseUrl, '/api/orders', {
      token: customers[0].token,
      headers: { 'Idempotency-Key': 'idem-batch-1' },
      body: {
        restaurant_id: restaurants[0].id,
        total: 250,
        dropoff: { lat: BASE_LAT + 0.02, lng: BASE_LNG + 0.01 },
      },
    });
    const id1 = String(o1.json?.id);
    await payOrder(id1, 250);
    await jsonReq(baseUrl, `/api/orders/${id1}/status`, {
      token: restaurants[0].token,
      body: { status: 'ACCEPTED' },
    });
    await jsonReq(baseUrl, `/api/orders/${id1}/status`, {
      token: restaurants[0].token,
      body: { status: 'READY' },
    });
    await tomato.dispatchWorker.tick();
    const off1 = (
      (await jsonReq(baseUrl, `/api/riders/${rider.id}/offers`, { token: rider.token })).json
        ?.offers as Array<{ offer_id: string }>
    )[0];
    await jsonReq(baseUrl, `/api/riders/${rider.id}/offers/${off1.offer_id}/accept`, {
      method: 'POST',
      token: rider.token,
    });

    // Order 2 along same route from same restaurant -> should batch!
    const o2 = await jsonReq(baseUrl, '/api/orders', {
      token: customers[0].token,
      headers: { 'Idempotency-Key': 'idem-batch-2' },
      body: {
        restaurant_id: restaurants[0].id,
        total: 280,
        dropoff: { lat: BASE_LAT + 0.022, lng: BASE_LNG + 0.011 },
      },
    });
    const id2 = String(o2.json?.id);
    await payOrder(id2, 280);
    await jsonReq(baseUrl, `/api/orders/${id2}/status`, {
      token: restaurants[0].token,
      body: { status: 'ACCEPTED' },
    });
    await jsonReq(baseUrl, `/api/orders/${id2}/status`, {
      token: restaurants[0].token,
      body: { status: 'READY' },
    });
    await tomato.dispatchWorker.tick();

    const off2List = (
      await jsonReq(baseUrl, `/api/riders/${rider.id}/offers`, { token: rider.token })
    ).json?.offers as Array<{ offer_id: string; batch_with_order_id: string | null }>;
    assert.equal(off2List.length, 1);
    assert.equal(off2List[0].batch_with_order_id, id1);

    const acc2 = await jsonReq(
      baseUrl,
      `/api/riders/${rider.id}/offers/${off2List[0].offer_id}/accept`,
      { method: 'POST', token: rider.token },
    );
    assert.equal(acc2.status, 200);
    assert.equal(acc2.json?.rider_active_orders_count, 2);

    // Rate limiter test via direct check
    const r1 = await tomato.rateLimiter.check('test-rl', 2, 60);
    const r2 = await tomato.rateLimiter.check('test-rl', 2, 60);
    const r3 = await tomato.rateLimiter.check('test-rl', 2, 60);
    assert.equal(r1.allowed, true);
    assert.equal(r2.allowed, true);
    assert.equal(r3.allowed, false);
  });
});
