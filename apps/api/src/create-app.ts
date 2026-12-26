import { and, eq, type SQL } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';
import type Stripe from 'stripe';
import { createDirectCharge } from './direct-charge.js';
import { payments } from './schema.js';

type AppDeps = {
  db: PgDatabase<PgQueryResultHKT>;
  stripe: Stripe;
  webUrl: string;
  webhookSecret: string;
  // Charges without asking for a card, so it must be turned on explicitly.
  directChargeEnabled?: boolean;
};

type FinalStatus = Exclude<typeof payments.$inferSelect.status, 'pending'>;

// The price lives on the server so a client can't choose what it pays.
const PRODUCT = { name: 'Test product', amount: 2000, currency: 'usd' };

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

type Outcome = { payment: SQL; status: FinalStatus };

const getSessionOutcome = (
  session: Stripe.Checkout.Session,
  status: FinalStatus,
): Outcome => ({ payment: eq(payments.stripeSessionId, session.id), status });

// Matched by our own id: if Stripe's reply was lost, we never learned the intent id.
const getIntentOutcome = (
  intent: Stripe.PaymentIntent,
  status: FinalStatus,
): Outcome | undefined => {
  const { paymentId } = intent.metadata;
  return paymentId && new RegExp(`^${UUID}$`).test(paymentId)
    ? { payment: eq(payments.id, paymentId), status }
    : undefined;
};

const getOutcome = (event: Stripe.Event): Outcome | undefined => {
  switch (event.type) {
    case 'checkout.session.completed':
      // Delayed methods (e.g. bank debits) complete checkout while still unpaid.
      return event.data.object.payment_status === 'paid'
        ? getSessionOutcome(event.data.object, 'paid')
        : undefined;
    case 'checkout.session.async_payment_succeeded':
      return getSessionOutcome(event.data.object, 'paid');
    case 'checkout.session.async_payment_failed':
      return getSessionOutcome(event.data.object, 'failed');
    case 'checkout.session.expired':
      return getSessionOutcome(event.data.object, 'expired');
    // v2 only: v1 sets no metadata on its intents, so they are ignored here.
    case 'payment_intent.succeeded':
      return getIntentOutcome(event.data.object, 'paid');
    case 'payment_intent.payment_failed':
      return getIntentOutcome(event.data.object, 'failed');
    default:
      return undefined;
  }
};

export const createApp = ({
  db,
  stripe,
  webUrl,
  webhookSecret,
  directChargeEnabled = false,
}: AppDeps) => {
  const app = new Hono();

  if (directChargeEnabled) app.route('/', createDirectCharge({ db, stripe }));

  app.get('/api/health', (c) => c.json({ ok: true }));

  app.post('/api/v1/checkout', async (c) => {
    const [payment] = await db
      .insert(payments)
      .values({ amount: PRODUCT.amount, currency: PRODUCT.currency })
      .returning();

    try {
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: PRODUCT.currency,
              unit_amount: PRODUCT.amount,
              product_data: { name: PRODUCT.name },
            },
          },
        ],
        metadata: { paymentId: payment.id },
        success_url: `${webUrl}/?payment=${payment.id}`,
        cancel_url: `${webUrl}/?cancelled=1`,
      });

      // Saved before the URL is returned, so the webhook can always find the row.
      await db
        .update(payments)
        .set({ stripeSessionId: session.id })
        .where(eq(payments.id, payment.id));

      return c.json({ url: session.url });
    } catch (error) {
      console.error('Could not start checkout', error);
      await db
        .update(payments)
        .set({ status: 'failed' })
        .where(eq(payments.id, payment.id));
      return c.json({ error: 'Could not start checkout' }, 502);
    }
  });

  app.get(`/api/payments/:id{${UUID}}`, async (c) => {
    const [payment] = await db
      .select({
        id: payments.id,
        amount: payments.amount,
        currency: payments.currency,
        status: payments.status,
      })
      .from(payments)
      .where(eq(payments.id, c.req.param('id')));
    return payment ? c.json(payment) : c.json({ error: 'Payment not found' }, 404);
  });

  app.post('/api/webhooks/stripe', async (c) => {
    // The signature covers the exact bytes sent, so this must not be parsed first.
    const rawBody = await c.req.text();
    let event: Stripe.Event;
    try {
      event = await stripe.webhooks.constructEventAsync(
        rawBody,
        c.req.header('stripe-signature') ?? '',
        webhookSecret,
      );
    } catch {
      return c.json({ error: 'Invalid signature' }, 400);
    }

    const outcome = getOutcome(event);
    if (outcome) {
      // Only pending rows change, so repeated or late events are harmless.
      await db
        .update(payments)
        .set({ status: outcome.status })
        .where(and(outcome.payment, eq(payments.status, 'pending')));
    }
    return c.json({ received: true });
  });

  return app;
};
