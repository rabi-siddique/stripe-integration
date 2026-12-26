import { useEffect, useState } from 'react';

type PaymentStatus = 'pending' | 'paid' | 'failed' | 'expired';

const POLL_INTERVAL_MS = 1000;
const MAX_POLLS = 15;

const TEST_CARD_NUMBER = '4242 4242 4242 4242';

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

const PayButton = () => {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // Browser Back from Stripe can restore this page as it was, still loading.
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
    try {
      const response = await fetch('/api/v1/checkout', { method: 'POST' });
      if (!response.ok) throw new Error(`Checkout failed: ${response.status}`);
      const { url } = (await response.json()) as { url: string };
      window.location.assign(url);
    } catch (cause) {
      console.error(cause);
      setError('Could not start the payment. Please try again.');
      setLoading(false);
    }
  };

  return (
    <>
      <button onClick={pay} disabled={loading}>
        {loading ? 'Redirecting…' : 'Pay'}
      </button>
      {error && <p role="alert">{error}</p>}
    </>
  );
};

// Stripe's page is another site, so we can't fill its form, only help with pasting.
const TestCard = () => {
  const [copyLabel, setCopyLabel] = useState('Copy');

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(TEST_CARD_NUMBER);
      setCopyLabel('Copied');
    } catch (cause) {
      console.error(cause);
      setCopyLabel('Copy failed');
    }
  };

  return (
    <section className="test-card">
      <p>
        Test card: <code>{TEST_CARD_NUMBER}</code>{' '}
        <button onClick={copy}>{copyLabel}</button>
      </p>
      <p>Expiry: any future date, e.g. 12/34. CVC: any 3 digits, e.g. 123.</p>
    </section>
  );
};

// The redirect back proves nothing, so show the status the webhook recorded.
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
          {import.meta.env.DEV && <TestCard />}
        </>
      )}
    </main>
  );
};
