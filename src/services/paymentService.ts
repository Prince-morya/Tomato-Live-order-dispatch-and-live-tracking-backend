import crypto from 'node:crypto';
import type { AppConfig } from '../config/env.js';
import type { DataStore } from '../store/interfaces.js';
import type { RealtimeGateway } from '../realtime/gateway.js';
import { paymentWebhookSchema } from '../domain/schemas.js';
import { Errors } from '../utils/errors.js';
import { sha256Hex } from '../utils/geo.js';

/**
 * Verifies Stripe-style HMAC-SHA256 webhook signature header:
 *   X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 */
export function verifyWebhookSignature(params: {
  rawBody: Buffer;
  signatureHeader: string | undefined;
  secret: string;
  toleranceSeconds: number;
  nowUnixSeconds?: number;
}): { timestamp: number; signature: string } {
  const { rawBody, signatureHeader, secret, toleranceSeconds } = params;
  const nowSec = params.nowUnixSeconds ?? Math.floor(Date.now() / 1000);

  if (!signatureHeader) {
    throw Errors.unauthorized('Missing X-Signature header');
  }

  const parts = signatureHeader.split(',').map((p) => p.trim());
  let timestampStr: string | null = null;
  let v1Sig: string | null = null;

  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === 't') timestampStr = val;
    if (key === 'v1') v1Sig = val;
  }

  if (!timestampStr || !v1Sig || !/^\d+$/.test(timestampStr) || !/^[0-9a-fA-F]{64}$/.test(v1Sig)) {
    throw Errors.unauthorized('Malformed X-Signature header');
  }

  const timestamp = Number.parseInt(timestampStr, 10);
  if (Math.abs(nowSec - timestamp) > toleranceSeconds) {
    throw Errors.unauthorized('Webhook signature timestamp outside tolerance window (replay rejected)');
  }

  const signedPayload = `${timestampStr}.${rawBody.toString('utf8')}`;
  const expectedHex = crypto.createHmac('sha256', secret).update(signedPayload).digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const actualBuf = Buffer.from(v1Sig, 'hex');

  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    throw Errors.unauthorized('Invalid webhook signature');
  }

  return { timestamp, signature: v1Sig };
}

export class PaymentService {
  constructor(
    private readonly config: AppConfig,
    private readonly dataStore: DataStore,
    private readonly realtime: RealtimeGateway,
  ) {}

  async processWebhook(rawBody: Buffer, signatureHeader: string | undefined) {
    try {
      verifyWebhookSignature({
        rawBody,
        signatureHeader,
        secret: this.config.PAYMENT_WEBHOOK_SECRET,
        toleranceSeconds: this.config.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
      });
    } catch (err) {
      this.dataStore.recordMetric('payment_webhooks_rejected');
      throw err;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody.toString('utf8'));
    } catch {
      this.dataStore.recordMetric('payment_webhooks_rejected');
      throw Errors.validation('Webhook body must be valid JSON');
    }

    const parsed = paymentWebhookSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.dataStore.recordMetric('payment_webhooks_rejected');
      throw Errors.validation('Invalid webhook payload', { issues: parsed.error.flatten() });
    }

    const event = parsed.data;
    const existing = await this.dataStore.getPaymentEventById(event.id);
    if (existing) {
      this.dataStore.recordMetric('payment_webhooks_duplicate');
      return { received: true, duplicate: true, event_id: event.id, order_id: event.data.order_id };
    }

    const order = await this.dataStore.getOrderById(event.data.order_id);
    if (!order) {
      this.dataStore.recordMetric('payment_webhooks_rejected');
      throw Errors.notFound('Order', event.data.order_id);
    }

    const nowIso = new Date().toISOString();

    if (event.type === 'payment.succeeded') {
      if (Math.abs(event.data.amount - order.total) > 0.01) {
        this.dataStore.recordMetric('payment_webhooks_rejected');
        throw Errors.conflict(
          'PAYMENT_AMOUNT_MISMATCH',
          `Payment amount (${event.data.amount}) does not match order total (${order.total})`,
          { expected: order.total, received: event.data.amount },
        );
      }

      const inserted = await this.dataStore.savePaymentEvent({
        id: event.id,
        type: event.type,
        order_id: order.id,
        amount: event.data.amount,
        raw_body_hash: sha256Hex(rawBody),
        processed_at: nowIso,
      });

      if (!inserted) {
        this.dataStore.recordMetric('payment_webhooks_duplicate');
        return { received: true, duplicate: true, event_id: event.id, order_id: order.id };
      }

      const updatedOrder = await this.dataStore.updateOrder(order.id, {
        payment_status: 'SUCCEEDED',
        payment_event_id: event.id,
        paid_at: nowIso,
        updated_at: nowIso,
      });

      this.dataStore.recordMetric('payment_webhooks_processed');
      this.realtime.publish({
        type: 'order.payment',
        order_id: order.id,
        timestamp: nowIso,
        data: {
          payment_status: 'SUCCEEDED',
          payment_event_id: event.id,
          amount: event.data.amount,
        },
      });

      return {
        received: true,
        duplicate: false,
        event_id: event.id,
        order_id: order.id,
        payment_status: updatedOrder?.payment_status ?? 'SUCCEEDED',
      };
    }

    if (event.type === 'payment.failed') {
      const inserted = await this.dataStore.savePaymentEvent({
        id: event.id,
        type: event.type,
        order_id: order.id,
        amount: event.data.amount,
        raw_body_hash: sha256Hex(rawBody),
        processed_at: nowIso,
      });
      if (!inserted) {
        this.dataStore.recordMetric('payment_webhooks_duplicate');
        return { received: true, duplicate: true, event_id: event.id, order_id: order.id };
      }
      await this.dataStore.updateOrder(order.id, {
        payment_status: 'FAILED',
        payment_event_id: event.id,
        updated_at: nowIso,
      });
      this.dataStore.recordMetric('payment_webhooks_processed');
      this.realtime.publish({
        type: 'order.payment',
        order_id: order.id,
        timestamp: nowIso,
        data: { payment_status: 'FAILED', payment_event_id: event.id },
      });
      return {
        received: true,
        duplicate: false,
        event_id: event.id,
        order_id: order.id,
        payment_status: 'FAILED',
      };
    }

    // Acknowledge unknown event types idempotently
    await this.dataStore.savePaymentEvent({
      id: event.id,
      type: event.type,
      order_id: order.id,
      amount: event.data.amount,
      raw_body_hash: sha256Hex(rawBody),
      processed_at: nowIso,
    });
    this.dataStore.recordMetric('payment_webhooks_processed');
    return { received: true, duplicate: false, ignored_event_type: event.type };
  }
}
