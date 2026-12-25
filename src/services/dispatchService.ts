import type { AppConfig } from '../config/env.js';
import type { DispatchJob, DispatchOffer, Order, Rider } from '../domain/types.js';
import type { DataStore, LocationStore } from '../store/interfaces.js';
import type { DispatchQueue } from '../workers/dispatchQueue.js';
import type { RealtimeGateway } from '../realtime/gateway.js';
import { estimateEtaSeconds, genId, haversineKm, roundMoney } from '../utils/geo.js';
import { Errors } from '../utils/errors.js';

/**
 * Async Dispatch Worker:
 * - Never runs inside HTTP request handlers; triggered strictly via DispatchQueue.
 * - Offers READY order to the nearest eligible ONLINE rider within expanding radius.
 * - Supports route batching (2 orders on one route to one rider when detour ratio <= configured threshold).
 * - Surge-aware prioritization & faster radius expansion during peak demand.
 * - Sweeps expired offers (30s timeout) and cascades to the next rider automatically.
 * - Sweeps silent riders (>60s without ping) to OFFLINE automatically.
 */
export class DispatchWorker {
  private timer: NodeJS.Timeout | null = null;
  private activeTick: Promise<void> | null = null;
  private needsAnotherPass = false;
  private offlineSweepLastMs = 0;

  constructor(
    private readonly config: AppConfig,
    private readonly dataStore: DataStore,
    private readonly locationStore: LocationStore,
    private readonly queue: DispatchQueue,
    private readonly realtime: RealtimeGateway,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.config.DISPATCH_SWEEP_INTERVAL_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async enqueueOrderDispatch(order: Order): Promise<DispatchJob> {
    const now = Date.now();
    const job: DispatchJob = {
      id: genId('job'),
      order_id: order.id,
      attempt: 1,
      radius_km: this.config.DISPATCH_INITIAL_RADIUS_KM,
      excluded_rider_ids: [],
      priority: order.surge_multiplier >= 1.3 ? 10 : 1,
      enqueued_at: now,
      run_at: now,
    };
    await this.queue.enqueue(job);
    // Schedule an immediate non-blocking turn so dispatch latency is sub-50ms
    setImmediate(() => {
      void this.tick();
    });
    return job;
  }

  /** Public tick entry point (also directly callable in deterministic tests). */
  async tick(nowMs?: number): Promise<void> {
    if (this.activeTick) {
      this.needsAnotherPass = true;
      await this.activeTick;
      return;
    }

    const run = async () => {
      do {
        this.needsAnotherPass = false;
        const ts = nowMs ?? Date.now();
        try {
          // 1. Offline rider sweep every 5s
          if (ts - this.offlineSweepLastMs >= 5000) {
            this.offlineSweepLastMs = ts;
            await this.sweepOfflineRiders(ts);
          }

          // 2. Expire timed-out pending offers (30s) and re-enqueue next candidate
          await this.sweepExpiredOffers(ts);

          // 3. Process ready dispatch jobs from the queue
          let jobs = await this.queue.dequeueReady(ts, 50);
          while (jobs.length > 0) {
            for (const job of jobs) {
              await this.processJob(job, ts);
            }
            jobs = await this.queue.dequeueReady(ts, 50);
          }
        } catch (err) {
          console.error('[dispatch] worker tick error:', err);
        }
      } while (this.needsAnotherPass);
    };

    this.activeTick = run().finally(() => {
      this.activeTick = null;
    });
    await this.activeTick;
  }

  async sweepOfflineRiders(nowMs = Date.now()): Promise<string[]> {
    const staleIds = await this.locationStore.getStaleRiderIds(
      this.config.RIDER_OFFLINE_AFTER_SECONDS,
      nowMs,
    );
    const offlined: string[] = [];
    for (const riderId of staleIds) {
      const rider = await this.dataStore.getRiderById(riderId);
      if (rider && rider.status === 'ONLINE') {
        await this.dataStore.updateRider(riderId, { status: 'OFFLINE' });
        offlined.push(riderId);
      }
    }
    return offlined;
  }

  async sweepExpiredOffers(nowMs = Date.now()): Promise<number> {
    const expired = await this.dataStore.listExpiredPendingOffers(nowMs);
    if (expired.length === 0) return 0;

    const nowIso = new Date(nowMs).toISOString();
    let count = 0;

    for (const offer of expired) {
      const updated = await this.dataStore.updateOffer(offer.id, {
        status: 'EXPIRED',
        responded_at: nowIso,
      });
      if (!updated) continue;
      count += 1;
      this.dataStore.recordMetric('offers_expired');

      const order = await this.dataStore.getOrderById(offer.order_id);
      if (!order || order.status !== 'READY' || order.rider_id !== null) continue;

      this.realtime.publish({
        type: 'dispatch.offer_expired',
        order_id: order.id,
        timestamp: nowIso,
        data: { offer_id: offer.id, rider_id: offer.rider_id, attempt: offer.attempt },
      });

      await this.scheduleNextAttempt(order, offer.attempt + 1, nowMs);
    }

    return count;
  }

  async scheduleNextAttempt(order: Order, nextAttempt: number, nowMs = Date.now()): Promise<void> {
    if (nextAttempt > this.config.DISPATCH_MAX_ATTEMPTS) {
      this.realtime.publish({
        type: 'dispatch.no_riders',
        order_id: order.id,
        timestamp: new Date(nowMs).toISOString(),
        data: { reason: 'MAX_ATTEMPTS_REACHED', attempts: nextAttempt - 1 },
      });
      return;
    }

    const existingOffers = await this.dataStore.listOffersForOrder(order.id);
    const excluded = [...new Set(existingOffers.map((o) => o.rider_id))];

    // Surge-aware radius expansion: expand faster during surge so orders aren't stranded
    const surgeStepBoost = order.surge_multiplier > 1.25 ? 1.5 : 1.0;
    const radius = Math.min(
      this.config.DISPATCH_MAX_RADIUS_KM,
      this.config.DISPATCH_INITIAL_RADIUS_KM +
        (nextAttempt - 1) * this.config.DISPATCH_RADIUS_STEP_KM * surgeStepBoost,
    );

    await this.queue.enqueue({
      id: genId('job'),
      order_id: order.id,
      attempt: nextAttempt,
      radius_km: radius,
      excluded_rider_ids: excluded,
      priority: order.surge_multiplier >= 1.3 ? 10 : 1,
      enqueued_at: nowMs,
      run_at: nowMs,
    });
  }

  private async processJob(job: DispatchJob, nowMs: number): Promise<void> {
    const order = await this.dataStore.getOrderById(job.order_id);
    if (!order || order.status !== 'READY' || order.rider_id !== null) {
      return;
    }

    // Do not create duplicate concurrent pending offers for the same order
    const existingOffers = await this.dataStore.listOffersForOrder(order.id);
    const hasActivePending = existingOffers.some(
      (o) => o.status === 'PENDING' && Date.parse(o.expires_at) > nowMs,
    );
    if (hasActivePending) {
      return;
    }

    const excluded = new Set([
      ...job.excluded_rider_ids,
      ...existingOffers.map((o) => o.rider_id),
    ]);

    const nearby = await this.locationStore.findNearby(
      order.pickup,
      job.radius_km,
      this.config.RIDER_OFFLINE_AFTER_SECONDS,
      nowMs,
    );

    // Filter eligible candidates and score them (distance + surge + route batching bonus)
    let bestCandidate: {
      rider: Rider;
      distance_km: number;
      score: number;
      batch_with_order_id: string | null;
    } | null = null;

    for (const { rider, distance_km } of nearby) {
      if (excluded.has(rider.id)) continue;
      if (rider.status !== 'ONLINE') continue;
      if (rider.active_orders_count >= rider.capacity) continue;

      let score = distance_km;
      let batchWithOrderId: string | null = null;

      if (rider.active_orders_count === 1 && rider.capacity >= 2) {
        const batchCheck = await this.evaluateRouteBatching(rider, order);
        if (!batchCheck.eligible) continue;
        batchWithOrderId = batchCheck.existingOrderId;
        // Prefer batching when detour is tiny!
        score = distance_km * 0.85;
      } else if (rider.active_orders_count > 1) {
        // Cap batching at 2 orders on one route for food freshness
        continue;
      }

      if (!bestCandidate || score < bestCandidate.score) {
        bestCandidate = { rider, distance_km, score, batch_with_order_id: batchWithOrderId };
      }
    }

    if (!bestCandidate) {
      // Expand radius and retry after a short backoff
      if (job.radius_km < this.config.DISPATCH_MAX_RADIUS_KM) {
        const surgeStepBoost = order.surge_multiplier > 1.25 ? 1.5 : 1.0;
        const nextRadius = Math.min(
          this.config.DISPATCH_MAX_RADIUS_KM,
          job.radius_km + this.config.DISPATCH_RADIUS_STEP_KM * surgeStepBoost,
        );
        await this.queue.enqueue({
          ...job,
          id: genId('job'),
          radius_km: nextRadius,
          run_at: nowMs + 250,
        });
        return;
      }

      // Also retry once with previously expired riders cleared if under max attempts? No, emit no_riders
      this.realtime.publish({
        type: 'dispatch.no_riders',
        order_id: order.id,
        timestamp: new Date(nowMs).toISOString(),
        data: { radius_km: job.radius_km, attempt: job.attempt },
      });

      // Retry gently after 3 seconds in case a rider comes online/free
      if (job.attempt < this.config.DISPATCH_MAX_ATTEMPTS) {
        await this.queue.enqueue({
          id: genId('job'),
          order_id: order.id,
          attempt: job.attempt + 1,
          radius_km: this.config.DISPATCH_MAX_RADIUS_KM,
          excluded_rider_ids: [],
          priority: job.priority,
          enqueued_at: nowMs,
          run_at: nowMs + 3000,
        });
      }
      return;
    }

    const nowIso = new Date(nowMs).toISOString();
    const expiresAtIso = new Date(
      nowMs + this.config.DISPATCH_OFFER_TIMEOUT_SECONDS * 1000,
    ).toISOString();

    const offer: DispatchOffer = {
      id: genId('off'),
      order_id: order.id,
      rider_id: bestCandidate.rider.id,
      status: 'PENDING',
      attempt: job.attempt,
      distance_km: roundMoney(bestCandidate.distance_km),
      score: roundMoney(bestCandidate.score),
      batch_with_order_id: bestCandidate.batch_with_order_id,
      surge_multiplier: order.surge_multiplier,
      created_at: nowIso,
      expires_at: expiresAtIso,
      responded_at: null,
    };

    await this.dataStore.createOffer(offer);
    if (order.ready_at) {
      this.dataStore.recordDispatchLatency(Math.max(0, nowMs - Date.parse(order.ready_at)));
    }

    this.realtime.publish({
      type: 'dispatch.offer_created',
      order_id: order.id,
      timestamp: nowIso,
      data: {
        offer_id: offer.id,
        rider_id: offer.rider_id,
        distance_km: offer.distance_km,
        expires_at: offer.expires_at,
        attempt: offer.attempt,
        batch_with_order_id: offer.batch_with_order_id,
      },
    });
  }

  /**
   * Bonus: Route batching eligibility check.
   * Allows pairing a 2nd order onto a rider if:
   * - Pickup is close to the active order's pickup (<= BATCH_MAX_PICKUP_DISTANCE_KM)
   * - Combined route detour ratio <= BATCH_MAX_DETOUR_RATIO (1.35x)
   */
  private async evaluateRouteBatching(
    rider: Rider,
    candidateOrder: Order,
  ): Promise<{ eligible: boolean; existingOrderId: string | null }> {
    const activeOrders = await this.dataStore.listActiveOrdersForRider(rider.id);
    if (activeOrders.length !== 1) return { eligible: false, existingOrderId: null };

    const existing = activeOrders[0];
    const pickupGapKm = haversineKm(existing.pickup, candidateOrder.pickup);
    if (pickupGapKm > this.config.BATCH_MAX_PICKUP_DISTANCE_KM) {
      return { eligible: false, existingOrderId: null };
    }

    const soloA = haversineKm(existing.pickup, existing.dropoff);
    const soloB = haversineKm(candidateOrder.pickup, candidateOrder.dropoff);
    const dropoffGapKm = haversineKm(existing.dropoff, candidateOrder.dropoff);

    // Approximate batched route: pickupA -> pickupB -> nearest dropoff -> second dropoff
    const batchedDist = pickupGapKm + Math.min(soloA, soloB) + dropoffGapKm;
    const directSum = Math.max(0.5, soloA + soloB);
    const detourRatio = batchedDist / directSum;

    if (detourRatio <= this.config.BATCH_MAX_DETOUR_RATIO) {
      return { eligible: true, existingOrderId: existing.id };
    }
    return { eligible: false, existingOrderId: null };
  }

  async acceptOffer(riderId: string, offerId: string) {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const previewOffer = await this.dataStore.getOfferById(offerId);
    if (!previewOffer) {
      throw Errors.notFound('Offer', offerId);
    }
    const previewOrder = await this.dataStore.getOrderById(previewOffer.order_id);
    const previewRider = await this.dataStore.getRiderById(riderId);

    const etaSeconds = previewOrder
      ? estimateEtaSeconds({
          orderStatus: 'READY',
          pickup: previewOrder.pickup,
          dropoff: previewOrder.dropoff,
          riderLocation: previewRider?.location ?? null,
          riderSpeedKmh: previewRider?.speed_kmh ?? null,
        })
      : 600;

    const batchGroupId = previewOffer.batch_with_order_id
      ? `batch_${previewOffer.batch_with_order_id}`
      : null;

    const result = await this.dataStore.atomicAcceptOffer({
      offerId,
      riderId,
      nowIso,
      nowMs,
      etaSeconds,
      batchGroupId,
    });

    if (!result.ok) {
      switch (result.reason) {
        case 'OFFER_NOT_FOUND':
          throw Errors.notFound('Offer', offerId);
        case 'WRONG_RIDER':
          throw Errors.forbidden('This offer belongs to another rider');
        case 'OFFER_EXPIRED': {
          // Ensure redispatch moves quickly if order is still unassigned
          if (previewOrder && previewOrder.status === 'READY' && previewOrder.rider_id === null) {
            await this.scheduleNextAttempt(previewOrder, previewOffer.attempt + 1, nowMs);
            setImmediate(() => void this.tick());
          }
          throw Errors.gone('OFFER_EXPIRED', 'Offer has expired after the 30-second window');
        }
        case 'ORDER_ALREADY_ASSIGNED':
          throw Errors.conflict('ORDER_ALREADY_ASSIGNED', 'Order has already been assigned to another rider');
        case 'RIDER_AT_CAPACITY':
          throw Errors.conflict('RIDER_AT_CAPACITY', 'Rider has reached maximum concurrent order capacity');
        case 'RIDER_OFFLINE':
          throw Errors.conflict('RIDER_OFFLINE', 'Rider must be ONLINE to accept offers');
        case 'ORDER_NOT_READY':
          throw Errors.conflict('ORDER_NOT_READY', 'Order is no longer READY for dispatch');
        case 'OFFER_NOT_PENDING':
          throw Errors.conflict('OFFER_NOT_PENDING', 'Offer is no longer pending');
        default:
          throw Errors.conflict('ACCEPT_FAILED', 'Unable to accept offer');
      }
    }

    // Publish assignment + ETA events to live tracking subscribers
    this.realtime.publish({
      type: 'order.assigned',
      order_id: result.order.id,
      timestamp: nowIso,
      data: {
        rider_id: result.rider.id,
        rider_name: result.rider.name,
        rider_location: result.rider.location,
        offer_id: result.offer.id,
        batch_group_id: result.order.batch_group_id,
        eta_seconds: result.order.eta_seconds,
        eta_minutes: result.order.eta_minutes,
      },
    });

    this.realtime.publish({
      type: 'eta.updated',
      order_id: result.order.id,
      timestamp: nowIso,
      data: {
        eta_seconds: result.order.eta_seconds,
        eta_minutes: result.order.eta_minutes,
      },
    });

    return result;
  }

  async rejectOffer(riderId: string, offerId: string) {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const offer = await this.dataStore.getOfferById(offerId);
    if (!offer) throw Errors.notFound('Offer', offerId);
    if (offer.rider_id !== riderId) throw Errors.forbidden('This offer belongs to another rider');
    if (offer.status !== 'PENDING') {
      throw Errors.conflict('OFFER_NOT_PENDING', `Offer is already '${offer.status}'`);
    }

    const updated = await this.dataStore.updateOffer(offerId, {
      status: 'REJECTED',
      responded_at: nowIso,
    });
    this.dataStore.recordMetric('offers_rejected');

    const order = await this.dataStore.getOrderById(offer.order_id);
    if (order && order.status === 'READY' && order.rider_id === null) {
      await this.scheduleNextAttempt(order, offer.attempt + 1, nowMs);
      setImmediate(() => void this.tick());
    }

    return updated;
  }
}
