// Leak detection: fixed, deterministic rules. The same files always give the same report.

export const HOUR = 3600 * 1000;
export const DAY = 24 * HOUR;

export const LEAK_TYPES = {
  L1: { key: 'L1', title: 'Charged, no order', severity: 'High', meaning: 'The customer paid, but no order exists or the order failed.', action: 'Create the order or refund the customer' },
  L2: { key: 'L2', title: 'Charged twice', severity: 'High', meaning: 'Two or more captured payments for the same order.', action: 'Refund the extra charge' },
  L6: { key: 'L6', title: 'Stuck refunds', severity: 'High', meaning: 'Refund recorded on one side only: the customer may not have their money back.', action: 'Retry the refund or fix the order status' },
  L3: { key: 'L3', title: 'Paid, but no money', severity: 'Medium', meaning: 'Order marked paid with no captured payment. You may ship for free.', action: 'Hold the shipment and verify the payment' },
  L5: { key: 'L5', title: 'Stuck pending', severity: 'Medium', meaning: 'Payment pending or authorized for over 24 hours.', action: 'Confirm with the gateway before replying' },
  L4: { key: 'L4', title: 'Amount mismatch', severity: 'Low', meaning: 'Captured amount differs from the order amount.', action: 'Collect or refund the difference' }
};

const ORDER_NOT_PAID = new Set(['failed', 'pending', 'cancelled']);

export function analyze({ orders, payments }) {
  const issues = [];
  const ordersById = new Map();
  for (const o of orders) ordersById.set(o.orderId, o);

  // Link payments to orders: by order_id on the payment, else by payment_id on the order.
  const orderByPaymentId = new Map();
  for (const o of orders) if (o.paymentId) orderByPaymentId.set(o.paymentId, o.orderId);
  for (const p of payments) {
    if (!p.orderId && orderByPaymentId.has(p.paymentId)) p.orderId = orderByPaymentId.get(p.paymentId);
  }

  const paysByOrder = new Map();
  for (const p of payments) {
    const key = p.orderId || `__none__${p.paymentId}`;
    if (!paysByOrder.has(key)) paysByOrder.set(key, []);
    paysByOrder.get(key).push(p);
  }

  const times = [...orders.map((o) => o.time), ...payments.map((p) => p.time)].filter((t) => t !== null);
  const latest = times.length ? Math.max(...times) : null;
  const earliest = times.length ? Math.min(...times) : null;

  const add = (type, fields) => issues.push({ type, ...fields });

  // L1 and L2: captured payments vs order state
  for (const [key, pays] of paysByOrder) {
    const captured = pays.filter((p) => p.status === 'captured').sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
    if (!captured.length) continue;
    const order = key.startsWith('__none__') ? null : ordersById.get(key);
    if (!order || ORDER_NOT_PAID.has(order.status)) {
      for (const p of captured) {
        add('L1', {
          orderId: order ? order.orderId : (p.orderId || ''),
          paymentId: p.paymentId,
          amount: p.amount,
          time: p.time,
          method: p.method,
          customerId: p.customerId || order?.customerId || '',
          orderTime: order ? order.time : null,
          orderStatus: order ? order.status : 'missing',
          detail: order ? `Order ${order.status}` : 'No order found'
        });
      }
      continue;
    }
    if (captured.length > 1 && order.status === 'paid') {
      for (let i = 1; i < captured.length; i++) {
        const p = captured[i];
        add('L2', {
          orderId: order.orderId,
          paymentId: p.paymentId,
          firstPaymentId: captured[0].paymentId,
          amount: p.amount,
          time: p.time,
          method: p.method,
          customerId: order.customerId,
          gapSeconds: p.time !== null && captured[i - 1].time !== null ? Math.round((p.time - captured[i - 1].time) / 1000) : null,
          detail: `Duplicate of ${captured[0].paymentId}`
        });
      }
    }
  }

  // L2 fallback: payments with no order link, same customer + amount within 10 minutes
  const unlinked = payments.filter((p) => !p.orderId && p.status === 'captured' && p.customerId && p.time !== null)
    .sort((a, b) => a.time - b.time);
  for (let i = 1; i < unlinked.length; i++) {
    const a = unlinked[i - 1], b = unlinked[i];
    if (a.customerId === b.customerId && a.amount === b.amount && b.time - a.time < 10 * 60 * 1000) {
      add('L2', { orderId: '', paymentId: b.paymentId, firstPaymentId: a.paymentId, amount: b.amount, time: b.time, method: b.method, customerId: b.customerId, gapSeconds: Math.round((b.time - a.time) / 1000), detail: 'Same customer and amount, no order ID' });
    }
  }

  for (const o of orders) {
    const pays = paysByOrder.get(o.orderId) ?? [];
    const captured = pays.filter((p) => p.status === 'captured');
    const refunded = pays.filter((p) => p.status === 'refunded' || p.refundAmount > 0);

    // L3: paid order, no money
    if (o.status === 'paid' && captured.length === 0 && refunded.length === 0) {
      add('L3', { orderId: o.orderId, paymentId: pays[0]?.paymentId ?? '', amount: o.amount, time: o.time, method: pays[0]?.method ?? 'unknown', customerId: o.customerId, detail: pays.length ? `Payment ${pays[0].status}` : 'No payment found' });
    }

    // L4: amount mismatch on a clean paid order
    if (o.status === 'paid' && captured.length === 1) {
      const diff = captured[0].amount - o.amount;
      if (diff !== 0) {
        add('L4', { orderId: o.orderId, paymentId: captured[0].paymentId, amount: Math.abs(diff), diff, time: captured[0].time, method: captured[0].method, customerId: o.customerId, orderAmount: o.amount, paidAmount: captured[0].amount, detail: Math.abs(diff) === 1 ? 'Rounding drift (1 paise/cent)' : `Paid ${diff > 0 ? 'more' : 'less'} than the order total` });
      }
    }

    // L6a: order refunded, gateway refund missing or not processed, older than 5 days
    if (o.status === 'refunded' && latest !== null && o.time !== null && latest - o.time > 5 * DAY) {
      const done = pays.some((p) => (p.status === 'refunded' || p.refundAmount > 0) && (!p.refundStatus || ['processed', 'succeeded', 'success', 'completed', 'refunded'].includes(p.refundStatus)));
      if (!done) {
        const p = pays.find((x) => x.status === 'captured') ?? pays[0];
        add('L6', { orderId: o.orderId, paymentId: p?.paymentId ?? '', amount: o.amount, time: o.time, method: p?.method ?? 'unknown', customerId: o.customerId, ageDays: Math.floor((latest - o.time) / DAY), detail: 'Refunded in your system, not at the gateway' });
      }
    }

    // L6b: refunded at the gateway, order still active, and no money left on it.
    // (Refunding a duplicate charge while the first charge stays captured is correct, not a leak.)
    if (['paid', 'pending'].includes(o.status) && captured.length === 0) {
      for (const p of refunded) {
        add('L6', { orderId: o.orderId, paymentId: p.paymentId, amount: p.refundAmount || p.amount, time: p.time, method: p.method, customerId: o.customerId, detail: 'Refunded at the gateway, order still marked ' + o.status });
      }
    }
  }

  // L5: pending / authorized for over 24 hours
  for (const p of payments) {
    if ((p.status === 'pending' || p.status === 'authorized') && latest !== null && p.time !== null && latest - p.time > DAY) {
      add('L5', { orderId: p.orderId, paymentId: p.paymentId, amount: p.amount, time: p.time, method: p.method, customerId: p.customerId, ageHours: Math.floor((latest - p.time) / HOUR), detail: p.method === 'upi' ? 'UPI pending: usually auto-reversed by the bank' : `${p.status} for over 24 hours` });
    }
  }

  const byType = {};
  for (const key of Object.keys(LEAK_TYPES)) byType[key] = { ...LEAK_TYPES[key], count: 0, amount: 0, issues: [] };
  for (const i of issues) { byType[i.type].count++; byType[i.type].amount += i.amount; byType[i.type].issues.push(i); }

  const currency = (payments[0]?.currency || orders[0]?.currency || 'INR');
  return {
    issues,
    byType,
    totalAmount: issues.reduce((s, i) => s + i.amount, 0),
    totalCount: issues.length,
    orderCount: orders.length,
    paymentCount: payments.length,
    earliest,
    latest,
    currency
  };
}
