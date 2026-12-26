import { useEffect, useState } from 'react';

type PaymentStatus = 'pending' | 'paid' | 'failed' | 'expired';

const POLL_INTERVAL_MS = 1000;
const MAX_POLLS = 15;

const STATUS_TEXT: Record<PaymentStatus, string> = {
  pending: 'Waiting for Stripe to confirm the payment…',
  paid: 'Payment received. Thank you!',
  failed: 'The payment failed.',
  expired: 'The checkout expired.',
};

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
      const response = await fetch('/api/checkout', { method: 'POST' });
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

// The redirect back proves nothing, so show the status the webhook recorded.
const PaymentResult = ({ paymentId }: { paymentId: string }) => {
  const [message, setMessage] = useState(STATUS_TEXT.pending);

  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;

    const poll = async (attempt: number) => {
      try {
        const response = await fetch(`/api/payments/${encodeURIComponent(paymentId)}`);
        if (!response.ok) throw new Error(`Lookup failed: ${response.status}`);
        const { status } = (await response.json()) as { status: PaymentStatus };
        if (stopped) return;
        if (status !== 'pending') {
          setMessage(STATUS_TEXT[status]);
        } else if (attempt < MAX_POLLS) {
          timer = window.setTimeout(() => poll(attempt + 1), POLL_INTERVAL_MS);
        } else {
          setMessage('Still not confirmed. Is `stripe listen` running?');
        }
      } catch (cause) {
        console.error(cause);
        if (!stopped) setMessage('Could not load the payment status.');
      }
    };

    void poll(1);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [paymentId]);

  return (
    <>
      <p role="status">{message}</p>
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
