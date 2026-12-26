import { eq } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';
import Stripe from 'stripe';
import { payments } from './schema.js';

type DirectChargeDeps = {
  db: PgDatabase<PgQueryResultHKT>;
  stripe: Stripe;
};

const PRICE = { amount: 10_000, currency: 'usd' };

// Stands in for a card the customer saved earlier. Only works with test keys.
const SAVED_CARD = 'pm_card_visa';

// Experiment: deliberately has no idempotency, so a retried request charges again.
export const createDirectCharge = ({ db, stripe }: DirectChargeDeps) => {
  const app = new Hono();

  app.post('/api/v2/checkout', async (c) => {
    const [payment] = await db.insert(payments).values(PRICE).returning();

    const setStatus = (status: 'paid' | 'failed') =>
      db.update(payments).set({ status }).where(eq(payments.id, payment.id));

    let intent: Stripe.PaymentIntent;
    try {
      intent = await stripe.paymentIntents.create({
        ...PRICE,
        payment_method: SAVED_CARD,
        confirm: true,
        automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
        metadata: { paymentId: payment.id },
      });
    } catch (error) {
      if (error instanceof Stripe.errors.StripeCardError) {
        await setStatus('failed');
        return c.json({ error: 'Card declined', paymentId: payment.id }, 402);
      }
      // The card may have been charged (e.g. a timeout), so leave it pending
      // for the payment_intent webhook to settle.
      console.error('Charge result unknown', error);
      return c.json({ error: 'Charge result unknown', paymentId: payment.id }, 502);
    }

    if (intent.status === 'succeeded') await setStatus('paid');
    return c.json({
      paymentId: payment.id,
      paymentIntentId: intent.id,
      status: intent.status,
    });
  });

  return app;
};
