# Stripe integration

A Pay button that takes a payment through Stripe's hosted checkout page and records it in Postgres.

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
stripe listen --forward-to localhost:3000/api/webhooks/stripe
```

In another terminal, run `yarn dev`, then open http://localhost:5173.
Pay with card `4242 4242 4242 4242`, any future expiry date and any CVC.

## How it works

1. Pay calls `POST /api/checkout`, which saves a `pending` payment and creates a Stripe session.
2. The browser goes to Stripe's page, where the user pays.
3. Stripe calls `POST /api/webhooks/stripe`, which marks the payment `paid`.
4. The browser returns and shows the status from the database.

The webhook is the source of truth: the user may close the tab before being redirected.

## Commands

| Command | What it does |
|---|---|
| `yarn dev` | Run web and API with reload |
| `yarn test` | API tests (no Docker or Stripe key needed) |
| `yarn typecheck` / `yarn build` | Check types / build the frontend |
| `yarn db:generate` | Create a migration after editing `apps/api/src/schema.ts` |
| `yarn db:migrate` | Apply migrations |
| `yarn db:up` / `yarn db:down` | Start / stop Postgres (data is kept) |
