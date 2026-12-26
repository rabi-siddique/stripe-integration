import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import Stripe from 'stripe';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/create-app.js';
import { payments } from '../src/schema.js';

type CreateIntent = typeof stripe.paymentIntents.create;

const HOUR_MS = 60 * 60 * 1000;

const client = new PGlite();
const db = drizzle(client);
const stripe = new Stripe('sk_test_fake');
const createIntent = vi.spyOn(stripe.paymentIntents, 'create');
const deps = { db, stripe, webhookSecret: 'whsec_test', webUrl: 'http://web.test' };
const app = createApp({ ...deps, directChargeEnabled: true });
const otherServer = createApp({ ...deps, directChargeEnabled: true });

// Money taken, by Stripe idempotency key. Like Stripe, a known key is not charged again.
const charges = new Map<string, Awaited<ReturnType<CreateIntent>>>();

const chargeLikeStripe = (options?: Stripe.RequestOptions) => {
  const key = options?.idempotencyKey ?? randomUUID();
  const intent =
    charges.get(key) ??
    ({ id: `pi_${charges.size + 1}`, status: 'succeeded' } as Awaited<
      ReturnType<CreateIntent>
    >);
  charges.set(key, intent);
  return intent;
};

const connectionError = () =>
  new Stripe.errors.StripeConnectionError({ type: 'api_error', message: 'Timeout' });

const pay = (key: string, server = app) =>
  server.request('/api/v2/checkout', {
    method: 'POST',
    headers: { 'Idempotency-Key': key },
  });

// The API finishes its work, but the client never hears back the first time.
const loseFirstReply = (send: () => Response | Promise<Response>) => {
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

const sendWebhook = (type: string, metadata: unknown) => {
  const payload = JSON.stringify({
    id: 'evt_1',
    object: 'event',
    type,
    data: { object: { id: 'pi_1', metadata } },
  });
  const signature = stripe.webhooks.generateTestHeaderString({
    payload,
    secret: deps.webhookSecret,
  });
  return app.request('/api/webhooks/stripe', {
    method: 'POST',
    headers: { 'stripe-signature': signature },
    body: payload,
  });
};

beforeAll(() => migrate(db, { migrationsFolder: 'migrations' }));
afterAll(() => client.close());

beforeEach(async () => {
  await db.delete(payments);
  charges.clear();
  createIntent.mockReset();
  createIntent.mockImplementation((async (_params, options) =>
    chargeLikeStripe(options)) as CreateIntent);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('one purchase is charged once', () => {
  it('when a lost reply makes the client retry', async () => {
    const key = randomUUID();

    const response = await retryOnNoReply(loseFirstReply(() => pay(key)));

    expect(response.status).toBe(200);
    expect(charges.size).toBe(1);
    expect(await getStatuses()).toEqual(['paid']);
  });

  it('when the same request reaches two servers at once', async () => {
    const key = randomUUID();

    const responses = await Promise.all([pay(key), pay(key, otherServer)]);

    expect(responses.map(({ status }) => status)).toEqual([200, 200]);
    expect(await responses[0].json()).toEqual(await responses[1].json());
    expect(charges.size).toBe(1);
    expect(await getStatuses()).toEqual(['paid']);
  });

  it('when the first attempt charged but never learned the result', async () => {
    const key = randomUUID();
    createIntent.mockImplementationOnce((async (_params, options) => {
      chargeLikeStripe(options);
      throw connectionError();
    }) as CreateIntent);

    expect((await pay(key)).status).toBe(502);
    expect(await getStatuses()).toEqual(['pending']);

    expect((await pay(key, otherServer)).status).toBe(200);
    expect(charges.size).toBe(1);
    expect(await getStatuses()).toEqual(['paid']);
  });

  it('when the webhook settles it before the retry', async () => {
    const key = randomUUID();
    createIntent.mockRejectedValueOnce(connectionError());
    await pay(key);
    await sendWebhook(
      'payment_intent.succeeded',
      createIntent.mock.calls[0][0].metadata,
    );

    expect((await pay(key)).status).toBe(200);
    expect(createIntent).toHaveBeenCalledTimes(1);
  });
});

it('charges separate purchases separately', async () => {
  await pay(randomUUID());
  await pay(randomUUID());

  expect(charges.size).toBe(2);
  expect(await getStatuses()).toEqual(['paid', 'paid']);
});

it('repeats a decline without charging again', async () => {
  const key = randomUUID();
  createIntent.mockRejectedValueOnce(
    new Stripe.errors.StripeCardError({ type: 'card_error', message: 'Declined' }),
  );

  const first = await pay(key);
  const retry = await pay(key);

  expect([first.status, retry.status]).toEqual([402, 402]);
  expect(await retry.json()).toEqual(await first.json());
  expect(charges.size).toBe(0);
  expect(await getStatuses()).toEqual(['failed']);
});

it('asks the client to wait while the same purchase is still being charged', async () => {
  createIntent.mockRejectedValueOnce(
    new Stripe.errors.StripeAPIError({
      type: 'api_error',
      code: 'idempotency_key_in_use',
      message: 'In progress',
    }),
  );

  const response = await pay(randomUUID());

  expect(response.status).toBe(409);
  expect(response.headers.get('Retry-After')).toBe('1');
  expect(await getStatuses()).toEqual(['pending']);
});

it('does not charge once Stripe may have forgotten the key', async () => {
  const key = randomUUID();
  createIntent.mockRejectedValueOnce(connectionError());
  await pay(key);
  await db.update(payments).set({ createdAt: new Date(Date.now() - 24 * HOUR_MS) });

  expect((await pay(key)).status).toBe(202);
  expect(createIntent).toHaveBeenCalledTimes(1);
  expect(await getStatuses()).toEqual(['pending']);
});

it.each([
  ['missing', undefined],
  ['empty', ''],
  ['too long', 'x'.repeat(256)],
])('rejects a request whose key is %s', async (_case, key) => {
  const response = await app.request('/api/v2/checkout', {
    method: 'POST',
    headers: key === undefined ? {} : { 'Idempotency-Key': key },
  });

  expect(response.status).toBe(400);
  expect(charges.size).toBe(0);
  expect(await getStatuses()).toEqual([]);
});

describe('webhook after an unknown charge result', () => {
  // Stripe echoes back whatever metadata the API sent with the charge.
  const payWithUnknownResult = async () => {
    createIntent.mockRejectedValueOnce(connectionError());
    await pay(randomUUID());
    return createIntent.mock.calls[0][0].metadata;
  };

  it.each([
    ['payment_intent.succeeded', 'paid'],
    ['payment_intent.payment_failed', 'failed'],
  ])('%s marks the payment %s', async (type, expected) => {
    const metadata = await payWithUnknownResult();

    expect((await sendWebhook(type, metadata)).status).toBe(200);
    expect(await getStatuses()).toEqual([expected]);
  });

  it.each([{}, { paymentId: 'not-ours' }])(
    'ignores a charge we did not create: %o',
    async (metadata) => {
      await payWithUnknownResult();

      expect((await sendWebhook('payment_intent.succeeded', metadata)).status).toBe(200);
      expect(await getStatuses()).toEqual(['pending']);
    },
  );
});

it('does not exist unless enabled', async () => {
  expect((await pay(randomUUID(), createApp(deps))).status).toBe(404);
  expect(charges.size).toBe(0);
});
