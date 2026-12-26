# v2 checkout

`POST /api/v2/checkout` charges $100 to Stripe's test card right away, with no payment page. It exists to test how to avoid double charges.

The Pay button uses it. It is off unless `ENABLE_DIRECT_CHARGE=true` is set in `.env`, and only works with a Stripe test key.

## Request

The client sends one header and no body:

```
Idempotency-Key: 1f0c2c0e-6d0c-4b43-9a57-1f3f0c1b7a52
```

The frontend creates the key in [`checkout.ts`](../apps/web/src/checkout.ts) and keeps it in `sessionStorage` until the payment is paid or declined. That way a page refresh in the middle of a payment reuses it. If the key can't be saved, the frontend doesn't send the payment.

| Situation | Key |
|---|---|
| New purchase | New |
| No reply, or any reply except 200 and 402 | **Same**. Even a 404 or 429 says nothing about an earlier attempt that may have charged. |
| A 200 or 402 whose body isn't from our API, such as a hosting platform's 402 page | **Same**, for the same reason |
| 202, then the status page sees it paid or failed | New for the next purchase |
| Card declined, and the user tries again | New, because the old key keeps returning the decline |

## Replies

| Status | Meaning | What the client should do |
|---|---|---|
| 200 | Paid | Done |
| 202 | Not settled yet | Check `GET /api/payments/:id` later |
| 400 | Key missing or too long. A bug in the client. | Keep the key |
| 402 | Card declined | Start again with a new key |
| 409 | The same purchase is being charged right now | Retry with the same key after `Retry-After` seconds |
| 502 | We don't know if the charge worked | Retry with the same key |

## How one purchase is charged once

```mermaid
flowchart TD
    A[Request with key] --> B[Insert payment, unless the key exists]
    B --> C{Payment status?}
    C -->|paid or failed| D[Return the saved result]
    C -->|pending, under 23 hours old| E[Charge, with our payment ID as Stripe's key]
    C -->|pending, older| F[Return 202, don't charge]
    E --> G[Save and return the result]
```

- **Several servers:** a unique constraint in Postgres lets only one request create the payment.
- **A crash after charging:** the payment is still `pending`, so a retry calls Stripe again. Stripe sees the same key and returns the first charge instead of making another.
- **Nobody retries:** the `payment_intent` webhook settles the payment.
- **Why 23 hours:** Stripe may forget a key after 24 hours, and would then charge again.

## Fixed in the backend for now

With one product and one test card, the user has nothing to choose.

| Detail | Now | In a real app |
|---|---|---|
| Product | Fixed | Sent by the frontend |
| Price | Fixed | Still looked up by the backend. A user could edit a price sent by the frontend. |
| Card | Stripe's test card, `pm_card_visa` | The frontend sends a Stripe ID for a saved card, and the backend checks who owns it. Never the card number. |

## Not covered yet

- **Two tabs:** each creates its own key, so they count as two purchases. This needs order IDs.
- **An old key can outlive its payment:** after a 202, this happens if the user leaves the status page before the payment settles, or the browser can't save the payment ID. The next Pay then shows the earlier payment's result. It never charges twice.
- **Same key, different request:** should be rejected once the request has a body.
- **Keys per user:** keys should be unique per user once there are accounts.
- **Payments stuck on `pending`:** this happens if the server crashes before charging and nobody retries, or if Stripe never settles an unclear result. A real app would run a job that checks old `pending` payments with Stripe.
