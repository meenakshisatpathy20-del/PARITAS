// Scenarios from an engineering-team walkthrough: real export formats, recovery, edge cases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCheck, labDataset, lookup, parseCSV, toCSV } from '../src/engine/index.js';

test('Stripe-style export: duplicate charge and charged-but-pending order are found, no false mismatches', () => {
  const orders = 'order_id,created_at,email,total,currency,financial_status\n1001,2026-12-05T10:00:00Z,a@x.com,49.99,USD,paid\n1002,2026-12-05T10:05:00Z,b@x.com,20.00,USD,paid\n1003,2026-12-05T10:07:00Z,c@x.com,15.00,USD,pending\n';
  const stripe = 'id,Created (UTC),Amount,Currency,Status,metadata[order_id],Payment Method Type,Amount Refunded\npi_1,2026-12-05 10:00:20,49.99,usd,Paid,1001,card,0\npi_2,2026-12-05 10:05:10,20.00,usd,Paid,1002,card,0\npi_2b,2026-12-05 10:05:30,20.00,usd,Paid,1002,card,0\npi_3,2026-12-05 10:07:40,15.00,usd,Paid,1003,card,0\n';
  const r = runCheck({ ordersText: orders, paymentsText: stripe });
  assert.ok(r.ok);
  assert.equal(r.report.analysis.byType.L2.count, 1);
  assert.equal(r.report.analysis.byType.L1.count, 1);
  assert.equal(r.report.analysis.byType.L4.count, 0);
  assert.equal(r.report.analysis.currency, 'USD');
});

test('Razorpay export: uses notes[order_id] (your ID), not Razorpay\'s own order_X id', () => {
  const rz = 'id,amount,currency,status,order_id,method,created_at,notes[order_id]\npay_A,499900,INR,captured,order_X1,upi,1764928800,1001\npay_B,200000,INR,captured,order_X2,card,1764929100,1002\n';
  const orders = 'order_id,created_at,amount,status\n1001,2026-12-05 15:30:00,4999,paid\n1002,2026-12-05 15:35:00,2000,paid\n';
  const r = runCheck({ ordersText: orders, paymentsText: rz });
  assert.ok(r.ok);
  assert.equal(r.report.analysis.totalCount, 0);
});

test('Recovery: refunding duplicate charges clears them on the next check', () => {
  const d = labDataset(20261205, { faults: ['missing_idempotency'] });
  const r = runCheck(d).report;
  const ids = new Set(r.trace.causes.find((c) => c.rule === 'R2').issueKeys);
  const p = parseCSV(d.paymentsText);
  const rows = p.rows.map((row) => (ids.has(row.id) ? { ...row, status: 'refunded', amount_refunded: row.amount, refund_status: 'processed' } : row));
  const after = runCheck({ ordersText: d.ordersText, paymentsText: toCSV(rows, p.headers) }).report;
  assert.equal(after.analysis.issues.filter((i) => ids.has(i.paymentId)).length, 0);
});

test('Lookup tolerates case and spaces', () => {
  const d = labDataset(20261205, { faults: ['webhook_outage'] });
  const r = runCheck(d).report;
  const key = r.trace.causes.find((c) => c.rule === 'R1').issueKeys[0];
  assert.equal(lookup({ ...r, causes: r.trace.causes }, '  ' + key.toLowerCase() + ' ').status, 'found');
});

test('Odd files never crash the engine', () => {
  for (const [o, p] of [['order_id,amount,status\n', 'id,amount,status\n'], ['\u0000\u0001xx', 'zz'], ['order_id,amount,status\nA,10,paid\n', 'id,order_id,amount,status\np,A,10,captured\n']]) {
    assert.doesNotThrow(() => runCheck({ ordersText: o, paymentsText: p, deploysText: 'random,stuff\n1,2\n' }));
  }
});
