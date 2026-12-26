import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import Stripe from 'stripe';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/create-app.js';
import { payments } from '../src/schema.js';

const webhookSecret = 'whsec_test';
const client = new PGlite();
const db = drizzle(client);
// Real SDK, so webhook signatures are really verified. Only the API call is faked.
const stripe = new Stripe('sk_test_fake');
const createSession = vi.spyOn(stripe.checkout.sessions, 'create');
const app = createApp({ db, stripe, webhookSecret, webUrl: 'http://web.test' });

const checkout = () => app.request('/api/v1/checkout', { method: 'POST' });

const sendWebhook = (type: string, session: object, secret = webhookSecret) => {
  const payload = JSON.stringify({
    id: 'evt_1',
    object: 'event',
    type,
    data: { object: { id: 'cs_1', ...session } },
  });
  return app.request('/api/webhooks/stripe', {
    method: 'POST',
    headers: {
      'stripe-signature': stripe.webhooks.generateTestHeaderString({ payload, secret }),
    },
    body: payload,
  });
};

const getOnlyPayment = async () => {
  const rows = await db.select().from(payments);
  expect(rows).toHaveLength(1);
  return rows[0];
};

beforeAll(() => migrate(db, { migrationsFolder: 'migrations' }));
afterAll(() => client.close());

beforeEach(async () => {
  await db.delete(payments);
  createSession.mockReset();
  createSession.mockResolvedValue({
    id: 'cs_1',
    url: 'https://stripe.test/cs_1',
  } as Awaited<ReturnType<typeof stripe.checkout.sessions.create>>);
});

describe('checkout', () => {
  it('saves a pending payment and returns the Stripe URL', async () => {
    const response = await checkout();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ url: 'https://stripe.test/cs_1' });
    const payment = await getOnlyPayment();
    expect(payment).toMatchObject({ status: 'pending', stripeSessionId: 'cs_1' });
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        success_url: `http://web.test/?payment=${payment.id}`,
      }),
    );
  });

  it('marks the payment failed when Stripe rejects the request', async () => {
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    createSession.mockRejectedValue(new Error('Stripe is down'));

    expect((await checkout()).status).toBe(502);
    expect((await getOnlyPayment()).status).toBe('failed');
  });
});

describe('payment lookup', () => {
  it('returns the current status', async () => {
    await checkout();
    const { id } = await getOnlyPayment();

    const response = await app.request(`/api/payments/${id}`);

    expect(await response.json()).toMatchObject({ id, status: 'pending' });
  });

  it.each(['not-a-uuid', '00000000-0000-0000-0000-000000000000'])(
    'returns 404 for %s',
    async (id) => {
      expect((await app.request(`/api/payments/${id}`)).status).toBe(404);
    },
  );
});

describe('webhook', () => {
  beforeEach(async () => {
    await checkout();
  });

  it.each([
    ['checkout.session.completed', 'paid', 'paid'],
    ['checkout.session.completed', 'unpaid', 'pending'],
    ['checkout.session.async_payment_succeeded', 'paid', 'paid'],
    ['checkout.session.async_payment_failed', 'unpaid', 'failed'],
    ['checkout.session.expired', 'unpaid', 'expired'],
  ])('%s with payment_status=%s leaves it %s', async (type, payment_status, expected) => {
    expect((await sendWebhook(type, { payment_status })).status).toBe(200);
    expect((await getOnlyPayment()).status).toBe(expected);
  });

  it('ignores repeated and late events', async () => {
    await sendWebhook('checkout.session.completed', { payment_status: 'paid' });
    await sendWebhook('checkout.session.completed', { payment_status: 'paid' });
    await sendWebhook('checkout.session.expired', { payment_status: 'unpaid' });

    expect((await getOnlyPayment()).status).toBe('paid');
  });

  it('rejects a bad or missing signature', async () => {
    const forged = await sendWebhook(
      'checkout.session.completed',
      { payment_status: 'paid' },
      'whsec_wrong',
    );
    const unsigned = await app.request('/api/webhooks/stripe', {
      method: 'POST',
      body: '{}',
    });

    expect(forged.status).toBe(400);
    expect(unsigned.status).toBe(400);
    expect((await getOnlyPayment()).status).toBe('pending');
  });
});
