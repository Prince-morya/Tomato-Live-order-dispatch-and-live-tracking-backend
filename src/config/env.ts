import 'dotenv/config';
import { z } from 'zod';

const boolFromEnv = (defaultVal: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v === '') return defaultVal;
      return ['true', '1', 'yes', 'on'].includes(v.toLowerCase());
    });

const intFromEnv = (defaultVal: number, min = 1) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v === '') return defaultVal;
      const n = Number.parseInt(v, 10);
      return Number.isFinite(n) && n >= min ? n : defaultVal;
    });

const floatFromEnv = (defaultVal: number, min = 0) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v === '') return defaultVal;
      const n = Number.parseFloat(v);
      return Number.isFinite(n) && n >= min ? n : defaultVal;
    });

const envSchema = z.object({
  PORT: intFromEnv(3000, 1),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  CORS_ORIGIN: z.string().default('*'),

  JWT_SECRET: z.string().min(1).default('dev-only-change-in-production-jwt-secret'),
  JWT_EXPIRES_IN: z.string().default('24h'),

  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default('dev-only-webhook-secret'),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: intFromEnv(300, 1),

  ENABLE_EVAL_HOOKS: boolFromEnv(false),

  DATABASE_URL: z.string().optional(),
  REDIS_URL: z.string().optional(),

  DISPATCH_OFFER_TIMEOUT_SECONDS: intFromEnv(30, 1),
  DISPATCH_INITIAL_RADIUS_KM: floatFromEnv(3, 0.1),
  DISPATCH_RADIUS_STEP_KM: floatFromEnv(2, 0.1),
  DISPATCH_MAX_RADIUS_KM: floatFromEnv(12, 0.5),
  DISPATCH_MAX_ATTEMPTS: intFromEnv(10, 1),
  DISPATCH_SWEEP_INTERVAL_MS: intFromEnv(1000, 50),
  RIDER_OFFLINE_AFTER_SECONDS: intFromEnv(60, 1),
  DEFAULT_RIDER_CAPACITY: intFromEnv(2, 1),
  BATCH_MAX_PICKUP_DISTANCE_KM: floatFromEnv(1.5, 0.1),
  BATCH_MAX_DETOUR_RATIO: floatFromEnv(1.35, 1.0),

  RATE_LIMIT_ENABLED: boolFromEnv(true),
  RATE_LIMIT_WINDOW_SECONDS: intFromEnv(60, 1),
  RATE_LIMIT_GENERAL_MAX: intFromEnv(600, 10),
  RATE_LIMIT_AUTH_MAX: intFromEnv(60, 5),
  RATE_LIMIT_LOCATION_MAX: intFromEnv(120, 10),

  SEED_DEMO_DATA: boolFromEnv(true),
  DEMO_PASSWORD: z.string().default('tomato-demo-2026'),

  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().default('gpt-4o-mini'),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().default('gemini-2.0-flash'),
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(overrides: Partial<Record<string, string | undefined>> = {}): AppConfig {
  const parsed = envSchema.parse({
    ...process.env,
    ...overrides,
  });

  if (parsed.NODE_ENV === 'production') {
    if (parsed.JWT_SECRET === 'dev-only-change-in-production-jwt-secret') {
      console.warn(
        '[config] WARNING: Using default JWT_SECRET in production. Set JWT_SECRET env var immediately.',
      );
    }
    if (parsed.PAYMENT_WEBHOOK_SECRET === 'dev-only-webhook-secret') {
      console.warn(
        '[config] WARNING: Using default PAYMENT_WEBHOOK_SECRET in production. Set PAYMENT_WEBHOOK_SECRET env var.',
      );
    }
  }

  return parsed;
}
