// Shows one purchase being charged twice because the first response got lost.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import Stripe from 'stripe';
import { requireEnv } from '../src/require-env.js';

type PayResponse = { paymentIntentId: string };

const API_PORT = 3100;
const API_URL = `http://localhost:${API_PORT}`;
const MAX_ATTEMPTS = 3;

const stripe = new Stripe(requireEnv(process.env, 'STRIPE_SECRET_KEY'));

const startApi = async () => {
  const api = spawn(process.execPath, ['--import', 'tsx', 'src/node.ts'], {
    env: { ...process.env, PORT: String(API_PORT), ENABLE_DIRECT_CHARGE: 'true' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  for (let i = 0; i < 50; i += 1) {
    if (api.exitCode !== null) throw new Error('The API stopped while starting');
    const healthy = await fetch(`${API_URL}/api/health`).then(
      (response) => response.ok,
      () => false,
    );
    if (healthy) return api;
    await sleep(100);
  }
  api.kill();
  throw new Error('The API did not start');
};

// A network that loses the first reply. The API has already charged by then.
const startFlakyNetwork = async (charges: string[]) => {
  const network = createServer(async (request, response) => {
    try {
      const reply = await fetch(`${API_URL}${request.url}`, { method: request.method });
      const body = await reply.text();
      if (reply.ok) charges.push((JSON.parse(body) as PayResponse).paymentIntentId);
      if (reply.ok && charges.length === 1) {
        console.log('  API:     charged the card, but the reply is lost');
        response.destroy();
        return;
      }
      response.writeHead(reply.status).end(body);
    } catch (error) {
      console.error(error);
      response.writeHead(502).end();
    }
  });
  await once(network.listen(0, '127.0.0.1'), 'listening');
  return network;
};

const payWithRetry = async (url: string) => {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    console.log(`  Client:  POST /api/v2/checkout (attempt ${attempt})`);
    let response: Response;
    try {
      response = await fetch(url, { method: 'POST' });
    } catch {
      console.log('  Client:  no reply. Did it work? Retrying');
      continue;
    }
    if (!response.ok) {
      throw new Error(`Payment failed: ${response.status} ${await response.text()}`);
    }
    console.log('  Client:  success. I think I paid $100 once');
    return;
  }
  throw new Error('No reply after all attempts');
};

const charges: string[] = [];
const api = await startApi();
try {
  const network = await startFlakyNetwork(charges);
  try {
    const { port } = network.address() as AddressInfo;
    console.log('\nOne purchase of $100:');
    await payWithRetry(`http://127.0.0.1:${port}/api/v2/checkout`);
  } finally {
    network.close();
  }
} finally {
  api.kill();
}

console.log('\nWhat Stripe says:');
const intents = await Promise.all(charges.map((id) => stripe.paymentIntents.retrieve(id)));
for (const { id, status, amount_received } of intents) {
  console.log(`  ${id}  ${status}  $${amount_received / 100}`);
}
const total = intents.reduce((sum, intent) => sum + intent.amount_received, 0);
console.log(`  Total charged: $${total / 100}\n`);

if (new Set(charges).size !== 2 || total !== 20_000) {
  throw new Error('Expected two separate $100 charges');
}
