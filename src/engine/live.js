// Live mode: keeps orders, payments and deploys as events arrive (gateway webhooks, your app, your CI)
// and re-runs the same J.A.R.V.I.S. engine on them. Pure JS: the Node server and the browser both use it.
import { toCSV } from './csv.js';
import { runCheck, labDataset } from './index.js';
import { sha256 } from './sign.js';

// PII scrub (as in J.A.R.V.I.S.): emails and phone numbers from webhooks are replaced by a stable
// pseudonymous ID before they are stored, so Paritas never keeps contact details.
export function scrubCustomer(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  if (s.includes('@') || /^\+?[\d\s-]{8,}$/.test(s)) return 'cus_' + sha256(s.toLowerCase().replace(/\s|-/g, '')).slice(0, 10);
  return s;
}

const ORDER_HEADERS = ['order_id', 'created_at', 'customer_id', 'amount', 'currency', 'status', 'payment_id'];
const PAYMENT_HEADERS = ['id', 'order_id', 'created_at', 'customer_id', 'amount', 'currency', 'status', 'method', 'amount_refunded', 'refund_status'];
const DEPLOY_HEADERS = ['deployed_at', 'service', 'version'];

const str = (v) => (v === undefined || v === null ? '' : String(v).trim());
const toMs = (v) => {
  if (v === undefined || v === null || v === '') return Date.now();
  if (typeof v === 'number') return v > 1e12 ? v : v * 1000;
  const n = Number(v);
  if (!Number.isNaN(n)) return n > 1e12 ? n : n * 1000;
  const t = Date.parse(String(v).replace(' ', 'T'));
  return Number.isNaN(t) ? Date.now() : t;
};
// Accepts amount_minor (paise/cents) or amount in rupees/dollars.
const minorOf = (b) => (b.amount_minor !== undefined ? Math.round(Number(b.amount_minor)) : Math.round(Number(b.amount) * 100));

export class LiveStore {
  constructor(snapshot) {
    this.orders = new Map(snapshot?.orders ?? []);
    this.payments = new Map(snapshot?.payments ?? []);
    this.deploys = snapshot?.deploys ?? [];
    this.feed = snapshot?.feed ?? [];
    this.received = snapshot?.received ?? 0;
    this.version = 0;
    this._cache = null;
  }

  snapshot() {
    return { orders: [...this.orders], payments: [...this.payments], deploys: this.deploys, feed: this.feed, received: this.received };
  }

  reset() {
    this.orders.clear(); this.payments.clear(); this.deploys = []; this.feed = []; this.received = 0; this._touch();
  }

  _touch() { this.version++; this._cache = null; }

  _log(source, kind, id, text, amount, currency, time) {
    this.received++;
    this.feed.unshift({ at: Date.now(), source, kind, id, text, amount, currency, time });
    if (this.feed.length > 40) this.feed.length = 40;
  }

  // ---- your own app: order created / updated ----
  upsertOrder(b, source = 'api') {
    const id = str(b.order_id);
    if (!id) throw new Error('order_id is required');
    const prev = this.orders.get(id) ?? {};
    const amount = b.amount !== undefined || b.amount_minor !== undefined ? minorOf(b) : prev.amount;
    if (!Number.isFinite(amount)) throw new Error('amount must be a number');
    const row = {
      order_id: id,
      created_at: prev.created_at ?? toMs(b.created_at),
      customer_id: scrubCustomer(b.customer_id) || prev.customer_id || '',
      amount,
      currency: (str(b.currency) || prev.currency || 'INR').toUpperCase(),
      status: str(b.status) || prev.status || 'pending',
      payment_id: str(b.payment_id) || prev.payment_id || ''
    };
    this.orders.set(id, row);
    this._log(source, 'order', id, `Order ${row.status}`, row.amount, row.currency, row.created_at);
    this._touch();
    return row;
  }

  // ---- gateway payment, in Paritas' own shape ----
  upsertPayment(b, source = 'api') {
    const id = str(b.payment_id ?? b.id);
    if (!id) throw new Error('payment_id is required');
    const prev = this.payments.get(id) ?? {};
    const amount = b.amount !== undefined || b.amount_minor !== undefined ? minorOf(b) : prev.amount;
    if (!Number.isFinite(amount)) throw new Error('amount must be a number');
    const row = {
      id,
      order_id: str(b.order_id) || prev.order_id || '',
      created_at: prev.created_at ?? toMs(b.created_at),
      customer_id: scrubCustomer(b.customer_id) || prev.customer_id || '',
      amount,
      currency: (str(b.currency) || prev.currency || 'INR').toUpperCase(),
      status: str(b.status) || prev.status || 'pending',
      method: str(b.method) || prev.method || 'unknown',
      amount_refunded: b.amount_refunded_minor !== undefined ? Math.round(Number(b.amount_refunded_minor)) : (prev.amount_refunded ?? 0),
      refund_status: str(b.refund_status) || prev.refund_status || ''
    };
    this.payments.set(id, row);
    this._log(source, 'payment', id, `Payment ${row.status}${row.method !== 'unknown' ? ' · ' + row.method : ''}`, row.amount, row.currency, row.created_at);
    this._touch();
    return row;
  }

  // ---- your CI: a deploy went live ----
  addDeploy(b, source = 'ci') {
    const service = str(b.service);
    if (!service) throw new Error('service is required');
    const row = { deployed_at: toMs(b.deployed_at), service, version: str(b.version) };
    this.deploys.push(row);
    this.deploys.sort((x, y) => x.deployed_at - y.deployed_at);
    this._log(source, 'deploy', `${service} ${row.version}`.trim(), 'Deploy went live', null, null, row.deployed_at);
    this._touch();
    return row;
  }

  // ---- Razorpay webhook body ----
  ingestRazorpay(body) {
    const event = str(body?.event);
    const p = body?.payload?.payment?.entity;
    const r = body?.payload?.refund?.entity;
    if (p) {
      const status = { 'payment.captured': 'captured', 'payment.authorized': 'authorized', 'payment.failed': 'failed' }[event] ?? p.status;
      return this.upsertPayment({
        payment_id: p.id, order_id: p.notes?.order_id ?? p.notes?.receipt ?? p.order_id, created_at: p.created_at,
        customer_id: p.email ?? p.contact ?? '', amount_minor: p.amount, currency: p.currency, status, method: p.method,
        amount_refunded_minor: p.amount_refunded ?? (r ? r.amount : undefined),
        refund_status: r ? (r.status ?? 'processed') : p.refund_status
      }, 'razorpay');
    }
    if (r) return this.upsertPayment({ payment_id: r.payment_id, amount_refunded_minor: r.amount, refund_status: r.status ?? 'processed' }, 'razorpay');
    throw new Error(`Razorpay event "${event}" has no payment or refund in it`);
  }

  // ---- Stripe webhook body ----
  ingestStripe(body) {
    const type = str(body?.type);
    const o = body?.data?.object;
    if (!o) throw new Error('Stripe event has no data.object');
    if (o.object === 'charge') {
      const id = o.payment_intent ?? o.id;
      return this.upsertPayment({
        payment_id: id, order_id: o.metadata?.order_id, created_at: o.created, customer_id: o.billing_details?.email ?? '',
        amount_minor: o.amount, currency: o.currency, status: o.refunded ? 'refunded' : o.status, method: o.payment_method_details?.type,
        amount_refunded_minor: o.amount_refunded, refund_status: o.amount_refunded ? 'processed' : ''
      }, 'stripe');
    }
    if (o.object === 'payment_intent') {
      const status = { 'payment_intent.succeeded': 'captured', 'payment_intent.payment_failed': 'failed', 'payment_intent.processing': 'pending', 'payment_intent.amount_capturable_updated': 'authorized' }[type] ?? o.status;
      return this.upsertPayment({
        payment_id: o.id, order_id: o.metadata?.order_id, created_at: o.created, customer_id: o.receipt_email ?? '',
        amount_minor: o.amount_received || o.amount, currency: o.currency, status, method: o.payment_method_types?.[0]
      }, 'stripe');
    }
    if (o.object === 'refund') return this.upsertPayment({ payment_id: o.payment_intent ?? o.charge, amount_refunded_minor: o.amount, refund_status: o.status === 'succeeded' ? 'processed' : o.status }, 'stripe');
    throw new Error(`Stripe event "${type}" is not a payment, charge or refund`);
  }

  texts() {
    const msRows = (rows, key) => rows.map((r) => ({ ...r, [key]: r[key] }));
    return {
      ordersText: toCSV(msRows([...this.orders.values()], 'created_at'), ORDER_HEADERS),
      paymentsText: toCSV(msRows([...this.payments.values()], 'created_at'), PAYMENT_HEADERS),
      deploysText: this.deploys.length ? toCSV(this.deploys, DEPLOY_HEADERS) : ''
    };
  }

  // Full engine report, cached until the next event.
  report() {
    if (this._cache) return this._cache;
    if (!this.orders.size || !this.payments.size) return null;
    const res = runCheck({ ...this.texts(), overrides: { ordersMinor: true, paymentsMinor: true } });
    this._cache = res.ok ? res.report : null;
    return this._cache;
  }

  // Small, privacy-safe summary for the live dashboard (no customer IDs).
  summary() {
    const r = this.report();
    const base = { version: this.version, received: this.received, orders: this.orders.size, payments: this.payments.size, deploys: this.deploys.length, feed: this.feed.slice(0, 15) };
    if (!r) return { ...base, ready: false };
    const a = r.analysis;
    return {
      ...base, ready: true,
      currency: a.currency, totalAmount: a.totalAmount, totalCount: a.totalCount, severity: r.trace.severity?.level, severityReason: r.trace.severity?.reason,
      byType: Object.fromEntries(Object.entries(a.byType).map(([k, v]) => [k, { title: v.title, count: v.count, amount: v.amount }])),
      causes: r.trace.causes.map(({ issueKeys, suspects, ...c }) => c),
      ruledOut: r.trace.ruledOut
    };
  }
}

// A simulated sale day as a stream of events in time order: what a real store would send.
export function labEvents(seed, opts) {
  const d = labDataset(seed, opts);
  const res = runCheck({ ordersText: d.ordersText, paymentsText: d.paymentsText, deploysText: d.deploysText });
  const { orders, payments, deploys } = res.report;
  const ev = [
    ...orders.map((o) => ({ t: o.time, kind: 'order', body: { order_id: o.orderId, created_at: o.time, customer_id: o.customerId, amount_minor: o.amount, currency: o.currency, status: o.status, payment_id: o.paymentId } })),
    ...payments.map((p) => ({ t: p.time, kind: 'payment', body: { payment_id: p.paymentId, order_id: p.orderId, created_at: p.time, amount_minor: p.amount, currency: p.currency, status: p.status, method: p.method, amount_refunded_minor: p.refundAmount, refund_status: p.refundStatus } })),
    ...deploys.map((x) => ({ t: x.time, kind: 'deploy', body: { deployed_at: x.time, service: x.service, version: x.version } }))
  ];
  ev.sort((a, b) => a.t - b.t || (a.kind === 'order' ? -1 : 1));
  return { events: ev, faults: d.lab.faults };
}

export function applyEvent(store, e, source = 'simulator') {
  if (e.kind === 'order') return store.upsertOrder(e.body, source);
  if (e.kind === 'payment') return store.upsertPayment(e.body, source);
  return store.addDeploy(e.body, source);
}
