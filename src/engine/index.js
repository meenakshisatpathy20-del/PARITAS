// One call from raw CSV text to a full Paritas report.
import { parseCSV, toCSV } from './csv.js';
import { detectColumns, normalizeOrders, normalizePayments, normalizeDeploys, reconcileUnits } from './normalize.js';
import { analyze, LEAK_TYPES } from './detect.js';
import { diagnose, fmtTime, deployName } from './trace.js';
import { generateSaleDay, scoreLab, FAULTS } from './lab.js';
import { lookup, money } from './resolve.js';

export { parseCSV, toCSV, detectColumns, analyze, diagnose, generateSaleDay, scoreLab, lookup, money, fmtTime, deployName, LEAK_TYPES, FAULTS };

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

  const no = normalizeOrders(o.rows, oc.mapping, { minorUnits: overrides.ordersMinor });
  const np = normalizePayments(p.rows, pc.mapping, { minorUnits: overrides.paymentsMinor });
  const warnings = [...no.warnings, ...np.warnings];
  const unitNote = reconcileUnits(no.orders, np.payments);
  if (unitNote) warnings.push(unitNote);
  const deploys = deploysText.trim() ? normalizeDeploys(parseCSV(deploysText).rows) : [];

  const analysis = analyze({ orders: no.orders, payments: np.payments });
  const trace = diagnose(analysis, deploys);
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
