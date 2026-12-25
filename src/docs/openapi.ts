export function buildOpenApiSpec() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Tomato Live API',
      version: '1.0.0',
      description:
        'High-concurrency order dispatch and real-time tracking backend. Features async queue-driven dispatch, atomic double-assignment prevention, 30s offer timeouts, 60s rider offline detection, HMAC-SHA256 payment webhooks, SSE & WebSocket live tracking with dynamic ETA, grounded tool-calling AI support, route batching, surge-aware assignment, and sliding-window rate limiting.',
    },
    servers: [
      { url: '/', description: 'Current host' },
      { url: 'https://tomato-live-backend-u5el.onrender.com', description: 'Production (Render)' },
    ],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
      schemas: {
        ErrorResponse: {
          type: 'object',
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message', 'request_id'],
              properties: {
                code: { type: 'string', example: 'INVALID_STATE_TRANSITION' },
                message: { type: 'string' },
                request_id: { type: 'string' },
                details: { type: 'object' },
              },
            },
          },
        },
        Coordinates: {
          type: 'object',
          required: ['lat', 'lng'],
          properties: {
            lat: { type: 'number', example: 28.6139 },
            lng: { type: 'number', example: 77.209 },
          },
        },
        Order: {
          type: 'object',
          required: ['id', 'status', 'total'],
          properties: {
            id: { type: 'string', example: 'ord_a1b2c3d4e5f6' },
            customer_id: { type: 'string' },
            restaurant_id: { type: 'string' },
            rider_id: { type: ['string', 'null'] },
            status: {
              type: 'string',
              enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
            },
            payment_status: {
              type: 'string',
              enum: ['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED'],
            },
            subtotal: { type: 'number' },
            surge_multiplier: { type: 'number' },
            delivery_fee: { type: 'number' },
            total: { type: 'number' },
            pickup: { $ref: '#/components/schemas/Coordinates' },
            dropoff: { $ref: '#/components/schemas/Coordinates' },
            eta_seconds: { type: ['integer', 'null'] },
            eta_minutes: { type: ['integer', 'null'] },
            delay_reason: { type: 'string' },
            batch_group_id: { type: ['string', 'null'] },
          },
        },
      },
    },
    paths: {
      '/health': {
        get: {
          tags: ['Health'],
          summary: 'Liveness check',
          responses: { '200': { description: 'Service is healthy' } },
        },
      },
      '/ready': {
        get: {
          tags: ['Health'],
          summary: 'Readiness check including storage, location store, and queue modes',
          responses: { '200': { description: 'Service is ready' } },
        },
      },
      '/api/auth/register': {
        post: {
          tags: ['Auth'],
          summary: 'Register a customer, restaurant, or rider account',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email', 'password', 'name'],
                  properties: {
                    email: { type: 'string', format: 'email' },
                    password: { type: 'string', minLength: 6 },
                    name: { type: 'string' },
                    role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
                    location: { $ref: '#/components/schemas/Coordinates' },
                    capacity: { type: 'integer', minimum: 1, maximum: 10 },
                  },
                },
              },
            },
          },
          responses: { '201': { description: 'User created with JWT token' } },
        },
      },
      '/api/auth/login': {
        post: {
          tags: ['Auth'],
          summary: 'Login with email and password to receive a JWT',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['email', 'password'],
                  properties: {
                    email: { type: 'string' },
                    password: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'JWT token and profile' } },
        },
      },
      '/api/auth/me': {
        get: {
          tags: ['Auth'],
          security: [{ bearerAuth: [] }],
          summary: 'Get authenticated actor profile',
          responses: { '200': { description: 'Current user' } },
        },
      },
      '/api/restaurants': {
        get: {
          tags: ['Restaurants'],
          summary: 'List all restaurants and their coordinates',
          responses: { '200': { description: 'List of restaurants' } },
        },
      },
      '/api/orders': {
        get: {
          tags: ['Orders'],
          security: [{ bearerAuth: [] }],
          summary: 'List orders visible to the authenticated actor',
          responses: { '200': { description: 'Order list' } },
        },
        post: {
          tags: ['Orders'],
          security: [{ bearerAuth: [] }],
          summary: 'Create an order idempotently (status PLACED)',
          parameters: [
            {
              name: 'Idempotency-Key',
              in: 'header',
              required: true,
              schema: { type: 'string' },
              description: 'Unique client-generated key preventing duplicate order creation',
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['restaurant_id'],
                  properties: {
                    restaurant_id: { type: 'string' },
                    items: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['name', 'quantity', 'unit_price'],
                        properties: {
                          name: { type: 'string' },
                          quantity: { type: 'integer' },
                          unit_price: { type: 'number' },
                        },
                      },
                    },
                    total: { type: 'number' },
                    dropoff: { $ref: '#/components/schemas/Coordinates' },
                  },
                },
              },
            },
          },
          responses: {
            '201': { description: 'Order created' },
            '200': { description: 'Idempotent replay returning existing order' },
            '409': { description: 'Idempotency key reused with different payload' },
          },
        },
      },
      '/api/orders/{id}': {
        get: {
          tags: ['Orders'],
          security: [{ bearerAuth: [] }],
          summary: 'Get order details including status, total, rider location, and ETA',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': { description: 'Order details' },
            '404': { description: 'Order not found' },
          },
        },
      },
      '/api/orders/{id}/status': {
        post: {
          tags: ['Orders'],
          security: [{ bearerAuth: [] }],
          summary: 'Transition order status according to the strict state machine',
          description:
            'Legal transitions: PLACED -> ACCEPTED (only after payment succeeds), ACCEPTED -> READY (enqueues async dispatch job), READY -> PICKED_UP, PICKED_UP -> DELIVERED, plus role-restricted cancellation rules.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['status'],
                  properties: {
                    status: {
                      type: 'string',
                      enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                    },
                    reason: { type: 'string' },
                    note: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Transition succeeded' },
            '409': { description: 'Illegal transition or payment required' },
          },
        },
      },
      '/api/orders/{id}/track': {
        get: {
          tags: ['Realtime Tracking'],
          security: [{ bearerAuth: [] }],
          summary: 'Subscribe to live order tracking via Server-Sent Events (SSE)',
          description:
            'Also available over WebSocket at ws://<host>/ws/orders/:id/track?token=<jwt>. Emits snapshot, order.status, order.payment, order.assigned, rider.location, eta.updated, dispatch.offer_created, dispatch.offer_expired.',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            {
              name: 'token',
              in: 'query',
              required: false,
              schema: { type: 'string' },
              description: 'Optional JWT query parameter for browser EventSource',
            },
          ],
          responses: {
            '200': {
              description: 'text/event-stream connection',
              content: { 'text/event-stream': { schema: { type: 'string' } } },
            },
          },
        },
      },
      '/api/riders/{id}': {
        get: {
          tags: ['Riders'],
          security: [{ bearerAuth: [] }],
          summary: 'Get rider profile, live load, capacity, and status',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Rider details' } },
        },
      },
      '/api/riders/{id}/status': {
        post: {
          tags: ['Riders'],
          security: [{ bearerAuth: [] }],
          summary: 'Set rider ONLINE or OFFLINE',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['status'],
                  properties: { status: { type: 'string', enum: ['ONLINE', 'OFFLINE'] } },
                },
              },
            },
          },
          responses: { '200': { description: 'Rider status updated' } },
        },
      },
      '/api/riders/{id}/location': {
        post: {
          tags: ['Riders'],
          security: [{ bearerAuth: [] }],
          summary: 'Ingest rider GPS ping (every 5s); riders silent >60s go OFFLINE',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['lat', 'lng'],
                  properties: {
                    lat: { type: 'number' },
                    lng: { type: 'number' },
                    heading: { type: 'number' },
                    speed_kmh: { type: 'number' },
                    accuracy_m: { type: 'number' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Location ingested and ETAs updated' } },
        },
      },
      '/api/riders/{id}/offers': {
        get: {
          tags: ['Dispatch'],
          security: [{ bearerAuth: [] }],
          summary: 'List active non-expired dispatch offers for a rider',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': {
              description: 'Active offers',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      offers: {
                        type: 'array',
                        items: {
                          type: 'object',
                          required: ['offer_id', 'order_id'],
                          properties: {
                            offer_id: { type: 'string' },
                            order_id: { type: 'string' },
                            expires_at: { type: 'string' },
                            distance_km: { type: 'number' },
                            batch_with_order_id: { type: ['string', 'null'] },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/api/riders/{id}/offers/{offerId}/accept': {
        post: {
          tags: ['Dispatch'],
          security: [{ bearerAuth: [] }],
          summary: 'Atomically accept a dispatch offer (zero double-assignment, capacity enforced)',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': { description: 'Offer accepted and order assigned' },
            '409': { description: 'Already assigned or rider at capacity' },
            '410': { description: 'Offer expired after 30s timeout' },
          },
        },
      },
      '/api/riders/{id}/offers/{offerId}/reject': {
        post: {
          tags: ['Dispatch'],
          security: [{ bearerAuth: [] }],
          summary: 'Reject a pending offer and immediately dispatch next candidate',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'Offer rejected' } },
        },
      },
      '/api/payments/webhook': {
        post: {
          tags: ['Payments'],
          summary: 'Signed payment provider webhook (HMAC-SHA256)',
          parameters: [
            {
              name: 'X-Signature',
              in: 'header',
              required: true,
              schema: { type: 'string' },
              description: 'Format: t=<unix_seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw_body>")>',
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['id', 'type', 'data'],
                  properties: {
                    id: { type: 'string' },
                    type: { type: 'string', example: 'payment.succeeded' },
                    data: {
                      type: 'object',
                      required: ['order_id', 'amount'],
                      properties: {
                        order_id: { type: 'string' },
                        amount: { type: 'number' },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'Processed (or idempotent duplicate acknowledged)' },
            '401': { description: 'Invalid signature or replayed timestamp' },
            '409': { description: 'Amount mismatch' },
          },
        },
      },
      '/api/support/ask': {
        post: {
          tags: ['AI Support'],
          security: [{ bearerAuth: [] }],
          summary: 'Grounded AI support assistant answering via real tool calls',
          description:
            'Executes real tools: get_order_status, get_order_timeline, get_rider_live_location, get_dispatch_attempts, classify_delay_reason, list_order_delays_summary.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['question'],
                  properties: {
                    question: { type: 'string', example: 'Where is my order and why is it late?' },
                    order_id: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: 'Grounded answer with tools_called trace' } },
        },
      },
      '/api/ops/metrics': {
        get: {
          tags: ['Ops'],
          security: [{ bearerAuth: [] }],
          summary: 'Operational metrics including dispatch p50/p95 latency and invariant counters',
          responses: { '200': { description: 'Metrics snapshot' } },
        },
      },
      '/api/ops/delays': {
        get: {
          tags: ['Ops'],
          security: [{ bearerAuth: [] }],
          summary: 'Classified delay reasons across active orders for ops triage',
          responses: { '200': { description: 'Delay breakdown' } },
        },
      },
      '/api/ops/surge': {
        get: {
          tags: ['Ops'],
          security: [{ bearerAuth: [] }],
          summary: 'Real-time surge multipliers by spatial zone',
          responses: { '200': { description: 'Surge zones' } },
        },
      },
      '/api/eval/actors': {
        post: {
          tags: ['Eval Hooks'],
          summary: 'Provision test actors (enabled only when ENABLE_EVAL_HOOKS=true)',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['riders', 'restaurants', 'customers', 'near'],
                  properties: {
                    riders: { type: 'integer' },
                    restaurants: { type: 'integer' },
                    customers: { type: 'integer' },
                    near: { $ref: '#/components/schemas/Coordinates' },
                    rider_capacity: { type: 'integer', default: 2 },
                  },
                },
              },
            },
          },
          responses: {
            '201': { description: 'Actors provisioned with JWT tokens' },
            '404': { description: 'Eval hooks disabled' },
          },
        },
      },
    },
  };
}
