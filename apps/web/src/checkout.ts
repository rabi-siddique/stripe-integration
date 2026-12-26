type CheckoutDeps = {
  fetch: typeof fetch;
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  createKey: () => string;
  sleep: (ms: number) => Promise<void>;
};

export type CheckoutResult =
  | { kind: 'accepted'; paymentId: string }
  | { kind: 'declined' }
  | { kind: 'rejected' }
  // The card may or may not have been charged. Calling again is safe.
  | { kind: 'unknown' };

const STORAGE_KEY = 'checkout-idempotency-key';
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1000;
const TIMEOUT_MS = 30_000;

export const createCheckout = ({ fetch, storage, createKey, sleep }: CheckoutDeps) => {
  // Undefined means we can't tell what happened, so the same key must be retried.
  const send = async (key: string): Promise<CheckoutResult | undefined> => {
    try {
      const response = await fetch('/api/v2/checkout', {
        method: 'POST',
        headers: { 'Idempotency-Key': key },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status === 409 || response.status >= 500) return undefined;
      if (response.status === 402) {
        storage.removeItem(STORAGE_KEY);
        return { kind: 'declined' };
      }
      if (!response.ok) {
        storage.removeItem(STORAGE_KEY);
        return { kind: 'rejected' };
      }
      const { paymentId } = (await response.json()) as { paymentId: string };
      // 202 is not settled yet, so keep the key: paying again must not charge again.
      if (response.status === 200) storage.removeItem(STORAGE_KEY);
      return { kind: 'accepted', paymentId };
    } catch (cause) {
      console.error(cause);
      return undefined;
    }
  };

  return async (): Promise<CheckoutResult> => {
    // Saved before sending, so a refresh mid-payment reuses the key.
    const key = storage.getItem(STORAGE_KEY) ?? createKey();
    storage.setItem(STORAGE_KEY, key);

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      if (attempt > 1) await sleep(RETRY_DELAY_MS);
      const result = await send(key);
      if (result) return result;
    }
    return { kind: 'unknown' };
  };
};
