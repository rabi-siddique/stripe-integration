// Vercel detects this entry point by its `hono` import and default export.
// node.ts serves the same app locally.
import { drizzle } from 'drizzle-orm/node-postgres';
import { Hono } from 'hono';
import { Pool } from 'pg';
import Stripe from 'stripe';
import { createApp } from './create-app.js';
import { requireEnv } from './require-env.js';

const stripeKey = requireEnv(process.env, 'STRIPE_SECRET_KEY');
const directChargeEnabled = process.env.ENABLE_DIRECT_CHARGE === 'true';
if (directChargeEnabled && !/^(sk|rk)_test_/.test(stripeKey)) {
  throw new Error('ENABLE_DIRECT_CHARGE only works with a Stripe test key');
}

const pool = new Pool({ connectionString: requireEnv(process.env, 'DATABASE_URL') });
// Without a listener, a dropped idle connection would crash the process.
pool.on('error', (error) => console.error('Idle Postgres connection failed', error));

const app = new Hono();
app.route(
  '/',
  createApp({
    db: drizzle(pool),
    stripe: new Stripe(stripeKey),
    webUrl: requireEnv(process.env, 'WEB_URL'),
    webhookSecret: requireEnv(process.env, 'STRIPE_WEBHOOK_SECRET'),
    directChargeEnabled,
  }),
);

export default app;
