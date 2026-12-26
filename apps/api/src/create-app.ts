import { and, eq } from 'drizzle-orm';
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

const getSessionOutcome = (
  event: Stripe.Event,
): { sessionId: string; status: FinalStatus } | undefined => {
  switch (event.type) {
    case 'checkout.session.completed': {
      const session = event.data.object;
      // Delayed methods (e.g. bank debits) complete checkout while still unpaid.
      return session.payment_status === 'paid'
        ? { sessionId: session.id, status: 'paid' }
        : undefined;
    }
    case 'checkout.session.async_payment_succeeded':
      return { sessionId: event.data.object.id, status: 'paid' };
    case 'checkout.session.async_payment_failed':
      return { sessionId: event.data.object.id, status: 'failed' };
    case 'checkout.session.expired':
      return { sessionId: event.data.object.id, status: 'expired' };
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

    const outcome = getSessionOutcome(event);
    if (outcome) {
      // Only pending rows change, so repeated or late events are harmless.
      await db
        .update(payments)
        .set({ status: outcome.status })
        .where(
          and(
            eq(payments.stripeSessionId, outcome.sessionId),
            eq(payments.status, 'pending'),
          ),
        );
    }
    return c.json({ received: true });
  });

  return app;
};
