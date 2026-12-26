# Why v2 checkout takes nothing from the frontend

`POST /api/v2/checkout` has no request body. The $100 price and the test card are fixed in [`direct-charge.ts`](../apps/api/src/direct-charge.ts).

That's fine for now: v2 exists to test double charges, and with one product and one test card there is nothing for the user to choose.

| Detail | Now | In a real app |
|---|---|---|
| Product | Fixed in the backend | Sent by the frontend |
| Price | Fixed in the backend | Still looked up by the backend. A user could edit a price sent by the frontend. |
| Card | Stripe's test card, `pm_card_visa` | The frontend sends a Stripe ID for a saved card, and the backend checks who owns it. Never the card number. |
| Idempotency key | Not used yet, so a retry charges again | Sent by the frontend, with the same value on every retry |

The idempotency key is the one detail the experiment will need. Without it, a retry looks the same as a new purchase.
