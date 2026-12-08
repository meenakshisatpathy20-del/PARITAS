import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createParitasServer, verifyRazorpay, verifyStripe } from '../server/index.mjs';
import { LiveStore, labEvents, applyEvent } from '../src/engine/live.js';
import { scoreLab, labDataset } from '../src/engine/index.js';

async function start(env = {}) {
  const { server, store } = createParitasServer({ dataFile: null, env, tickMs: 5, batch: 200 });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, store, base, close: () => new Promise((ok) => server.close(ok)) };
}
const post = (url, body, headers = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('live store streaming a sale day finds the same faults as the file check', () => {
  for (const seed of [11, 202, 3003]) {
    const store = new LiveStore();
    const { events } = labEvents(seed);
    for (const e of events) applyEvent(store, e);
    const truth = labDataset(seed).lab.truth;
    const s = scoreLab(truth, store.report().trace.causes);
    assert.equal(s.caught, s.total, `seed ${seed}`);
    assert.equal(s.falseAlarms.length, 0, `seed ${seed}`);
    assert.ok(!JSON.stringify(store.summary()).includes('cus_'), 'summary has no customer IDs');
  }
});

test('server: health, simulate, live summary, export', async () => {
  const s = await start();
  try {
    assert.equal((await (await fetch(s.base + '/api/health')).json()).service, 'paritas');
    assert.equal((await post(s.base + '/api/simulate', { seed: 4242 })).status, 202);
    let live;
    for (let i = 0; i < 100; i++) { live = await (await fetch(s.base + '/api/live')).json(); if (live.simulation && !live.simulation.running) break; await new Promise((r) => setTimeout(r, 20)); }
    assert.equal(live.ready, true);
    assert.ok(live.received > 400);
    assert.ok(live.causes.length >= 2);
    const ex = await (await fetch(s.base + '/api/export')).json();
    assert.match(ex.ordersText, /^order_id,/);
    const page = await fetch(s.base + '/');
    assert.match(await page.text(), /Paritas/);
    assert.equal((await fetch(s.base + '/../package.json')).status, 404);
    assert.equal((await fetch(s.base + '/data/live.json')).status, 404);
  } finally { await s.close(); }
});

test('server: Razorpay and Stripe webhooks with signatures', async () => {
  const s = await start({ RAZORPAY_WEBHOOK_SECRET: 'rz_secret', STRIPE_WEBHOOK_SECRET: 'whsec_test' });
  try {
    const rz = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_A1', amount: 49900, currency: 'INR', status: 'captured', method: 'upi', notes: { order_id: 'ORD-1' }, created_at: 1764900000 } } } });
    assert.equal((await post(s.base + '/api/webhooks/razorpay', rz, { 'x-razorpay-signature': 'bad' })).status, 401);
    const sig = createHmac('sha256', 'rz_secret').update(rz).digest('hex');
    assert.equal((await post(s.base + '/api/webhooks/razorpay', rz, { 'x-razorpay-signature': sig })).status, 200);
    assert.equal(s.store.payments.get('pay_A1').order_id, 'ORD-1');

    const st = JSON.stringify({ type: 'payment_intent.succeeded', data: { object: { object: 'payment_intent', id: 'pi_9', amount: 2500, amount_received: 2500, currency: 'usd', created: 1764900100, payment_method_types: ['card'], metadata: { order_id: 'ORD-2' } } } });
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac('sha256', 'whsec_test').update(`${t}.${st}`).digest('hex');
    assert.equal((await post(s.base + '/api/webhooks/stripe', st, { 'stripe-signature': `t=${t},v1=deadbeef` })).status, 400);
    assert.equal((await post(s.base + '/api/webhooks/stripe', st, { 'stripe-signature': `t=${t},v1=${v1}` })).status, 200);
    assert.equal(s.store.payments.get('pi_9').status, 'captured');
    assert.equal(s.store.payments.get('pi_9').currency, 'USD');
  } finally { await s.close(); }
});

test('server: API key protects app and CI endpoints; bad input gets a clear error', async () => {
  const s = await start({ PARITAS_API_KEY: 'k1' });
  try {
    assert.equal((await post(s.base + '/api/deploys', { service: 'checkout-api', version: 'v2' })).status, 401);
    assert.equal((await post(s.base + '/api/deploys', { service: 'checkout-api', version: 'v2' }, { authorization: 'Bearer k1' })).status, 200);
    const bad = await post(s.base + '/api/orders', { amount: 10 }, { authorization: 'Bearer k1' });
    assert.equal(bad.status, 422);
    assert.match((await bad.json()).error, /order_id/);
    assert.equal((await post(s.base + '/api/orders', '{not json', { authorization: 'Bearer k1' })).status, 400);
  } finally { await s.close(); }
});

test('signature helpers', () => {
  assert.equal(verifyRazorpay('x', undefined, 's'), false);
  assert.equal(verifyRazorpay('x', 'anything', ''), true);
  const t = 1000;
  const v1 = createHmac('sha256', 's').update(`${t}.x`).digest('hex');
  assert.equal(verifyStripe('x', `t=${t},v1=${v1}`, 's', t * 1000), true);
  assert.equal(verifyStripe('x', `t=${t},v1=${v1}`, 's', (t + 600) * 1000), false);
});

test('server: posts one alert per new root cause to ALERT_WEBHOOK_URL; webhook emails are scrubbed', async () => {
  const { createServer } = await import('node:http');
  const got = [];
  const hook = createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { got.push(JSON.parse(b)); res.end('ok'); }); });
  await new Promise((ok) => hook.listen(0, '127.0.0.1', ok));
  const s = await start({ ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/` });
  try {
    await post(s.base + '/api/simulate', { seed: 777 });
    for (let i = 0; i < 100 && got.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 2600));
    assert.ok(got.length >= 1, 'no alert');
    assert.match(got[0].text, /Paritas/);
    const keys = got.map((g) => g.text.split('\n')[0]);
    assert.equal(new Set(keys).size, keys.length, 'duplicate alerts');

    const rz = { event: 'payment.captured', payload: { payment: { entity: { id: 'pay_P1', amount: 100, currency: 'INR', status: 'captured', email: 'Asha@Example.com', notes: { order_id: 'O1' } } } } };
    await post(s.base + '/api/webhooks/razorpay', rz);
    assert.match(s.store.payments.get('pay_P1').customer_id, /^cus_[0-9a-f]{10}$/);
  } finally { await s.close(); await new Promise((ok) => hook.close(ok)); }
});
