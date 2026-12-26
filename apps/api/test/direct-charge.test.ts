import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import Stripe from 'stripe';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/create-app.js';
import { payments } from '../src/schema.js';

const client = new PGlite();
const db = drizzle(client);
const stripe = new Stripe('sk_test_fake');
const charge = vi.spyOn(stripe.paymentIntents, 'create');
const deps = { db, stripe, webhookSecret: 'whsec_test', webUrl: 'http://web.test' };
const app = createApp({ ...deps, directChargeEnabled: true });

const pay = () => app.request('/api/v2/checkout', { method: 'POST' });

// The API finishes its work, but the client never hears back the first time.
const loseFirstReply = (send: typeof pay) => {
  let lost = false;
  return async () => {
    const reply = await send();
    if (lost) return reply;
    lost = true;
    throw new TypeError('fetch failed');
  };
};

const retryOnNoReply = async (send: () => Promise<Response>) => {
  try {
    return await send();
  } catch {
    return send();
  }
};

const getStatuses = async () =>
  (await db.select().from(payments)).map(({ status }) => status);

beforeAll(() => migrate(db, { migrationsFolder: 'migrations' }));
afterAll(() => client.close());

beforeEach(async () => {
  await db.delete(payments);
  charge.mockReset();
  charge.mockResolvedValue({ id: 'pi_1', status: 'succeeded' } as Awaited<
    ReturnType<typeof stripe.paymentIntents.create>
  >);
});

it('KNOWN PROBLEM: charges twice when a lost reply makes the client retry', async () => {
  const response = await retryOnNoReply(loseFirstReply(pay));

  // The client sees a single success...
  expect(response.status).toBe(200);
  // ...but one purchase was charged twice.
  expect(charge).toHaveBeenCalledTimes(2);
  expect(await getStatuses()).toEqual(['paid', 'paid']);
});

it('marks a declined payment failed', async () => {
  charge.mockRejectedValue(
    new Stripe.errors.StripeCardError({ type: 'card_error', message: 'Declined' }),
  );

  expect((await pay()).status).toBe(402);
  expect(await getStatuses()).toEqual(['failed']);
});

it('leaves the payment pending when the charge result is unknown', async () => {
  vi.spyOn(console, 'error').mockImplementationOnce(() => {});
  charge.mockRejectedValue(
    new Stripe.errors.StripeConnectionError({ type: 'api_error', message: 'Timeout' }),
  );

  expect((await pay()).status).toBe(502);
  expect(await getStatuses()).toEqual(['pending']);
});

it('does not exist unless enabled', async () => {
  const response = await createApp(deps).request('/api/v2/checkout', { method: 'POST' });

  expect(response.status).toBe(404);
  expect(charge).not.toHaveBeenCalled();
});
