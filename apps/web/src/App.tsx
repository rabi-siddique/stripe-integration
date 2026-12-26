import { useEffect, useState } from 'react';
import { createCheckout } from './checkout';

type PaymentStatus = 'pending' | 'paid' | 'failed' | 'expired';

const POLL_INTERVAL_MS = 1000;
const MAX_POLLS = 15;

type PaymentResultState = PaymentStatus | 'checking' | 'unreachable' | 'notFound';

const RESULT_TEXT: Record<PaymentResultState, string> = {
  checking: 'Checking your payment…',
  // Some payment methods take days, so waiting longer here would not help.
  pending:
    'Your payment is not confirmed yet. Some payment methods take a few days. ' +
    'You can close this page and check again later.',
  paid: 'Payment received. Thank you!',
  failed: 'The payment failed.',
  expired: 'The checkout expired.',
  unreachable: 'Could not load the payment status.',
  notFound: 'We could not find this payment.',
};

const CAN_CHANGE = new Set<PaymentResultState>(['pending', 'unreachable']);
const IS_FINAL = new Set<PaymentResultState>(['paid', 'failed', 'expired']);

const checkout = createCheckout({
  fetch: window.fetch.bind(window),
  getStorage: () => window.sessionStorage,
  createKey: () => crypto.randomUUID(),
  sleep: (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
});

const ERROR_TEXT = {
  declined: 'Your card was declined. You can try again.',
  unknown:
    'We could not confirm the payment. Press Pay again to check. ' +
    'You will not be charged twice.',
  cannotStart:
    'Could not start the payment. ' +
    'Allow this site to store data in your browser, then try again.',
};

const PayButton = () => {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // Browser Back can restore this page as it was, still loading.
  useEffect(() => {
    const reset = (event: PageTransitionEvent) => {
      if (event.persisted) setLoading(false);
    };
    window.addEventListener('pageshow', reset);
    return () => window.removeEventListener('pageshow', reset);
  }, []);

  const pay = async () => {
    setLoading(true);
    setError('');
    const result = await checkout.pay();
    if (result.kind === 'accepted') {
      window.location.assign(`/?payment=${result.paymentId}`);
      return;
    }
    setError(ERROR_TEXT[result.kind]);
    setLoading(false);
  };

  return (
    <>
      {/* Charges right away, so show the price. Set by PRICE in the API. */}
      <button onClick={pay} disabled={loading}>
        {loading ? 'Paying…' : 'Pay $100'}
      </button>
      {error && <p role="alert">{error}</p>}
    </>
  );
};

// The URL proves nothing, so show the status saved in the database.
const PaymentResult = ({ paymentId }: { paymentId: string }) => {
  const [result, setResult] = useState<PaymentResultState>('checking');
  const [round, setRound] = useState(1);

  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;

    const checkOnce = async (): Promise<PaymentResultState> => {
      try {
        const response = await fetch(`/api/payments/${encodeURIComponent(paymentId)}`);
        if (response.status === 404) return 'notFound';
        if (!response.ok) throw new Error(`Lookup failed: ${response.status}`);
        const { status } = (await response.json()) as { status: PaymentStatus };
        return status;
      } catch (cause) {
        console.error(cause);
        return 'unreachable';
      }
    };

    const poll = async (attempt: number) => {
      const latest = await checkOnce();
      if (stopped) return;
      if (CAN_CHANGE.has(latest) && attempt < MAX_POLLS) {
        timer = window.setTimeout(() => poll(attempt + 1), POLL_INTERVAL_MS);
      } else {
        if (IS_FINAL.has(latest)) checkout.onSettled(paymentId);
        setResult(latest);
      }
    };

    setResult('checking');
    void poll(1);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [paymentId, round]);

  return (
    <>
      <p role="status">{RESULT_TEXT[result]}</p>
      {CAN_CHANGE.has(result) && (
        <p>
          <button onClick={() => setRound(round + 1)}>Check again</button>
        </p>
      )}
      {import.meta.env.DEV && result === 'pending' && (
        <p>
          Dev hint: is <code>stripe listen</code> running?
        </p>
      )}
      <a href="/">Back</a>
    </>
  );
};

export const App = () => {
  const params = new URLSearchParams(window.location.search);
  const paymentId = params.get('payment');

  return (
    <main>
      <h1>Test product</h1>
      {paymentId ? (
        <PaymentResult paymentId={paymentId} />
      ) : (
        <>
          {params.has('cancelled') && <p role="status">Payment cancelled.</p>}
          <PayButton />
        </>
      )}
    </main>
  );
};
