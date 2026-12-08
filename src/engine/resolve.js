// Customer lookup: from a payment ID, order ID or amount to a verdict and a ready reply.

import { fmtTime } from './trace.js';

export function money(minor, currency = 'INR') {
  const sym = currency === 'USD' ? '$' : currency === 'EUR' ? '€' : currency === 'GBP' ? '£' : '₹';
  const neg = minor < 0;
  const v = Math.abs(minor) / 100;
  const locale = currency === 'INR' ? 'en-IN' : 'en-US';
  const digits = Number.isInteger(v) ? 0 : 2;
  return (neg ? '−' : '') + sym + v.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: 2 });
}

const fmtDate = (t) => {
  if (t === null || t === undefined) return '';
  const d = new Date(t);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) + ', ' + fmtTime(t);
};

const VERDICTS = {
  L1: { label: 'Charged, no order', tone: 'bad', summary: 'The customer is right: they paid and got nothing.' },
  L2: { label: 'Charged twice', tone: 'bad', summary: 'The customer was charged more than once for one order.' },
  L3: { label: 'Paid, but no money received', tone: 'warn', summary: 'The order says paid, but the gateway has no captured payment.' },
  L4: { label: 'Amount mismatch', tone: 'warn', summary: 'The amount charged differs from the order total.' },
  L5: { label: 'Payment still pending', tone: 'warn', summary: 'The payment has not completed at the gateway.' },
  L6: { label: 'Refund not completed', tone: 'bad', summary: 'The refund is recorded on one side only.' }
};

export function lookup({ orders, payments, analysis, causes }, query) {
  const q = String(query ?? '').trim();
  if (!q) return { status: 'empty' };
  const ql = q.toLowerCase();
  const amountQuery = q.replace(/[₹$,\s]/g, '');
  const isAmount = /^\d+(\.\d{1,2})?$/.test(amountQuery) && !/^ord|^pay/i.test(q);

  let pays = payments.filter((p) => p.paymentId.toLowerCase() === ql || p.orderId.toLowerCase() === ql);
  let order = orders.find((o) => o.orderId.toLowerCase() === ql) ?? null;
  if (!order && pays.length) order = orders.find((o) => o.orderId === pays[0].orderId) ?? null;
  if (order) pays = payments.filter((p) => p.orderId === order.orderId);

  if (!order && !pays.length && isAmount) {
    const minor = Math.round(Number(amountQuery) * 100);
    const matches = payments.filter((p) => p.amount === minor);
    if (matches.length) return { status: 'choose', matches: matches.slice(0, 12), note: `${matches.length} payment${matches.length === 1 ? '' : 's'} of ${money(minor, matches[0].currency)}. Pick one.` };
  }
  if (!order && !pays.length) return { status: 'notfound' };

  const ids = new Set([...(order ? [order.orderId] : []), ...pays.map((p) => p.paymentId)]);
  const issue = analysis.issues.find((i) => ids.has(i.paymentId) || (order && i.orderId === order.orderId));
  const cause = issue ? causes.find((c) => c.issueKeys.includes(issue.paymentId) || c.issueKeys.includes(issue.orderId)) : null;
  const currency = pays[0]?.currency ?? order?.currency ?? 'INR';
  const main = issue ? (pays.find((p) => p.paymentId === issue.paymentId) ?? pays[0]) : pays[0];

  let verdict, actions, reply;
  if (issue) {
    verdict = VERDICTS[issue.type];
    ({ actions, reply } = replyFor(issue, order, main, currency));
  } else if (order && order.status === 'paid') {
    verdict = { label: 'Order exists and is paid', tone: 'good', summary: 'Payment and order agree. The confirmation may not have reached the customer.' };
    actions = ['Resend the order confirmation'];
    reply = `Hi, thank you for reaching out.\nYour payment of ${money(order.amount, currency)} on ${fmtDate(main?.time ?? order.time)} was successful and your order ${order.orderId} is confirmed. We have just resent the confirmation email; please also check your spam folder.\nLet us know if there is anything else we can help with.`;
  } else if (main && main.status === 'failed') {
    verdict = { label: 'Payment failed, no money taken', tone: 'good', summary: 'The gateway shows this payment failed, so the customer was not charged.' };
    actions = ['Ask the customer to try again'];
    reply = `Hi, thank you for reaching out.\nOur payment partner shows that this payment did not go through, so no money was taken. If your bank shows a debit, it is a temporary hold that your bank will release, usually within 5–7 working days.\nYou can place the order again at any time.`;
  } else {
    verdict = { label: 'No problem found', tone: 'good', summary: 'Payment and order records agree.' };
    actions = [];
    reply = '';
  }

  return {
    status: 'found', verdict, issue, cause, actions, reply,
    payment: main ? { id: main.paymentId, amount: money(main.amount, currency), method: main.method.toUpperCase(), status: main.status, time: fmtDate(main.time) } : null,
    order: order ? { id: order.orderId, amount: money(order.amount, currency), status: order.status, time: fmtDate(order.time) } : null,
    extraPayments: pays.length > 1 ? pays.length - 1 : 0
  };
}

function replyFor(issue, order, pay, currency) {
  const amt = money(issue.amount, currency);
  const when = fmtDate(pay?.time ?? issue.time);
  const method = (pay?.method ?? 'payment').toUpperCase();
  switch (issue.type) {
    case 'L1': return {
      actions: ['Create the order', `Refund ${amt}`],
      reply: `Hi, thank you for reaching out, and sorry for the trouble.\nWe received your payment of ${amt} (${method}, ${when}), but a problem on our side stopped your order from being created. We are placing your order${order ? ' ' + order.orderId : ''} now and you will get a confirmation email shortly.\nIf you would rather have a refund, reply to this message and we will refund the full amount to your original payment method.`
    };
    case 'L2': return {
      actions: [`Refund the extra ${amt}`],
      reply: `Hi, thank you for reaching out, and sorry about this.\nYou were charged twice for order ${issue.orderId} because of a problem on our side. We have started a refund of the extra ${amt} to your original payment method. You should see it in 5–7 working days, depending on your bank.\nYour order itself is confirmed and on its way.`
    };
    case 'L6': return {
      actions: [`Retry the refund of ${amt}`],
      reply: `Hi, thank you for your patience, and sorry for the delay.\nYour refund of ${amt} for order ${issue.orderId} did not go through on our side. We have now sent it again to your original payment method. You should see it in 5–7 working days, depending on your bank.`
    };
    case 'L5': return {
      actions: ['Check the payment status with the gateway'],
      reply: `Hi, thank you for reaching out.\nYour payment of ${amt} (${method}, ${when}) is still pending with the bank, so it has not reached us yet. Pending UPI payments are usually reversed to your account automatically by your bank within a few working days.\nIf the money has not come back after that, reply here with your UPI reference number and we will follow up.`
    };
    case 'L4': return {
      actions: [issue.diff > 0 ? `Refund the difference of ${amt}` : `Absorb or collect the difference of ${amt}`],
      reply: issue.diff > 0
        ? `Hi, thank you for pointing this out.\nYou were charged ${amt} more than your order total because of a rounding problem on our side. We are refunding the difference to your original payment method.`
        : ''
    };
    case 'L3': return { actions: ['Hold the shipment', 'Verify the payment with the gateway'], reply: '' };
    default: return { actions: [], reply: '' };
  }
}
