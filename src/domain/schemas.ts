import { z } from 'zod';

export const coordinatesSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
});

export const registerSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(6).max(128),
  name: z.string().trim().min(1).max(120),
  role: z.enum(['customer', 'restaurant', 'rider']).default('customer'),
  location: coordinatesSchema.optional(),
  prep_time_minutes: z.number().int().min(1).max(120).optional(),
  capacity: z.number().int().min(1).max(10).optional(),
});

export const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1),
});

export const orderItemSchema = z.object({
  name: z.string().trim().min(1).max(120),
  quantity: z.number().int().min(1).max(50),
  unit_price: z.number().finite().positive().max(100000),
});

export const createOrderSchema = z
  .object({
    restaurant_id: z.string().trim().min(1),
    items: z.array(orderItemSchema).min(1).max(50).optional(),
    total: z.number().finite().positive().max(1000000).optional(),
    dropoff: coordinatesSchema.optional(),
    delivery_address: coordinatesSchema.optional(),
    lat: z.number().finite().min(-90).max(90).optional(),
    lng: z.number().finite().min(-180).max(180).optional(),
  })
  .refine(
    (data) => (data.items && data.items.length > 0) || typeof data.total === 'number',
    { message: 'Provide either non-empty items array or positive total amount' },
  );

export const updateOrderStatusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().trim().max(500).optional(),
  note: z.string().trim().max(500).optional(),
});

export const riderLocationSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  heading: z.number().finite().min(0).max(360).optional(),
  speed_kmh: z.number().finite().min(0).max(150).optional(),
  accuracy_m: z.number().finite().min(0).max(1000).optional(),
  timestamp: z.string().optional(),
});

export const riderStatusSchema = z.object({
  status: z.enum(['ONLINE', 'OFFLINE']),
});

export const paymentWebhookSchema = z.object({
  id: z.string().trim().min(1),
  type: z.string().trim().min(1),
  data: z.object({
    order_id: z.string().trim().min(1),
    amount: z.number().finite().nonnegative(),
  }),
});

export const supportAskSchema = z.object({
  question: z.string().trim().min(1).max(1000),
  order_id: z.string().trim().min(1).optional(),
});

export const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: coordinatesSchema,
  rider_capacity: z.number().int().min(1).max(10).default(2),
});
