import { EventEmitter } from 'node:events';
import type { Server as HttpServer } from 'node:http';
import type { Response } from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { Redis } from 'ioredis';
import type { RealtimeOrderEvent } from '../domain/types.js';
import type { DataStore } from '../store/interfaces.js';
import { verifyToken } from '../utils/auth.js';

const PUBSUB_CHANNEL = 'tomato:order-events';

/**
 * Unified Realtime Gateway supporting both SSE (GET /api/orders/:id/track)
 * and WebSocket (ws://.../ws/orders/:id/track?token=...).
 * Uses Redis Pub/Sub when REDIS_URL is configured for horizontal multi-instance fan-out.
 */
export class RealtimeGateway {
  private readonly emitter = new EventEmitter();
  private readonly sseClients = new Map<string, Set<Response>>();
  private readonly wsClients = new Map<string, Set<WebSocket>>();
  private wss: WebSocketServer | null = null;
  private pub: Redis | null = null;
  private sub: Redis | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly jwtSecret: string,
    private readonly dataStore: DataStore,
    redisUrl?: string,
  ) {
    this.emitter.setMaxListeners(0);
    if (redisUrl) {
      this.pub = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
      this.sub = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
      this.sub.subscribe(PUBSUB_CHANNEL).catch((err) => {
        console.error('[realtime] Redis subscribe error:', err);
      });
      this.sub.on('message', (_channel, message) => {
        try {
          const event = JSON.parse(message) as RealtimeOrderEvent;
          this.fanOutLocal(event);
        } catch (err) {
          console.error('[realtime] Failed parsing pubsub message:', err);
        }
      });
    }

    this.heartbeatTimer = setInterval(() => {
      for (const clients of this.sseClients.values()) {
        for (const res of clients) {
          if (!res.writableEnded) {
            res.write(': heartbeat\n\n');
          }
        }
      }
      for (const clients of this.wsClients.values()) {
        for (const ws of clients) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.ping();
          }
        }
      }
    }, 15000);
    this.heartbeatTimer.unref();
  }

  attachWebSocket(server: HttpServer): void {
    this.wss = new WebSocketServer({ noServer: true });

    server.on('upgrade', async (req, socket, head) => {
      try {
        const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
        const match = url.pathname.match(/^\/ws\/orders\/([^/]+)\/track$/);
        if (!match) {
          socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
          socket.destroy();
          return;
        }
        const orderId = decodeURIComponent(match[1]);

        const authHeader = req.headers.authorization;
        const token =
          (authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null) ??
          url.searchParams.get('token');
        if (!token) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }

        const payload = verifyToken(token, this.jwtSecret);
        const order = await this.dataStore.getOrderById(orderId);
        if (!order) {
          socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
          socket.destroy();
          return;
        }

        // Authorization check
        const restaurant = await this.dataStore.getRestaurantById(order.restaurant_id);
        const allowed =
          payload.role === 'admin' ||
          (payload.role === 'customer' && order.customer_id === payload.sub) ||
          (payload.role === 'restaurant' && restaurant?.owner_user_id === payload.sub) ||
          (payload.role === 'rider' && payload.rider_id === order.rider_id);
        if (!allowed) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }

        this.wss!.handleUpgrade(req, socket, head, async (ws) => {
          this.registerWsClient(orderId, ws);
          const rider = order.rider_id ? await this.dataStore.getRiderById(order.rider_id) : null;
          const snapshot: RealtimeOrderEvent = {
            type: 'snapshot',
            order_id: order.id,
            timestamp: new Date().toISOString(),
            data: {
              id: order.id,
              status: order.status,
              payment_status: order.payment_status,
              rider_id: order.rider_id,
              rider_location: rider?.location ?? null,
              eta_seconds: order.eta_seconds,
              eta_minutes: order.eta_minutes,
              pickup: order.pickup,
              dropoff: order.dropoff,
            },
          };
          ws.send(JSON.stringify(snapshot));
        });
      } catch {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
      }
    });
  }

  registerSseClient(orderId: string, res: Response): () => void {
    if (!this.sseClients.has(orderId)) this.sseClients.set(orderId, new Set());
    this.sseClients.get(orderId)!.add(res);
    return () => {
      const set = this.sseClients.get(orderId);
      if (set) {
        set.delete(res);
        if (set.size === 0) this.sseClients.delete(orderId);
      }
    };
  }

  private registerWsClient(orderId: string, ws: WebSocket): void {
    if (!this.wsClients.has(orderId)) this.wsClients.set(orderId, new Set());
    this.wsClients.get(orderId)!.add(ws);
    ws.on('close', () => {
      const set = this.wsClients.get(orderId);
      if (set) {
        set.delete(ws);
        if (set.size === 0) this.wsClients.delete(orderId);
      }
    });
  }

  writeSseEvent(res: Response, event: RealtimeOrderEvent): void {
    if (res.writableEnded) return;
    res.write(`event: ${event.type}\n`);
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }

  publish(event: RealtimeOrderEvent): void {
    if (this.pub) {
      this.pub.publish(PUBSUB_CHANNEL, JSON.stringify(event)).catch((err) => {
        console.error('[realtime] Redis publish error:', err);
        this.fanOutLocal(event);
      });
      return;
    }
    this.fanOutLocal(event);
  }

  private fanOutLocal(event: RealtimeOrderEvent): void {
    this.emitter.emit(event.order_id, event);

    const sseSet = this.sseClients.get(event.order_id);
    if (sseSet) {
      for (const res of sseSet) {
        this.writeSseEvent(res, event);
      }
    }

    const wsSet = this.wsClients.get(event.order_id);
    if (wsSet) {
      const serialized = JSON.stringify(event);
      for (const ws of wsSet) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(serialized);
        }
      }
    }
  }

  getActiveConnectionCount(): number {
    let total = 0;
    for (const s of this.sseClients.values()) total += s.size;
    for (const s of this.wsClients.values()) total += s.size;
    return total;
  }

  async close(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const set of this.sseClients.values()) {
      for (const res of set) {
        if (!res.writableEnded) res.end();
      }
    }
    this.sseClients.clear();
    if (this.wss) {
      this.wss.close();
    }
    if (this.sub) await this.sub.quit();
    if (this.pub) await this.pub.quit();
  }
}
