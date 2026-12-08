// Turns raw CSV rows from any store or gateway export into one clean internal shape.
// All money is held as integer minor units (paise / cents) so the engine never does float maths on money.

const ORDER_COLUMNS = {
  order_id: ['order_id', 'order id', 'orderid', 'order_number', 'order number', 'order', 'id', 'name', 'receipt'],
  created_at: ['created_at', 'created at', 'created', 'order_date', 'order date', 'date', 'timestamp', 'time', 'placed_at'],
  customer_id: ['customer_id', 'customer id', 'customer', 'email', 'customer_email', 'contact', 'phone', 'user_id'],
  amount: ['amount', 'total', 'order_total', 'grand_total', 'total_price', 'total price', 'amount_due', 'price'],
  currency: ['currency', 'currency_code'],
  status: ['status', 'order_status', 'financial_status', 'payment_status', 'state'],
  payment_id: ['payment_id', 'payment id', 'razorpay_payment_id', 'transaction_id', 'txn_id', 'charge_id', 'payment_intent']
};

export const PAYMENT_COLUMNS = {
  payment_id: ['payment_id', 'payment id', 'id', 'txn_id', 'transaction_id', 'charge_id', 'entity_id'],
  order_id: ['order_id', 'order id', 'receipt', 'metadata.order_id', 'metadata[order_id]', 'notes.order_id', 'notes[order_id]', 'merchant_order_id', 'reference'],
  created_at: ['created_at', 'created at', 'created', 'created (utc)', 'date', 'timestamp', 'time', 'captured_at'],
  customer_id: ['customer_id', 'customer id', 'customer', 'email', 'customer_email', 'contact', 'phone'],
  amount: ['amount', 'amount_captured', 'captured_amount', 'gross', 'total'],
  currency: ['currency'],
  status: ['status', 'state', 'payment_status'],
  method: ['method', 'payment_method', 'payment method', 'payment_method_type', 'type', 'instrument'],
  refund_amount: ['refund_amount', 'amount_refunded', 'refunded_amount', 'refunded'],
  refund_status: ['refund_status', 'refund status']
};

export const REQUIRED = {
  orders: ['order_id', 'amount', 'status'],
  payments: ['payment_id', 'amount', 'status']
};

const clean = (s) => String(s).toLowerCase().trim().replace(/\s+/g, ' ');

export function detectColumns(headers, kind, overrides = {}) {
  const spec = kind === 'orders' ? ORDER_COLUMNS : PAYMENT_COLUMNS;
  const lower = headers.map(clean);
  const mapping = {};
  const used = new Set();
  for (const [field, aliases] of Object.entries(spec)) {
    if (overrides[field]) { mapping[field] = overrides[field]; used.add(overrides[field]); continue; }
    for (const alias of aliases) {
      const idx = lower.indexOf(alias);
      if (idx !== -1 && !used.has(headers[idx])) { mapping[field] = headers[idx]; used.add(headers[idx]); break; }
    }
  }
  const missing = REQUIRED[kind].filter((f) => !mapping[f]);
  return { mapping, missing, fields: Object.keys(spec) };
}

export function parseTime(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const s = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (n > 1e12) return n;           // epoch milliseconds
    if (n > 1e9) return n * 1000;      // epoch seconds (Razorpay, Stripe)
    return null;
  }
  // "2026-12-05 14:11:42" → treat as ISO local time
  const iso = s.match(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/) ? s.replace(' ', 'T') : s;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

export function parseAmount(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).replace(/[₹$€£,\s]/g, '').replace(/^(INR|USD|EUR|GBP)/i, '');
  if (s === '' || Number.isNaN(Number(s))) return null;
  return Number(s);
}

const PAYMENT_STATUS = {
  captured: ['captured', 'succeeded', 'success', 'successful', 'paid', 'settled', 'completed', 'complete'],
  authorized: ['authorized', 'authorised', 'requires_capture'],
  pending: ['pending', 'created', 'processing', 'requires_action', 'requires_payment_method', 'in_progress'],
  failed: ['failed', 'failure', 'declined', 'canceled', 'cancelled', 'error'],
  refunded: ['refunded', 'partially_refunded', 'partial_refund', 'reversed']
};

const ORDER_STATUS = {
  paid: ['paid', 'completed', 'complete', 'confirmed', 'fulfilled', 'shipped', 'delivered', 'success', 'placed', 'processing_paid'],
  pending: ['pending', 'created', 'processing', 'awaiting_payment', 'payment_pending', 'unpaid', 'open'],
  failed: ['failed', 'payment_failed', 'error', 'abandoned', 'expired'],
  cancelled: ['cancelled', 'canceled', 'voided', 'void'],
  refunded: ['refunded', 'partially_refunded', 'returned']
};

function normStatus(value, table) {
  const v = clean(value ?? '').replace(/\s+/g, '_');
  for (const [k, list] of Object.entries(table)) if (list.includes(v)) return k;
  return v || 'unknown';
}

function normMethod(value) {
  const v = clean(value ?? '');
  if (v.includes('upi')) return 'upi';
  if (v.includes('card')) return 'card';
  if (v.includes('net')) return 'netbanking';
  if (v.includes('wallet')) return 'wallet';
  return v || 'unknown';
}

function median(nums) {
  if (!nums.length) return 0;
  const a = [...nums].sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)];
}

// Heuristic: exports in minor units (Razorpay, Stripe) are whole numbers and large.
export function looksLikeMinorUnits(amounts) {
  const vals = amounts.filter((v) => v !== null);
  if (!vals.length) return false;
  return vals.every((v) => Number.isInteger(v)) && median(vals) >= 10000;
}

function toMinor(value, isMinor) {
  if (value === null) return null;
  return isMinor ? Math.round(value) : Math.round(value * 100);
}

export function normalizeOrders(rows, mapping, { minorUnits } = {}) {
  const raw = rows.map((r) => parseAmount(r[mapping.amount]));
  const isMinor = minorUnits ?? looksLikeMinorUnits(raw);
  const warnings = [];
  const orders = [];
  rows.forEach((r, i) => {
    const id = String(r[mapping.order_id] ?? '').trim();
    if (!id) { warnings.push(`Orders row ${i + 2}: no order ID, skipped.`); return; }
    if (raw[i] === null) { warnings.push(`Orders row ${i + 2}: amount "${r[mapping.amount]}" is not a number, skipped.`); return; }
    orders.push({
      orderId: id,
      time: mapping.created_at ? parseTime(r[mapping.created_at]) : null,
      customerId: mapping.customer_id ? String(r[mapping.customer_id] ?? '').trim() : '',
      amount: toMinor(raw[i], isMinor),
      currency: (mapping.currency && r[mapping.currency] ? r[mapping.currency] : 'INR').toUpperCase(),
      status: normStatus(r[mapping.status], ORDER_STATUS),
      paymentId: mapping.payment_id ? String(r[mapping.payment_id] ?? '').trim() : ''
    });
  });
  return { orders, isMinor, warnings };
}

export function normalizePayments(rows, mapping, { minorUnits } = {}) {
  const raw = rows.map((r) => parseAmount(r[mapping.amount]));
  const isMinor = minorUnits ?? looksLikeMinorUnits(raw);
  const warnings = [];
  const payments = [];
  rows.forEach((r, i) => {
    const id = String(r[mapping.payment_id] ?? '').trim();
    if (!id) { warnings.push(`Payments row ${i + 2}: no payment ID, skipped.`); return; }
    if (raw[i] === null) { warnings.push(`Payments row ${i + 2}: amount "${r[mapping.amount]}" is not a number, skipped.`); return; }
    const refundRaw = mapping.refund_amount ? parseAmount(r[mapping.refund_amount]) : null;
    payments.push({
      paymentId: id,
      orderId: mapping.order_id ? String(r[mapping.order_id] ?? '').trim() : '',
      time: mapping.created_at ? parseTime(r[mapping.created_at]) : null,
      customerId: mapping.customer_id ? String(r[mapping.customer_id] ?? '').trim() : '',
      amount: toMinor(raw[i], isMinor),
      currency: (mapping.currency && r[mapping.currency] ? r[mapping.currency] : 'INR').toUpperCase(),
      status: normStatus(r[mapping.status], PAYMENT_STATUS),
      method: mapping.method ? normMethod(r[mapping.method]) : 'unknown',
      refundAmount: refundRaw ? toMinor(refundRaw, isMinor) : 0,
      refundStatus: mapping.refund_status ? clean(r[mapping.refund_status] ?? '') : ''
    });
  });
  return { payments, isMinor, warnings };
}

// If one file is in rupees and the other in paise, matched amounts differ by ~100×.
// Check matched pairs and fix the scale of the payments file when the evidence is clear.
export function reconcileUnits(orders, payments) {
  const byOrder = new Map(orders.map((o) => [o.orderId, o]));
  let same = 0, payBig = 0, paySmall = 0;
  for (const p of payments) {
    const o = byOrder.get(p.orderId);
    if (!o || !o.amount || !p.amount) continue;
    const r = p.amount / o.amount;
    if (Math.abs(r - 1) < 0.02) same++;
    else if (Math.abs(r - 100) < 2) payBig++;
    else if (Math.abs(r - 0.01) < 0.0002) paySmall++;
  }
  if (payBig > same * 2 && payBig >= 3) {
    payments.forEach((p) => { p.amount = Math.round(p.amount / 100); p.refundAmount = Math.round(p.refundAmount / 100); });
    return 'Payment amounts looked 100× too large, so they were read as paise/cents.';
  }
  if (paySmall > same * 2 && paySmall >= 3) {
    payments.forEach((p) => { p.amount *= 100; p.refundAmount *= 100; });
    return 'Payment amounts looked 100× too small, so they were read as rupees/dollars.';
  }
  return null;
}

export function normalizeDeploys(rows) {
  const out = [];
  for (const r of rows) {
    const keys = Object.keys(r);
    const find = (names) => keys.find((k) => names.includes(clean(k)));
    const t = parseTime(r[find(['deployed_at', 'deployed at', 'time', 'timestamp', 'date', 'created_at'])]);
    if (t === null) continue;
    out.push({
      time: t,
      service: String(r[find(['service', 'app', 'component', 'name'])] ?? 'unknown').trim(),
      version: String(r[find(['version', 'tag', 'release', 'sha', 'commit'])] ?? '').trim()
    });
  }
  return out.sort((a, b) => a.time - b.time);
}
