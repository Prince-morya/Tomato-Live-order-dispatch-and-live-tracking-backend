import type { AppConfig } from './config/env.js';
import type { DataStore, LocationStore } from './store/interfaces.js';
import { hashPassword } from './utils/auth.js';

export async function seedDemoData(
  config: AppConfig,
  dataStore: DataStore,
  locationStore: LocationStore,
): Promise<void> {
  const existingAdmin = await dataStore.getUserByEmail('admin@tomato.local');
  if (existingAdmin) return;

  const nowIso = new Date().toISOString();
  const nowMs = Date.now();
  const passwordHash = hashPassword(config.DEMO_PASSWORD);

  await dataStore.createUser({
    id: 'usr_demo_admin',
    email: 'admin@tomato.local',
    password_hash: passwordHash,
    name: 'Tomato Ops Admin',
    role: 'admin',
    created_at: nowIso,
  });

  await dataStore.createUser({
    id: 'usr_demo_customer',
    email: 'customer@tomato.local',
    password_hash: passwordHash,
    name: 'Demo Customer',
    role: 'customer',
    created_at: nowIso,
  });

  await dataStore.createUser({
    id: 'usr_demo_restaurant',
    email: 'restaurant@tomato.local',
    password_hash: passwordHash,
    name: 'Spice Route Kitchen',
    role: 'restaurant',
    created_at: nowIso,
  });

  await dataStore.createRestaurant({
    id: 'rest_demo_spice',
    owner_user_id: 'usr_demo_restaurant',
    name: 'Spice Route Kitchen',
    location: { lat: 28.6139, lng: 77.209 },
    prep_time_minutes: 12,
    created_at: nowIso,
  });

  await dataStore.createUser({
    id: 'usr_demo_rider',
    email: 'rider@tomato.local',
    password_hash: passwordHash,
    name: 'Demo Rider',
    role: 'rider',
    created_at: nowIso,
  });

  const riderLoc = { lat: 28.6152, lng: 77.211 };
  await dataStore.createRider({
    id: 'rid_demo_1',
    user_id: 'usr_demo_rider',
    name: 'Demo Rider',
    status: 'ONLINE',
    capacity: config.DEFAULT_RIDER_CAPACITY,
    active_orders_count: 0,
    location: riderLoc,
    heading: 90,
    speed_kmh: 22,
    last_ping_at: nowIso,
    created_at: nowIso,
  });

  await locationStore.updateLocation('rid_demo_1', riderLoc, nowMs);
}
