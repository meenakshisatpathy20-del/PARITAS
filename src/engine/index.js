// One call from raw CSV text to a full Paritas report.
import { parseCSV, toCSV } from './csv.js';
import { detectColumns, normalizeOrders, normalizePayments, normalizeDeploys, reconcileUnits, PAYMENT_COLUMNS } from './normalize.js';
import { analyze, LEAK_TYPES } from './detect.js';
import { diagnose, fmtTime, deployName } from './trace.js';
import { generateSaleDay, scoreLab, FAULTS } from './lab.js';
import { lookup, money } from './resolve.js';
import { sha256, commitDiagnosis, verifyCommit } from './sign.js';

export { parseCSV, toCSV, detectColumns, analyze, diagnose, generateSaleDay, scoreLab, lookup, money, fmtTime, deployName, LEAK_TYPES, FAULTS, sha256, commitDiagnosis, verifyCommit };

// Severity from fixed thresholds, never from AI (as in J.A.R.V.I.S.).
export function severityOf(analysis, trace, orders) {
  const gross = orders.reduce((s, o) => s + (o.amount || 0), 0) || 1;
  const share = analysis.totalAmount / gross;
  const pct = Math.round(share * 1000) / 10;
  const has = (r) => trace.causes.some((c) => c.rule === r);
  if (!analysis.totalCount) return { level: 'OK', reason: 'Money and orders match.' , pct };
  if (has('R1') || share >= 0.05) return { level: 'SEV1', reason: has('R1') ? `An outage stopped orders from being created after customers paid (${pct}% of order value at risk).` : `${pct}% of order value is at risk (threshold 5%).`, pct };
  if (has('R2') || share >= 0.01) return { level: 'SEV2', reason: has('R2') ? `Customers were charged twice (${pct}% of order value at risk).` : `${pct}% of order value is at risk (threshold 1%).`, pct };
  return { level: 'SEV3', reason: `${pct}% of order value is at risk; no customer-facing outage.`, pct };
}

// Returns { ok: true, report } or { ok: false, problems } with friendly, specific messages.
export function runCheck({ ordersText, paymentsText, deploysText = '', overrides = {} }) {
  const started = Date.now();
  const problems = [];
  const o = parseCSV(ordersText);
  const p = parseCSV(paymentsText);
  if (!o.rows.length) problems.push({ file: 'orders', message: 'The orders file is empty or is not a CSV file.' });
  if (!p.rows.length) problems.push({ file: 'payments', message: 'The payments file is empty or is not a CSV file.' });
  if (problems.length) return { ok: false, problems };

  const oc = detectColumns(o.headers, 'orders', overrides.orders);
  const pc = detectColumns(p.headers, 'payments', overrides.payments);
  for (const f of oc.missing) problems.push({ file: 'orders', field: f, headers: o.headers, message: `We couldn't find a column for "${f}" in your orders file.` });
  for (const f of pc.missing) problems.push({ file: 'payments', field: f, headers: p.headers, message: `We couldn't find a column for "${f}" in your payments file.` });
  if (problems.length) return { ok: false, problems, ordersHeaders: o.headers, paymentsHeaders: p.headers };

  // Gateways often carry two order columns (Razorpay: order_id = its own "order_X…", notes[order_id] = yours).
  // Use the one whose values actually match your order IDs.
  if (!overrides.payments?.order_id) {
    const yours = new Set(o.rows.map((r) => String(r[oc.mapping.order_id] ?? '').trim()));
    const lower = (h) => h.toLowerCase().trim().replace(/\s+/g, ' ');
    const candidates = p.headers.filter((h) => PAYMENT_COLUMNS.order_id.includes(lower(h)));
    let best = pc.mapping.order_id, bestHits = -1;
    for (const h of candidates) {
      const hits = p.rows.reduce((n, r) => n + (yours.has(String(r[h] ?? '').trim()) ? 1 : 0), 0);
      if (hits > bestHits) { best = h; bestHits = hits; }
    }
    if (best) pc.mapping.order_id = best;
  }

  const no = normalizeOrders(o.rows, oc.mapping, { minorUnits: overrides.ordersMinor });
  const np = normalizePayments(p.rows, pc.mapping, { minorUnits: overrides.paymentsMinor });
  const warnings = [...no.warnings, ...np.warnings];
  const unitNote = reconcileUnits(no.orders, np.payments);
  if (unitNote) warnings.push(unitNote);
  const deploys = deploysText.trim() ? normalizeDeploys(parseCSV(deploysText).rows) : [];

  const analysis = analyze({ orders: no.orders, payments: np.payments });
  const trace = diagnose(analysis, deploys);
  trace.severity = severityOf(analysis, trace, no.orders);
  return {
    ok: true,
    report: {
      orders: no.orders, payments: np.payments, deploys, analysis, trace, warnings,
      mapping: { orders: oc.mapping, payments: pc.mapping },
      elapsedMs: Date.now() - started
    }
  };
}

export function labDataset(seed, opts) {
  const lab = generateSaleDay(seed, opts);
  return {
    lab,
    ordersText: toCSV(lab.ordersCsv),
    paymentsText: toCSV(lab.paymentsCsv),
    deploysText: toCSV(lab.deploysCsv)
  };
}
