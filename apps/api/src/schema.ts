import { integer, pgEnum, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const paymentStatus = pgEnum('payment_status', [
  'pending',
  'paid',
  'failed',
  'expired',
]);

export const payments = pgTable('payments', {
  id: uuid().primaryKey().defaultRandom(),
  // Smallest currency unit (cents for USD), as Stripe expects.
  amount: integer().notNull(),
  currency: text().notNull(),
  status: paymentStatus().notNull().default('pending'),
  stripeSessionId: text('stripe_session_id').unique(),
  // Sent by the client, the same on every retry of one purchase. v1 has none.
  idempotencyKey: text('idempotency_key').unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});
