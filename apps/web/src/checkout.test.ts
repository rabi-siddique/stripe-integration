import { beforeEach, expect, it, vi } from 'vitest';
import { createCheckout } from './checkout';

type Reply = { status: number; body?: object } | 'no reply';

const paid: Reply = { status: 200, body: { paymentId: 'p1' } };

// Each call to the API takes the next reply. Returns the keys the API received.
const setup = (...replies: Reply[]) => {
  const keysSent: (string | null)[] = [];
  const saved = new Map<string, string>();
  let keysCreated = 0;

  const openPage = () =>
    createCheckout({
      fetch: async (_url, init) => {
        keysSent.push(new Headers(init?.headers).get('Idempotency-Key'));
        const reply = replies.shift();
        if (!reply) throw new Error('Unexpected request');
        if (reply === 'no reply') throw new TypeError('Failed to fetch');
        return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status });
      },
      storage: {
        getItem: (name) => saved.get(name) ?? null,
        setItem: (name, value) => void saved.set(name, value),
        removeItem: (name) => void saved.delete(name),
      },
      createKey: () => `key-${(keysCreated += 1)}`,
      sleep: async () => {},
    });

  return { openPage, keysSent };
};

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

it.each<[string, Reply]>([
  ['no reply', 'no reply'],
  ['409 (still being charged)', { status: 409 }],
  ['502 (result unknown)', { status: 502 }],
])('retries with the same key after %s', async (_case, reply) => {
  const { openPage, keysSent } = setup(reply, paid);

  expect(await openPage()()).toEqual({ kind: 'accepted', paymentId: 'p1' });
  expect(keysSent).toEqual(['key-1', 'key-1']);
});

it('reuses the key after giving up and refreshing the page', async () => {
  const { openPage, keysSent } = setup('no reply', 'no reply', 'no reply', paid);

  expect(await openPage()()).toEqual({ kind: 'unknown' });
  expect(await openPage()()).toEqual({ kind: 'accepted', paymentId: 'p1' });
  expect(new Set(keysSent)).toEqual(new Set(['key-1']));
});

it('reuses the key while a payment is not settled', async () => {
  const { openPage, keysSent } = setup(
    { status: 202, body: { paymentId: 'p1' } },
    paid,
  );
  const checkout = openPage();

  expect(await checkout()).toEqual({ kind: 'accepted', paymentId: 'p1' });
  await checkout();
  expect(keysSent).toEqual(['key-1', 'key-1']);
});

it.each<[string, Reply, string]>([
  ['paid', paid, 'accepted'],
  ['declined', { status: 402 }, 'declined'],
  ['rejected', { status: 400 }, 'rejected'],
])('uses a new key once the last payment was %s', async (_case, reply, kind) => {
  const { openPage, keysSent } = setup(reply, paid);
  const checkout = openPage();

  expect((await checkout()).kind).toBe(kind);
  await checkout();
  expect(keysSent).toEqual(['key-1', 'key-2']);
});
