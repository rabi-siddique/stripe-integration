// Default export is the entry point Vercel looks for; node.ts serves the same app.
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import Stripe from 'stripe';
import { createApp } from './create-app.js';
import { requireEnv } from './require-env.js';

const pool = new Pool({ connectionString: requireEnv(process.env, 'DATABASE_URL') });
// Without a listener, a dropped idle connection would crash the process.
pool.on('error', (error) => console.error('Idle Postgres connection failed', error));

export default createApp({
  db: drizzle(pool),
  stripe: new Stripe(requireEnv(process.env, 'STRIPE_SECRET_KEY')),
  webUrl: requireEnv(process.env, 'WEB_URL'),
  webhookSecret: requireEnv(process.env, 'STRIPE_WEBHOOK_SECRET'),
});
