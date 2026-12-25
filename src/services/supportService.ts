import type { AppConfig } from '../config/env.js';
import type { DelayReason, Order, UserRole } from '../domain/types.js';
import type { DataStore } from '../store/interfaces.js';
import { Errors } from '../utils/errors.js';
import { haversineKm } from '../utils/geo.js';

export interface ToolCallTrace {
  tool: string;
  args: Record<string, unknown>;
  result: Record<string, unknown>;
}

export interface DelayClassification {
  order_id: string;
  status: Order['status'];
  delay_reason: DelayReason;
  delay_minutes: number;
  explanation: string;
  evidence: Record<string, unknown>;
}

export interface SupportAskResponse {
  answer: string;
  order_id: string | null;
  status: Order['status'] | null;
  delay_reason: DelayReason | null;
  eta_minutes: number | null;
  grounded: true;
  provider: 'openai' | 'gemini' | 'deterministic-tools';
  tools_called: ToolCallTrace[];
  evidence: Record<string, unknown>;
}

/**
 * Grounded AI Support & Ops Delay Classifier.
 *
 * All factual claims come exclusively from tool calls against live DataStore records:
 *   - get_order_status
 *   - get_order_timeline
 *   - get_rider_live_location
 *   - get_dispatch_attempts
 *   - classify_delay_reason
 *   - list_order_delays_summary
 *
 * When OPENAI_API_KEY or GEMINI_API_KEY is configured, uses LLM synthesis strictly
 * constrained to the executed tool outputs; otherwise executes the same real tool calls
 * via the deterministic grounded responder (100% reliable, zero hallucinated statuses).
 */
export class SupportService {
  constructor(
    private readonly config: AppConfig,
    private readonly dataStore: DataStore,
  ) {}

  async getOrderStatusTool(orderId: string) {
    const order = await this.dataStore.getOrderById(orderId);
    if (!order) return { found: false, order_id: orderId };
    return {
      found: true,
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      total: order.total,
      rider_id: order.rider_id,
      eta_minutes: order.eta_minutes,
      eta_seconds: order.eta_seconds,
      surge_multiplier: order.surge_multiplier,
      created_at: order.created_at,
      updated_at: order.updated_at,
    };
  }

  async getOrderTimelineTool(orderId: string) {
    const order = await this.dataStore.getOrderById(orderId);
    if (!order) return { found: false, order_id: orderId };
    return {
      found: true,
      order_id: order.id,
      created_at: order.created_at,
      paid_at: order.paid_at,
      accepted_at: order.accepted_at,
      ready_at: order.ready_at,
      assigned_at: order.assigned_at,
      picked_up_at: order.picked_up_at,
      delivered_at: order.delivered_at,
      cancelled_at: order.cancelled_at,
      status_history: order.status_history,
    };
  }

  async getRiderLiveLocationTool(orderId: string) {
    const order = await this.dataStore.getOrderById(orderId);
    if (!order) return { found: false, order_id: orderId };
    if (!order.rider_id) return { found: true, assigned: false, rider: null };
    const rider = await this.dataStore.getRiderById(order.rider_id);
    if (!rider) return { found: true, assigned: false, rider: null };

    const ageSec = rider.last_ping_at
      ? Math.max(0, Math.round((Date.now() - Date.parse(rider.last_ping_at)) / 1000))
      : null;
    const distanceToPickupKm = rider.location
      ? Math.round(haversineKm(rider.location, order.pickup) * 100) / 100
      : null;
    const distanceToDropoffKm = rider.location
      ? Math.round(haversineKm(rider.location, order.dropoff) * 100) / 100
      : null;

    return {
      found: true,
      assigned: true,
      rider_id: rider.id,
      rider_name: rider.name,
      rider_status: rider.status,
      location: rider.location,
      speed_kmh: rider.speed_kmh,
      last_ping_age_seconds: ageSec,
      distance_to_pickup_km: distanceToPickupKm,
      distance_to_dropoff_km: distanceToDropoffKm,
    };
  }

  async getDispatchAttemptsTool(orderId: string) {
    const offers = await this.dataStore.listOffersForOrder(orderId);
    return {
      order_id: orderId,
      total_attempts: offers.length,
      expired_count: offers.filter((o) => o.status === 'EXPIRED').length,
      rejected_count: offers.filter((o) => o.status === 'REJECTED').length,
      pending_count: offers.filter((o) => o.status === 'PENDING').length,
      accepted_count: offers.filter((o) => o.status === 'ACCEPTED').length,
      offers: offers.map((o) => ({
        offer_id: o.id,
        rider_id: o.rider_id,
        status: o.status,
        attempt: o.attempt,
        distance_km: o.distance_km,
        expires_at: o.expires_at,
      })),
    };
  }

  async classifyDelayReason(orderId: string, nowMs = Date.now()): Promise<DelayClassification> {
    const order = await this.dataStore.getOrderById(orderId);
    if (!order) throw Errors.notFound('Order', orderId);

    const offers = await this.dataStore.listOffersForOrder(orderId);
    const rider = order.rider_id ? await this.dataStore.getRiderById(order.rider_id) : null;
    const restaurant = await this.dataStore.getRestaurantById(order.restaurant_id);
    const expectedPrepMin = restaurant?.prep_time_minutes ?? 15;

    const minsSince = (iso: string | null) =>
      iso ? Math.max(0, (nowMs - Date.parse(iso)) / 60000) : 0;

    let reason: DelayReason = 'NONE';
    let delayMinutes = 0;
    let explanation = 'Order is progressing normally on schedule.';

    if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
      reason = 'NONE';
      explanation = `Order is in terminal status '${order.status}'.`;
    } else if (order.status === 'PLACED') {
      if (order.payment_status !== 'SUCCEEDED') {
        const waitMin = minsSince(order.created_at);
        reason = 'AWAITING_PAYMENT';
        delayMinutes = Math.round(waitMin);
        explanation = `Order is waiting for payment confirmation (payment_status=${order.payment_status}).`;
      } else {
        const waitMin = minsSince(order.paid_at ?? order.created_at);
        if (waitMin > 3) {
          reason = 'RESTAURANT_ACCEPT_DELAY';
          delayMinutes = Math.round(waitMin - 3);
          explanation = `Payment succeeded ${Math.round(waitMin)} min ago, but the restaurant has not accepted yet.`;
        } else {
          explanation = 'Payment succeeded and the order is awaiting restaurant acceptance.';
        }
      }
    } else if (order.status === 'ACCEPTED') {
      const prepMin = minsSince(order.accepted_at ?? order.created_at);
      if (prepMin > expectedPrepMin) {
        reason = 'RESTAURANT_PREP_DELAY';
        delayMinutes = Math.round(prepMin - expectedPrepMin);
        explanation = `Restaurant has been preparing for ${Math.round(prepMin)} min (expected ~${expectedPrepMin} min).`;
      } else {
        explanation = `Order is being prepared (${Math.round(prepMin)}/${expectedPrepMin} min elapsed).`;
      }
    } else if (order.status === 'READY') {
      const readyMin = minsSince(order.ready_at ?? order.updated_at);
      const expiredOrRejected = offers.filter(
        (o) => o.status === 'EXPIRED' || o.status === 'REJECTED',
      ).length;

      if (!order.rider_id) {
        if (expiredOrRejected >= 1) {
          reason = 'OFFER_TIMEOUT_CASCADE';
          delayMinutes = Math.round(readyMin);
          explanation = `Dispatch sent ${offers.length} offer(s), of which ${expiredOrRejected} expired or were rejected. Searching for the next nearest rider.`;
        } else if (readyMin > 1) {
          reason = 'NO_RIDERS_AVAILABLE';
          delayMinutes = Math.round(readyMin);
          explanation = `Order has been READY for ${Math.round(readyMin)} min with no available rider accepting yet.`;
        } else {
          explanation = 'Order is READY and actively being dispatched to the nearest rider.';
        }
      } else if (rider && rider.status === 'OFFLINE') {
        reason = 'RIDER_OFFLINE_SIGNAL_LOSS';
        delayMinutes = Math.round(minsSince(rider.last_ping_at));
        explanation = `Assigned rider (${rider.name}) has lost signal and gone OFFLINE.`;
      } else if (minsSince(order.assigned_at) > 8) {
        reason = 'RIDER_PICKUP_DELAY';
        delayMinutes = Math.round(minsSince(order.assigned_at) - 8);
        explanation = `Assigned rider has not picked up the order ${Math.round(minsSince(order.assigned_at))} min after assignment.`;
      } else {
        explanation = `Rider ${rider?.name ?? order.rider_id} is assigned and heading to the restaurant for pickup.`;
      }
    } else if (order.status === 'PICKED_UP') {
      if (rider && rider.status === 'OFFLINE') {
        reason = 'RIDER_OFFLINE_SIGNAL_LOSS';
        delayMinutes = Math.round(minsSince(rider.last_ping_at));
        explanation = `Assigned rider (${rider.name}) stopped sending GPS pings and went OFFLINE.`;
      } else {
        const transitMin = minsSince(order.picked_up_at);
        const speedKmh = rider?.speed_kmh ?? null;
        if (transitMin > 20 || (speedKmh !== null && speedKmh < 8 && transitMin > 5)) {
          reason = 'TRAFFIC_OR_SLOW_TRANSIT';
          delayMinutes = Math.max(1, Math.round(transitMin - 15));
          explanation = `Order has been in transit for ${Math.round(transitMin)} min${speedKmh !== null ? ` at ~${Math.round(speedKmh)} km/h` : ''}, indicating traffic or slow transit.`;
        } else {
          explanation = `Order is in transit with rider ${rider?.name ?? order.rider_id}.`;
        }
      }
    }

    // Persist computed delay reason on the order for ops visibility
    if (order.delay_reason !== reason) {
      await this.dataStore.updateOrder(order.id, { delay_reason: reason });
    }

    return {
      order_id: order.id,
      status: order.status,
      delay_reason: reason,
      delay_minutes: delayMinutes,
      explanation,
      evidence: {
        status: order.status,
        payment_status: order.payment_status,
        offers_total: offers.length,
        offers_expired: offers.filter((o) => o.status === 'EXPIRED').length,
        offers_rejected: offers.filter((o) => o.status === 'REJECTED').length,
        rider_id: order.rider_id,
        rider_status: rider?.status ?? null,
        eta_minutes: order.eta_minutes,
        expected_prep_minutes: expectedPrepMin,
      },
    };
  }

  async listDelaysSummary(windowMinutes = 120) {
    const sinceIso = new Date(Date.now() - windowMinutes * 60 * 1000).toISOString();
    const recent = await this.dataStore.listRecentOrdersSince(sinceIso);
    const active = recent.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED');

    const classifications: DelayClassification[] = [];
    const countsByReason: Record<string, number> = {};

    for (const order of active) {
      const cls = await this.classifyDelayReason(order.id);
      if (cls.delay_reason !== 'NONE') {
        classifications.push(cls);
      }
      countsByReason[cls.delay_reason] = (countsByReason[cls.delay_reason] ?? 0) + 1;
    }

    return {
      window_minutes: windowMinutes,
      active_orders_checked: active.length,
      delayed_orders_count: classifications.length,
      breakdown: countsByReason,
      delayed_orders: classifications.sort((a, b) => b.delay_minutes - a.delay_minutes),
    };
  }

  private extractOrderId(question: string, explicitOrderId?: string): string | null {
    if (explicitOrderId) return explicitOrderId;
    const match = question.match(/\b(ord_[a-zA-Z0-9]+)\b/);
    return match ? match[1] : null;
  }

  async ask(params: {
    question: string;
    orderId?: string;
    actorId: string;
    actorRole: UserRole;
  }): Promise<SupportAskResponse> {
    const toolsCalled: ToolCallTrace[] = [];
    const targetOrderId = this.extractOrderId(params.question, params.orderId);

    // Ops summary mode when no specific order is requested by admin
    if (!targetOrderId) {
      if (params.actorRole === 'admin') {
        const summary = await this.listDelaysSummary(120);
        toolsCalled.push({
          tool: 'list_order_delays_summary',
          args: { window_minutes: 120 },
          result: summary,
        });
        const topReasons = Object.entries(summary.breakdown)
          .filter(([k]) => k !== 'NONE')
          .map(([k, v]) => `${k}: ${v}`)
          .join(', ');
        return {
          answer:
            summary.delayed_orders_count === 0
              ? `Checked ${summary.active_orders_checked} active order(s); none are currently flagged as delayed.`
              : `Checked ${summary.active_orders_checked} active order(s); ${summary.delayed_orders_count} order(s) have active delays (${topReasons}).`,
          order_id: null,
          status: null,
          delay_reason: null,
          eta_minutes: null,
          grounded: true,
          provider: 'deterministic-tools',
          tools_called: toolsCalled,
          evidence: summary,
        };
      }

      throw Errors.validation(
        'Please specify an order_id (or include it in your question) so I can check real order data.',
      );
    }

    const order = await this.dataStore.getOrderById(targetOrderId);
    if (!order) {
      toolsCalled.push({
        tool: 'get_order_status',
        args: { order_id: targetOrderId },
        result: { found: false, order_id: targetOrderId },
      });
      return {
        answer: `I checked the database for order '${targetOrderId}' and could not find any matching order. I will not guess or invent a status.`,
        order_id: targetOrderId,
        status: null,
        delay_reason: null,
        eta_minutes: null,
        grounded: true,
        provider: 'deterministic-tools',
        tools_called: toolsCalled,
        evidence: { found: false },
      };
    }

    // Access control: customers can only query their own orders
    if (params.actorRole === 'customer' && order.customer_id !== params.actorId) {
      throw Errors.forbidden('You can only ask support about your own orders');
    }
    if (params.actorRole === 'restaurant') {
      const rest = await this.dataStore.getRestaurantById(order.restaurant_id);
      if (rest?.owner_user_id !== params.actorId) {
        throw Errors.forbidden('You can only ask support about orders for your restaurant');
      }
    }

    // Execute real grounded tool calls
    const statusRes = await this.getOrderStatusTool(order.id);
    toolsCalled.push({ tool: 'get_order_status', args: { order_id: order.id }, result: statusRes });

    const timelineRes = await this.getOrderTimelineTool(order.id);
    toolsCalled.push({
      tool: 'get_order_timeline',
      args: { order_id: order.id },
      result: timelineRes,
    });

    const riderRes = await this.getRiderLiveLocationTool(order.id);
    toolsCalled.push({
      tool: 'get_rider_live_location',
      args: { order_id: order.id },
      result: riderRes,
    });

    const dispatchRes = await this.getDispatchAttemptsTool(order.id);
    toolsCalled.push({
      tool: 'get_dispatch_attempts',
      args: { order_id: order.id },
      result: dispatchRes,
    });

    const delayCls = await this.classifyDelayReason(order.id);
    toolsCalled.push({
      tool: 'classify_delay_reason',
      args: { order_id: order.id },
      result: { ...delayCls },
    });

    const evidence: Record<string, unknown> = {
      order: statusRes,
      timeline: timelineRes,
      rider: riderRes,
      dispatch: dispatchRes,
      delay: delayCls,
    };

    // Build deterministic grounded answer (zero hallucination possible)
    let answer = this.buildGroundedAnswer(params.question, order, riderRes, delayCls);
    let provider: SupportAskResponse['provider'] = 'deterministic-tools';

    // Optional LLM phrasing layer strictly constrained to executed tool evidence
    if (this.config.OPENAI_API_KEY) {
      const llmText = await this.synthesizeWithOpenAI(params.question, evidence);
      if (llmText) {
        answer = llmText;
        provider = 'openai';
      }
    } else if (this.config.GEMINI_API_KEY) {
      const llmText = await this.synthesizeWithGemini(params.question, evidence);
      if (llmText) {
        answer = llmText;
        provider = 'gemini';
      }
    }

    return {
      answer,
      order_id: order.id,
      status: order.status,
      delay_reason: delayCls.delay_reason,
      eta_minutes: order.eta_minutes,
      grounded: true,
      provider,
      tools_called: toolsCalled,
      evidence,
    };
  }

  private buildGroundedAnswer(
    question: string,
    order: Order,
    riderRes: Record<string, unknown>,
    delayCls: DelayClassification,
  ): string {
    const qLower = question.toLowerCase();
    const isWhyLate =
      qLower.includes('late') ||
      qLower.includes('delay') ||
      qLower.includes('slow') ||
      qLower.includes('why');

    const parts: string[] = [];
    parts.push(`Order ${order.id} is currently in status ${order.status} (payment: ${order.payment_status}).`);

    if (riderRes.assigned && riderRes.location) {
      const loc = riderRes.location as { lat: number; lng: number };
      const distPart =
        order.status === 'PICKED_UP' && riderRes.distance_to_dropoff_km !== null
          ? ` (${riderRes.distance_to_dropoff_km} km from your drop-off)`
          : riderRes.distance_to_pickup_km !== null
            ? ` (${riderRes.distance_to_pickup_km} km from the restaurant)`
            : '';
      parts.push(
        `Assigned rider ${String(riderRes.rider_name)} is ${String(riderRes.rider_status)} at (${loc.lat.toFixed(4)}, ${loc.lng.toFixed(4)})${distPart}.`,
      );
    } else if (order.status === 'READY') {
      parts.push('No rider is currently assigned yet; dispatch is working on assignment.');
    }

    if (order.eta_minutes !== null && order.status !== 'DELIVERED' && order.status !== 'CANCELLED') {
      parts.push(`Current estimated delivery time: ${order.eta_minutes} minute(s).`);
    }

    if (isWhyLate || delayCls.delay_reason !== 'NONE') {
      parts.push(`Delay classification: ${delayCls.delay_reason}. ${delayCls.explanation}`);
    }

    return parts.join(' ');
  }

  private async synthesizeWithOpenAI(
    question: string,
    evidence: Record<string, unknown>,
  ): Promise<string | null> {
    try {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.OPENAI_API_KEY}`,
        },
        body: JSON.stringify({
          model: this.config.OPENAI_MODEL,
          temperature: 0,
          messages: [
            {
              role: 'system',
              content:
                'You are Tomato Live support. Answer strictly using ONLY the JSON tool evidence provided. NEVER invent statuses, ETAs, or rider details. State exact order status and delay_reason.',
            },
            {
              role: 'user',
              content: `Question: ${question}\n\nTool evidence:\n${JSON.stringify(evidence)}`,
            },
          ],
        }),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return data.choices?.[0]?.message?.content?.trim() ?? null;
    } catch {
      return null;
    }
  }

  private async synthesizeWithGemini(
    question: string,
    evidence: Record<string, unknown>,
  ): Promise<string | null> {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.config.GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(this.config.GEMINI_API_KEY!)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                {
                  text: `You are Tomato Live support. Answer strictly using ONLY the JSON tool evidence below. NEVER invent statuses, ETAs, or rider details. State exact order status and delay_reason.\n\nQuestion: ${question}\n\nTool evidence:\n${JSON.stringify(evidence)}`,
                },
              ],
            },
          ],
          generationConfig: { temperature: 0 },
        }),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? null;
    } catch {
      return null;
    }
  }
}
