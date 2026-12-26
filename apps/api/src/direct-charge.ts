import { and, eq, sql } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { type Context, Hono } from 'hono';
import Stripe from 'stripe';
import { payments } from './schema.js';

type DirectChargeDeps = {
  db: PgDatabase<PgQueryResultHKT>;
  stripe: Stripe;
};

type Payment = Pick<
  typeof payments.$inferSelect,
  'id' | 'amount' | 'currency' | 'status'
>;

const PRICE = { amount: 10_000, currency: 'usd' };

// Stands in for a card the customer saved earlier. Only works with test keys.
const SAVED_CARD = 'pm_card_visa';

const MAX_KEY_LENGTH = 255;

// Built only from the saved payment, so a retry gets the same reply as the original.
const replyWithPayment = (c: Context, { id: paymentId, status }: Payment) => {
  switch (status) {
    case 'paid':
      return c.json({ paymentId, status }, 200);
    case 'failed':
      return c.json({ paymentId, status, error: 'Card declined' }, 402);
    default:
      return c.json({ paymentId, status }, 202);
  }
};

export const createDirectCharge = ({ db, stripe }: DirectChargeDeps) => {
  const app = new Hono();

  // The unique constraint lets one request create the payment, on any server.
  // Every other request with the same key finds that payment instead.
  const findOrCreatePayment = async (idempotencyKey: string) => {
    await db
      .insert(payments)
      .values({ ...PRICE, idempotencyKey })
      .onConflictDoNothing({ target: payments.idempotencyKey });
    const [payment] = await db
      .select({
        id: payments.id,
        amount: payments.amount,
        currency: payments.currency,
        status: payments.status,
        // Stripe keeps keys for at least 24 hours. After that, charging could repeat.
        canCharge: sql<boolean>`${payments.createdAt} > now() - interval '23 hours'`,
      })
      .from(payments)
      .where(eq(payments.idempotencyKey, idempotencyKey));
    return payment;
  };

  // Safe to repeat: our payment id is Stripe's idempotency key. That covers both a
  // parallel request and a server that crashed before saving the result.
  const charge = (payment: Payment) =>
    stripe.paymentIntents.create(
      {
        // From the saved payment, not PRICE: Stripe rejects a reused key if the
        // price has changed since the first attempt.
        amount: payment.amount,
        currency: payment.currency,
        payment_method: SAVED_CARD,
        confirm: true,
        automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
        metadata: { paymentId: payment.id },
      },
      { idempotencyKey: payment.id },
    );

  // The webhook or a parallel request may have settled it first, so return what's saved.
  const settle = async (payment: Payment, status: 'paid' | 'failed') => {
    await db
      .update(payments)
      .set({ status })
      .where(and(eq(payments.id, payment.id), eq(payments.status, 'pending')));
    const [saved] = await db.select().from(payments).where(eq(payments.id, payment.id));
    return saved;
  };

  app.post('/api/v2/checkout', async (c) => {
    const idempotencyKey = c.req.header('Idempotency-Key');
    if (!idempotencyKey || idempotencyKey.length > MAX_KEY_LENGTH) {
      return c.json(
        { error: `Idempotency-Key header must be 1 to ${MAX_KEY_LENGTH} characters` },
        400,
      );
    }

    const payment = await findOrCreatePayment(idempotencyKey);
    if (payment.status !== 'pending' || !payment.canCharge) {
      return replyWithPayment(c, payment);
    }

    let intent: Stripe.PaymentIntent;
    try {
      intent = await charge(payment);
    } catch (error) {
      if (error instanceof Stripe.errors.StripeCardError) {
        return replyWithPayment(c, await settle(payment, 'failed'));
      }
      if (
        error instanceof Stripe.errors.StripeError &&
        error.code === 'idempotency_key_in_use'
      ) {
        c.header('Retry-After', '1');
        return c.json({ paymentId: payment.id, error: 'Payment in progress' }, 409);
      }
      // The card may have been charged (e.g. a timeout), so leave it pending
      // for a retry or the payment_intent webhook to settle.
      console.error('Charge result unknown', error);
      return c.json({ paymentId: payment.id, error: 'Charge result unknown' }, 502);
    }

    // Anything else (e.g. processing) is settled later by the webhook.
    return replyWithPayment(
      c,
      intent.status === 'succeeded' ? await settle(payment, 'paid') : payment,
    );
  });

  return app;
};
