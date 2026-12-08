// Blind Lab: generates a realistic sale day, secretly injects 2–3 payment faults,
// and keeps the ground truth aside so Paritas can be scored without seeing it.

const MIN = 60 * 1000;

export const FAULTS = {
  webhook_outage: { label: 'Webhook outage after a deploy', rule: 'R1' },
  missing_idempotency: { label: 'Retries without an idempotency key', rule: 'R2' },
  float_bug: { label: 'Money stored as float (₹0.01 drift)', rule: 'R3' },
  trusting_redirect: { label: 'Order marked paid from the redirect', rule: 'R4' },
  late_upi: { label: 'Late UPI success after the order failed', rule: 'R5' },
  stuck_refunds: { label: 'Refunds never sent to the gateway', rule: 'R6' }
};

export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pad = (n) => String(n).padStart(2, '0');
export function stamp(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const SERVICES = ['checkout-api', 'catalog', 'search', 'cart', 'notifications'];

export function generateSaleDay(seed = Date.now() % 1e9, opts = {}) {
  const r = rng(seed);
  const pick = (arr) => arr[Math.floor(r() * arr.length)];
  const between = (a, b) => a + Math.floor(r() * (b - a + 1));
  const shuffle = (arr) => { const a = [...arr]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

  const day = new Date(2026, 11, 5);                       // 5 Dec 2026, local time
  const open = new Date(2026, 11, 5, 10, 0, 0).getTime();
  const close = new Date(2026, 11, 5, 22, 0, 0).getTime();
  const nOrders = opts.orders ?? 400;

  const faultCount = opts.faultCount ?? between(2, 3);
  let faults = opts.faults ?? shuffle(Object.keys(FAULTS)).slice(0, faultCount);
  // On-call drill: every day has a checkout outage behind one of the deploys.
  if (opts.withOutage && !faults.includes('webhook_outage')) faults = ['webhook_outage', ...faults.slice(0, faults.length - 1)];
  const has = (f) => faults.includes(f);

  // Deploys: a culprit (only if the outage fault is in play) plus decoys far from it.
  const deploys = [];
  let outage = null;
  if (has('webhook_outage')) {
    const t = open + between(150, 540) * MIN;              // 12:30–19:00
    deploys.push({ time: t, service: 'checkout-api', version: `v2.${between(3, 9)}` });
    // Hard days: an unrelated service ships AFTER the culprit, right before the spike.
    // "Blame the latest deploy" falls for it; the evidence score should not.
    const hard = opts.hard ?? r() < 0.5;
    const start = t + (hard ? between(9, 14) : between(2, 6)) * MIN;
    outage = { start, end: start + 20 * MIN, hard };
    if (hard) deploys.push({ time: start - between(2, 5) * MIN, service: pick(['search', 'notifications', 'catalog']), version: `v${between(1, 4)}.${between(0, 9)}`, nearDecoy: true });
  }
  const decoyCount = between(2, 3);
  let guard = 0;
  const base = deploys.length;
  while (deploys.length < decoyCount + base && guard++ < 200) {
    const t = open + between(20, 700) * MIN;
    if (outage && Math.abs(t - outage.start) < 120 * MIN) continue;
    if (deploys.some((d) => Math.abs(d.time - t) < 60 * MIN)) continue;  // near decoy is already within 120 min of the outage
    const svc = pick(SERVICES.filter((s) => s !== 'checkout-api'));
    deploys.push({ time: t, service: svc, version: `v${between(1, 4)}.${between(0, 9)}` });
  }
  deploys.sort((a, b) => a.time - b.time);

  // Base orders: evenly spread, realistic amounts and methods.
  const orders = [];
  const payments = [];
  let payN = 0;
  const payId = () => 'pay_' + (seed % 100000).toString(36).toUpperCase() + (++payN).toString(36).toUpperCase().padStart(4, '0');
  for (let i = 0; i < nOrders; i++) {
    const t = open + Math.floor(((i + r() * 0.9) / nOrders) * (close - open));
    const rupees = between(199, 4999);
    const m = r();
    const method = m < 0.6 ? 'upi' : m < 0.9 ? 'card' : 'netbanking';
    const order = { order_id: 'ORD-' + (10000 + i), created_at: t, customer_id: 'cus_' + between(1000, 9999), amount: rupees * 100, currency: 'INR', status: 'paid' };
    const pay = { payment_id: payId(), order_id: order.order_id, created_at: t + between(4, 90) * 1000, amount: rupees * 100, currency: 'INR', status: 'captured', method, refund_amount: 0, refund_status: '' };
    // Normal life: some genuine failures and genuine, completed refunds (must NOT be flagged).
    const roll = r();
    if (roll < 0.04) { order.status = 'failed'; pay.status = 'failed'; }
    else if (roll < 0.06) { order.status = 'refunded'; pay.status = 'refunded'; pay.refund_amount = pay.amount; pay.refund_status = 'processed'; }
    orders.push(order);
    payments.push(pay);
  }
  const payOf = new Map(payments.map((p) => [p.order_id, p]));
  const taken = new Set();
  const clean = (o) => o.status === 'paid' && !taken.has(o.order_id) && (!outage || o.created_at < outage.start - 5 * MIN || o.created_at > outage.end + 5 * MIN);
  const take = (n, filter = () => true, spacingMin = 0) => {
    const chosen = [];
    for (const o of shuffle(orders)) {
      if (chosen.length >= n) break;
      if (!clean(o) || !filter(o)) continue;
      if (spacingMin && chosen.some((c) => Math.abs(c.created_at - o.created_at) < spacingMin * MIN)) continue;
      chosen.push(o); taken.add(o.order_id);
    }
    return chosen;
  };

  const truth = [];

  if (outage) {
    const hit = orders.filter((o) => o.created_at >= outage.start && o.created_at <= outage.end && o.status === 'paid');
    hit.forEach((o) => { o.status = 'failed'; taken.add(o.order_id); });
    truth.push({ fault: 'webhook_outage', count: hit.length, deploy: deploys.find((d) => d.service === 'checkout-api'), hard: outage.hard });
  }
  if (has('missing_idempotency')) {
    const hit = take(between(3, 6));
    hit.forEach((o) => {
      const first = payOf.get(o.order_id);
      payments.push({ ...first, payment_id: payId(), created_at: first.created_at + between(5, 40) * 1000 });
    });
    truth.push({ fault: 'missing_idempotency', count: hit.length });
  }
  if (has('float_bug')) {
    const hit = take(between(4, 8));
    hit.forEach((o) => { payOf.get(o.order_id).amount += r() < 0.5 ? 1 : -1; });
    truth.push({ fault: 'float_bug', count: hit.length });
  }
  if (has('trusting_redirect')) {
    const hit = take(between(2, 5));
    hit.forEach((o) => { payOf.get(o.order_id).status = 'failed'; });
    truth.push({ fault: 'trusting_redirect', count: hit.length });
  }
  if (has('late_upi')) {
    const hit = take(between(3, 6), (o) => payOf.get(o.order_id).method === 'upi', 45);
    hit.forEach((o) => { o.status = 'failed'; payOf.get(o.order_id).created_at = o.created_at + between(12, 40) * MIN; });
    truth.push({ fault: 'late_upi', count: hit.length });
  }
  if (has('stuck_refunds')) {
    const hit = take(between(2, 4));
    hit.forEach((o) => {
      const back = between(6, 9) * 24 * 60 * MIN;
      o.created_at -= back; o.status = 'refunded';
      const p = payOf.get(o.order_id); p.created_at -= back;   // captured long ago, never refunded
    });
    truth.push({ fault: 'stuck_refunds', count: hit.length });
  }

  payments.sort((a, b) => a.created_at - b.created_at);
  orders.sort((a, b) => a.created_at - b.created_at);

  // Export shapes: orders like a store database (rupees), payments like a Razorpay export (paise).
  const ordersCsv = orders.map((o) => ({ order_id: o.order_id, created_at: stamp(o.created_at), customer_id: o.customer_id, amount: (o.amount / 100).toFixed(2), currency: o.currency, status: o.status }));
  const paymentsCsv = payments.map((p) => ({ id: p.payment_id, order_id: p.order_id, created_at: stamp(p.created_at), amount: p.amount, currency: p.currency, status: p.status, method: p.method, amount_refunded: p.refund_amount, refund_status: p.refund_status }));
  const deploysCsv = deploys.map((d) => ({ deployed_at: stamp(d.time), service: d.service, version: d.version }));

  return { seed, day, faults, truth, ordersCsv, paymentsCsv, deploysCsv };
}

// Compare Paritas's causes with the hidden truth.
export function scoreLab(truth, causes) {
  const rows = truth.map((t) => {
    const want = FAULTS[t.fault].rule;
    const found = causes.find((c) => c.rule === want);
    let match = !!found;
    if (match && t.fault === 'webhook_outage') match = !!found.deploy && found.deploy.service === t.deploy.service && found.deploy.version === t.deploy.version;
    return { fault: t.fault, label: FAULTS[t.fault].label, found: found ?? null, match };
  });
  const truthRules = new Set(truth.map((t) => FAULTS[t.fault].rule));
  const falseAlarms = causes.filter((c) => !truthRules.has(c.rule));
  return { rows, caught: rows.filter((x) => x.match).length, total: rows.length, falseAlarms };
}
