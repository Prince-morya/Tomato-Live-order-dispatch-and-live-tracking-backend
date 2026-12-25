import type { OrderStatus, UserRole } from './types.js';
import { Errors } from '../utils/errors.js';

export const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED', 'CANCELLED'],
  DELIVERED: [],
  CANCELLED: [],
};

export const TERMINAL_STATUSES: ReadonlySet<OrderStatus> = new Set(['DELIVERED', 'CANCELLED']);

export function assertLegalTransition(from: OrderStatus, to: OrderStatus): void {
  if (from === to) {
    throw Errors.conflict(
      'INVALID_STATE_TRANSITION',
      `Order is already in status '${from}'`,
      { from, to },
    );
  }
  const allowed = ALLOWED_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw Errors.conflict(
      'INVALID_STATE_TRANSITION',
      `Illegal order status transition from '${from}' to '${to}'`,
      { from, to, allowed_next: allowed },
    );
  }
}

export function assertRoleCanTransition(params: {
  from: OrderStatus;
  to: OrderStatus;
  role: UserRole;
  actorId: string;
  customerId: string;
  restaurantOwnerId: string;
  assignedRiderId: string | null;
}): void {
  const { from, to, role, actorId, customerId, restaurantOwnerId, assignedRiderId } = params;

  if (role === 'admin') return;

  if (to === 'ACCEPTED' || to === 'READY') {
    if (role !== 'restaurant' || actorId !== restaurantOwnerId) {
      throw Errors.forbidden(`Only the owning restaurant or admin can transition order to '${to}'`);
    }
    return;
  }

  if (to === 'PICKED_UP' || to === 'DELIVERED') {
    if (role !== 'rider') {
      throw Errors.forbidden(`Only the assigned rider or admin can transition order to '${to}'`);
    }
    if (!assignedRiderId) {
      throw Errors.conflict('RIDER_NOT_ASSIGNED', 'Order does not have an assigned rider yet');
    }
    return;
  }

  if (to === 'CANCELLED') {
    if (from === 'PLACED' || from === 'ACCEPTED') {
      const isCustomer = role === 'customer' && actorId === customerId;
      const isRestaurant = role === 'restaurant' && actorId === restaurantOwnerId;
      if (!isCustomer && !isRestaurant) {
        throw Errors.forbidden(
          'Only the customer, owning restaurant, or admin can cancel this order',
        );
      }
      return;
    }
    if (from === 'READY') {
      if (role !== 'restaurant' || actorId !== restaurantOwnerId) {
        throw Errors.forbidden('Only the owning restaurant or admin can cancel a READY order');
      }
      return;
    }
    if (from === 'PICKED_UP') {
      throw Errors.forbidden('Only an admin can cancel an order after pickup');
    }
  }
}
