# Stripe integration

A Pay button that charges a Stripe test card and records the payment in Postgres.

I built this repo to experiment with the ideas in my blog post, [Designing Idempotent APIs: How to Prevent Duplicate Payments](https://rabisiddique.medium.com/designing-idempotent-apis-how-to-prevent-duplicate-payments-39dcfc5309a2). It doesn't implement everything in the post: payload hashes, keys per user, and the reconciliation job are left out.

- `apps/web`: React + Vite
- `apps/api`: Hono + Drizzle

## Setup

Needs Node 22.12+, Yarn 4, Docker, and the Stripe CLI (`brew install stripe/stripe-cli/stripe`).

```sh
yarn install
cp .env.example .env   # then add your sk_test_ key
yarn db:up
yarn db:migrate
```

Forward Stripe's webhooks to your machine, and copy the `whsec_...` it prints into `.env`:

```sh
stripe login
stripe listen \
  --events checkout.session.completed,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed,checkout.session.expired,payment_intent.succeeded,payment_intent.payment_failed \
  --forward-to localhost:3000/api/webhooks/stripe
```

In another terminal, run `yarn dev`, then open http://localhost:5173.
Pay charges Stripe's test card right away, so there is no card to enter.

## How it works

The Pay button uses v2, `POST /api/v2/checkout`. It charges right away and is safe to retry. See [v2 checkout](docs/v2-checkout.md).

### v1: Stripe's checkout page

v1 still works, but no button uses it.

`POST /api/v1/checkout` does not charge anyone. It creates a Stripe checkout page and returns its link. Stripe charges the card when the user pays on that page, then tells the API through a webhook.

```mermaid
sequenceDiagram
    actor User
    participant Web
    participant API
    participant DB as Postgres
    participant Stripe

    User->>Web: Click Pay
    Web->>API: POST /api/v1/checkout
    API->>DB: Insert pending payment
    API->>Stripe: Create checkout session
    Stripe-->>API: Session id and URL
    API->>DB: Save session id
    API-->>Web: Checkout URL
    Web->>Stripe: Redirect to checkout page
    User->>Stripe: Enter card and pay
    Note over Stripe: The card is charged here
    Stripe->>API: POST /api/webhooks/stripe
    API->>DB: Mark payment paid
    Stripe-->>Web: Redirect back
    Web->>API: GET /api/payments/:id (repeats while pending)
    API-->>Web: Payment status
```

- **The webhook is the source of truth.** The user may close the tab before being redirected, and the redirect can arrive before the webhook.
- **If checkout can't start,** the payment is marked `failed` and the API returns a 502.

### v1 limits

- Every call to `POST /api/v1/checkout` creates a new payment, so a second tab or a retry creates another one.
- Cancelling leaves the payment `pending` until Stripe expires the session (24 hours by default).

See also: [who handles what](docs/who-handles-what.md), [v2 checkout](docs/v2-checkout.md), [database schema](docs/diagrams/db-schema.md).

## Commands

| Command | What it does |
|---|---|
| `yarn dev` | Run web and API with reload |
| `yarn test` | API and frontend tests (no Docker or Stripe key needed) |
| `yarn typecheck` / `yarn build` | Check types / build the frontend |
| `yarn db:generate` | Create a migration after editing `apps/api/src/schema.ts` |
| `yarn db:migrate` | Apply migrations |
| `yarn db:up` / `yarn db:down` | Start / stop Postgres (data is kept) |
