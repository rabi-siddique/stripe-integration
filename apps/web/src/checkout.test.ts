import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCheckout } from './checkout';

type Reply = { status: number; body?: object } | 'no reply';

const paid: Reply = { status: 200, body: { paymentId: 'p1', status: 'paid' } };
const unsettled: Reply = { status: 202, body: { paymentId: 'p1', status: 'pending' } };
const declined: Reply = { status: 402, body: { paymentId: 'p1', status: 'failed' } };

// Each call to the API takes the next reply. `keysSent` lists the keys the API received.
const setup = (...replies: Reply[]) => {
  const keysSent: (string | null)[] = [];
  const saved = new Map<string, string>();
  const storage = {
    getItem: (name: string) => saved.get(name) ?? null,
    setItem: (name: string, value: string) => void saved.set(name, value),
    removeItem: (name: string) => void saved.delete(name),
  };
  const getStorage = vi.fn(() => storage);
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
      getStorage,
      createKey: () => `key-${(keysCreated += 1)}`,
      sleep: async () => {},
    });

  return { openPage, keysSent, storage, getStorage };
};

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('keeps the key while the card may have been charged', () => {
  it.each<[string, Reply]>([
    ['no reply', 'no reply'],
    ['409', { status: 409 }],
    ['502', { status: 502 }],
  ])('retries with it after %s', async (_case, reply) => {
    const { openPage, keysSent } = setup(reply, paid);

    expect(await openPage().pay()).toEqual({ kind: 'accepted', paymentId: 'p1' });
    expect(keysSent).toEqual(['key-1', 'key-1']);
  });

  it.each([400, 404, 429])('when a lost reply is followed by a %i', async (status) => {
    const { openPage, keysSent } = setup('no reply', { status }, { status }, paid);
    const { pay } = openPage();

    expect(await pay()).toEqual({ kind: 'unknown' });
    expect(await pay()).toEqual({ kind: 'accepted', paymentId: 'p1' });
    expect(new Set(keysSent)).toEqual(new Set(['key-1']));
  });

  // For example, a hosting platform can answer 402 when a deployment is disabled.
  it.each<[string, Reply]>([
    ['402 without a payment', { status: 402, body: { error: 'Disabled' } }],
    ['200 without a payment', { status: 200, body: {} }],
    ['200 without a payment id', { status: 200, body: { status: 'paid' } }],
    ['402 for a paid payment', { status: 402, body: { paymentId: 'p1', status: 'paid' } }],
  ])('when a lost reply is followed by a %s', async (_case, reply) => {
    const { openPage, keysSent } = setup('no reply', reply, reply, paid);
    const { pay } = openPage();

    expect(await pay()).toEqual({ kind: 'unknown' });
    expect(await pay()).toEqual({ kind: 'accepted', paymentId: 'p1' });
    expect(new Set(keysSent)).toEqual(new Set(['key-1']));
  });

  it('after giving up and refreshing the page', async () => {
    const { openPage, keysSent } = setup('no reply', 'no reply', 'no reply', paid);

    expect(await openPage().pay()).toEqual({ kind: 'unknown' });
    expect(await openPage().pay()).toEqual({ kind: 'accepted', paymentId: 'p1' });
    expect(new Set(keysSent)).toEqual(new Set(['key-1']));
  });

  it('until an unsettled payment settles', async () => {
    const { openPage, keysSent } = setup(unsettled, unsettled);
    const { pay, onSettled } = openPage();

    await pay();
    onSettled('another-payment');
    await pay();

    expect(keysSent).toEqual(['key-1', 'key-1']);
  });
});

describe('uses a new key for the next purchase', () => {
  it.each<[string, Reply, string]>([
    ['paid', paid, 'accepted'],
    ['declined', declined, 'declined'],
  ])('once the last one was %s', async (_case, reply, kind) => {
    const { openPage, keysSent } = setup(reply, paid);
    const { pay } = openPage();

    expect((await pay()).kind).toBe(kind);
    await pay();
    expect(keysSent).toEqual(['key-1', 'key-2']);
  });

  it('once the status page sees the last one settle', async () => {
    const { openPage, keysSent } = setup(unsettled, paid);

    await openPage().pay();
    openPage().onSettled('p1');
    await openPage().pay();

    expect(keysSent).toEqual(['key-1', 'key-2']);
  });
});

describe('when browser storage fails', () => {
  it('does not charge if storage is blocked', async () => {
    const { openPage, keysSent, getStorage } = setup();
    getStorage.mockImplementation(() => {
      throw new Error('SecurityError');
    });
    const { pay, onSettled } = openPage();

    expect(await pay()).toEqual({ kind: 'cannotStart' });
    expect(() => onSettled('p1')).not.toThrow();
    expect(keysSent).toEqual([]);
  });

  it('does not charge if the key cannot be saved', async () => {
    const { openPage, keysSent, storage } = setup();
    storage.setItem = () => {
      throw new Error('QuotaExceededError');
    };

    expect(await openPage().pay()).toEqual({ kind: 'cannotStart' });
    expect(keysSent).toEqual([]);
  });

  it('still reports a successful payment', async () => {
    const { openPage, storage } = setup(paid);
    storage.removeItem = () => {
      throw new Error('SecurityError');
    };

    expect(await openPage().pay()).toEqual({ kind: 'accepted', paymentId: 'p1' });
  });
});
