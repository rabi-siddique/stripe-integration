type CheckoutDeps = {
  fetch: typeof fetch;
  // A function because a browser that blocks storage throws on access.
  getStorage: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  createKey: () => string;
  sleep: (ms: number) => Promise<void>;
};

export type PayResult =
  | { kind: 'accepted'; paymentId: string }
  | { kind: 'declined' }
  // The card may or may not have been charged. Paying again is safe.
  | { kind: 'unknown' }
  // Nothing was sent, because the key could not be saved.
  | { kind: 'cannotStart' };

const KEY = 'checkout-idempotency-key';
const UNSETTLED_PAYMENT = 'checkout-unsettled-payment';
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1000;
const TIMEOUT_MS = 30_000;

// The payment status our API sends with each HTTP status.
const PAYMENT_STATUS: Record<number, string> = { 200: 'paid', 202: 'pending', 402: 'failed' };

// Proxies and hosting platforms use these HTTP statuses too, so also check the body.
const readPaymentId = async (response: Response) => {
  const expected = PAYMENT_STATUS[response.status];
  if (!expected) throw new Error(`Checkout replied ${response.status}`);
  const { paymentId, status } = (await response.json()) as Record<string, unknown>;
  if (typeof paymentId !== 'string' || !paymentId || status !== expected) {
    throw new Error(`Checkout replied ${response.status} without a ${expected} payment`);
  }
  return paymentId;
};

export const createCheckout = ({
  fetch,
  getStorage,
  createKey,
  sleep,
}: CheckoutDeps) => {
  // Failing here only leaves an old key behind, which can't cause a second charge.
  const tryStorage = (use: (storage: ReturnType<typeof getStorage>) => void) => {
    try {
      use(getStorage());
    } catch (cause) {
      console.error(cause);
    }
  };

  const forgetKey = () =>
    tryStorage((storage) => {
      storage.removeItem(KEY);
      storage.removeItem(UNSETTLED_PAYMENT);
    });

  // Only our API's 200 and 402 say how the payment ended, so only they drop the key. Any
  // other reply, even a 4xx, says nothing about an earlier attempt that may have charged.
  const send = async (key: string): Promise<PayResult | undefined> => {
    try {
      const response = await fetch('/api/v2/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const paymentId = await readPaymentId(response);
      if (response.status === 202) {
        tryStorage((storage) => storage.setItem(UNSETTLED_PAYMENT, paymentId));
      } else {
        forgetKey();
      }
      return response.status === 402
        ? { kind: 'declined' }
        : { kind: 'accepted', paymentId };
    } catch (cause) {
      console.error(cause);
      return undefined;
    }
  };

  const pay = async (): Promise<PayResult> => {
    let key: string;
    try {
      // Saved before sending, so a refresh mid-payment reuses the key. If it can't be
      // saved, don't charge: a retry after a refresh would charge again.
      const storage = getStorage();
      key = storage.getItem(KEY) ?? createKey();
      storage.setItem(KEY, key);
    } catch (cause) {
      console.error(cause);
      return { kind: 'cannotStart' };
    }

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      if (attempt > 1) await sleep(RETRY_DELAY_MS);
      const result = await send(key);
      if (result) return result;
    }
    return { kind: 'unknown' };
  };

  // Call when a payment reaches a final status, so the next one gets a new key.
  const onSettled = (paymentId: string) =>
    tryStorage((storage) => {
      if (storage.getItem(UNSETTLED_PAYMENT) === paymentId) forgetKey();
    });

  return { pay, onSettled };
};
