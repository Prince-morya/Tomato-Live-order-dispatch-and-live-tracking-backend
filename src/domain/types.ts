export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'REFUNDED';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'REJECTED' | 'CANCELLED';

export type RiderStatus = 'ONLINE' | 'OFFLINE';

export type DelayReason =
  | 'NONE'
  | 'AWAITING_PAYMENT'
  | 'RESTAURANT_ACCEPT_DELAY'
  | 'RESTAURANT_PREP_DELAY'
  | 'NO_RIDERS_AVAILABLE'
  | 'OFFER_TIMEOUT_CASCADE'
  | 'RIDER_PICKUP_DELAY'
  | 'TRAFFIC_OR_SLOW_TRANSIT'
  | 'RIDER_OFFLINE_SIGNAL_LOSS';

export interface Coordinates {
  lat: number;
  lng: number;
}

export interface User {
  id: string;
  email: string;
  password_hash: string;
  name: string;
  role: UserRole;
  created_at: string;
}

export interface Restaurant {
  id: string;
  owner_user_id: string;
  name: string;
  location: Coordinates;
  prep_time_minutes: number;
  created_at: string;
}

export interface Rider {
  id: string;
  user_id: string;
  name: string;
  status: RiderStatus;
  capacity: number;
  active_orders_count: number;
  location: Coordinates | null;
  heading: number | null;
  speed_kmh: number | null;
  last_ping_at: string | null;
  created_at: string;
}

export interface OrderItem {
  name: string;
  quantity: number;
  unit_price: number;
}

export interface StatusHistoryEntry {
  status: OrderStatus;
  at: string;
  actor_id: string;
  actor_role: UserRole | 'system';
  note?: string;
}

export interface Order {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  items: OrderItem[];
  subtotal: number;
  surge_multiplier: number;
  delivery_fee: number;
  total: number;
  pickup: Coordinates;
  dropoff: Coordinates;
  idempotency_key: string;
  idempotency_fingerprint: string;
  payment_event_id: string | null;
  paid_at: string | null;
  accepted_at: string | null;
  ready_at: string | null;
  assigned_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  cancellation_reason: string | null;
  batch_group_id: string | null;
  eta_seconds: number | null;
  eta_minutes: number | null;
  delay_reason: DelayReason;
  status_history: StatusHistoryEntry[];
  created_at: string;
  updated_at: string;
  version: number;
}

export interface DispatchOffer {
  id: string;
  order_id: string;
  rider_id: string;
  status: OfferStatus;
  attempt: number;
  distance_km: number;
  score: number;
  batch_with_order_id: string | null;
  surge_multiplier: number;
  created_at: string;
  expires_at: string;
  responded_at: string | null;
}

export interface PaymentEvent {
  id: string;
  type: string;
  order_id: string;
  amount: number;
  raw_body_hash: string;
  processed_at: string;
}

export interface DispatchJob {
  id: string;
  order_id: string;
  attempt: number;
  radius_km: number;
  excluded_rider_ids: string[];
  priority: number;
  enqueued_at: number;
  run_at: number;
}

export interface RealtimeOrderEvent {
  type:
    | 'snapshot'
    | 'order.status'
    | 'order.payment'
    | 'order.assigned'
    | 'rider.location'
    | 'eta.updated'
    | 'dispatch.offer_created'
    | 'dispatch.offer_expired'
    | 'dispatch.no_riders';
  order_id: string;
  timestamp: string;
  data: Record<string, unknown>;
}
