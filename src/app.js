import { runCheck, labDataset, scoreLab, lookup, money, fmtTime, deployName, LEAK_TYPES, toCSV } from './engine/index.js';
import { LiveStore, labEvents, applyEvent } from './engine/live.js';
import { sha256, commitDiagnosis, verifyCommit } from './engine/sign.js';
import { runBenchmark, BASELINES } from './engine/bench.js';

const $app = document.getElementById('app');
const $strip = document.getElementById('strip');
const VIEWS = ['home', 'check', 'live', 'trace', 'resolve', 'lab'];

const state = {
  files: { orders: null, payments: null, deploys: null },   // { name, text }
  overrides: { orders: {}, payments: {} },
  problems: null,
  report: null,
  source: '',
  openLeak: null,
  query: '',
  found: null,
  lab: null,             // { data, report, score, revealed }
  labRuns: 0, labCaught: 0, labTotal: 0,
  live: { mode: null, summary: null, store: null, sim: null, poll: null },  // mode: 'server' | 'browser'
  recoveryOpen: null,    // rank of the cause whose recovery plan is open
  fingerprint: '',       // sha256 of the data behind the current report
  bench: null,
  drill: { you: 0, engine: 0, rounds: 0 }
};

// ---------- helpers ----------
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cur = () => state.report?.analysis.currency ?? 'INR';
const m = (minor) => money(minor, cur());
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 2200);
}
function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function copy(text, msg) {
  try { await navigator.clipboard.writeText(text); toast(msg); }
  catch { toast('Copy failed: select the text and copy it manually.'); }
}
const view = () => { const v = location.hash.slice(1).split('/')[0]; return VIEWS.includes(v) ? v : 'home'; };
// Challenge links: #lab/<seed> opens the exact same blind sale day for anyone.
const hashSeed = () => { const m = location.hash.match(/^#lab\/(\d{1,9})$/); return m ? Number(m[1]) : null; };
const appUrl = () => (/^https?:$/.test(location.protocol) ? location.origin + location.pathname : '');
const go = (v) => { if (location.hash !== '#' + v) location.hash = v; else render(); };

// ---------- running a check ----------
function run(texts, source, extra = {}) {
  const res = runCheck({ ...texts, overrides: { ...state.overrides, ...extra } });
  if (!res.ok) { state.problems = res; render(); return false; }
  state.problems = null;
  state.report = res.report;
  state.source = source;
  state.openLeak = null; state.found = null; state.query = ''; state.recoveryOpen = null;
  state.fingerprint = sha256((texts.ordersText || '') + '\u0000' + (texts.paymentsText || ''));
  saveHistory(res.report, source);
  recoveryCheck(res.report);
  return true;
}

// ---------- verified recovery: preview → a person approves → allow-listed action → recovery check ----------
// Paritas never moves money itself. It prepares the file your team uploads to the gateway, records who
// approved it, and on the next check with new data verifies that those issues are gone.
const AUDIT_KEY = 'paritas.audit.v1';
const loadAudit = () => { try { return JSON.parse(localStorage.getItem(AUDIT_KEY) || '[]'); } catch { return []; } };
const saveAudit = (a) => { try { localStorage.setItem(AUDIT_KEY, JSON.stringify(a.slice(0, 30))); } catch { /* private mode */ } };

const RECOVERY = {
  R1: { types: ['L1'], action: 'Create the missing order, or refund if you can\'t fulfil it', file: 'refund_or_fulfil' },
  R2: { types: ['L2'], action: 'Refund the duplicate charge', file: 'refund' },
  R3: { types: ['L4'], action: null, runbook: 'No safe automatic action: each difference is 1 paise/cent. Ship the code fix; no customer action needed.' },
  R4: { types: ['L3'], action: 'Hold shipment and ask the customer to pay again', file: 'hold' },
  R5: { types: ['L1', 'L5'], action: 'Revive the order: the UPI payment arrived late', file: 'revive' },
  R6: { types: ['L6'], action: 'Re-send the refund to the gateway', file: 'refund' }
};
const keyOf = (i) => i.paymentId || i.orderId;
function recoveryItems(report, cause) {
  const plan = RECOVERY[cause.rule];
  const keys = new Set(cause.issueKeys || []);
  return report.analysis.issues.filter((i) => plan.types.includes(i.type) && (keys.has(i.paymentId) || keys.has(i.orderId)));
}
function recoveryCheck(report) {
  const audit = loadAudit();
  const open = new Set(report.analysis.issues.map(keyOf));
  const seen = new Set([...report.payments.map((p) => p.paymentId), ...report.orders.map((o) => o.orderId)]);
  let changed = false;
  for (const e of audit) {
    if (e.status !== 'approved' || e.fingerprint === state.fingerprint) continue;
    // Only payments that appear in the new data can be verified; a different day's data proves nothing.
    const visible = e.keys.filter((k) => seen.has(k));
    if (!visible.length) continue;
    const still = visible.filter((k) => open.has(k)).length;
    e.check = { at: Date.now(), still, resolved: visible.length - still, unseen: e.keys.length - visible.length };
    e.status = still === 0 && visible.length === e.keys.length ? 'recovered' : still > 0 ? 'escalated' : 'approved';
    changed = true;
  }
  if (changed) saveAudit(audit);
}
function approveRecovery(rank, name) {
  const r = state.report, c = r.trace.causes.find((x) => String(x.rank) === String(rank));
  const plan = RECOVERY[c.rule];
  const items = recoveryItems(r, c);
  if (!name) { toast('Type your name to approve.'); return; }
  if (!items.length || !plan.action) return;
  const rows = items.map((i) => ({ payment_id: i.paymentId, order_id: i.orderId, amount_minor: i.amount, action: plan.action, reason: LEAK_TYPES[i.type].title, approved_by: name }));
  download(`paritas-recovery-${c.rule}.csv`, toCSV(rows));
  const audit = loadAudit();
  audit.unshift({ id: Date.now().toString(36), at: Date.now(), by: name, rule: c.rule, title: c.title, action: plan.action, count: items.length, amount: items.reduce((s, i) => s + i.amount, 0), currency: r.analysis.currency, keys: items.map(keyOf), fingerprint: state.fingerprint, status: 'approved' });
  saveAudit(audit);
  state.recoveryOpen = null;
  toast(`Approved by ${name}: ${items.length} actions exported and logged`);
  render();
}
function undoRecovery(id) {
  const audit = loadAudit();
  const e = audit.find((x) => x.id === id);
  if (e && e.status === 'approved') { e.status = 'undone'; e.undoneAt = Date.now(); saveAudit(audit); toast('Approval undone: discard the exported file'); render(); }
}

// ---------- history: totals only, kept on this device ----------
const HISTORY_KEY = 'paritas.history.v1';
function loadHistory() {
  try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]'); } catch { return []; }
}
function saveHistory(report, source) {
  const a = report.analysis;
  const entry = {
    at: Date.now(), source,
    files: [state.files.orders?.name, state.files.payments?.name].filter(Boolean).join(' + '),
    currency: a.currency, total: a.totalAmount, count: a.totalCount, orders: a.orderCount,
    top: report.trace.causes[0] ? report.trace.causes[0].title : 'No clear root cause'
  };
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify([entry, ...loadHistory()].slice(0, 8))); } catch { /* private mode: skip */ }
}
function runUploaded() {
  const { orders, payments, deploys } = state.files;
  if (!orders || !payments) { toast('Add both the orders and the payments file.'); return; }
  if (run({ ordersText: orders.text, paymentsText: payments.text, deploysText: deploys?.text ?? '' }, 'upload')) go('check');
}
const SAMPLE = [20261205, { faults: ['webhook_outage', 'missing_idempotency', 'float_bug', 'late_upi'] }];
function loadSample() {
  const d = labDataset(...SAMPLE);
  state.files = {
    orders: { name: 'sample-orders.csv', text: d.ordersText },
    payments: { name: 'sample-payments.csv', text: d.paymentsText },
    deploys: { name: 'sample-deploys.csv', text: d.deploysText }
  };
  if (run({ ordersText: d.ordersText, paymentsText: d.paymentsText, deploysText: d.deploysText }, 'sample')) go('check');
}

// ---------- strip ----------
function strip(v) {
  if (!state.report || !['check', 'trace', 'resolve'].includes(v)) { $strip.innerHTML = ''; return; }
  const r = state.report;
  const f = state.files;
  $strip.innerHTML = `<div class="strip"><div class="wrap strip-inner">
    <span class="chip chip-ok">● Files never leave your browser</span>
    <span class="chip mono">${esc(f.orders?.name ?? 'orders.csv')} · ${r.orders.length} rows</span>
    <span class="chip mono">${esc(f.payments?.name ?? 'payments.csv')} · ${r.payments.length} rows</span>
    ${r.deploys.length ? `<span class="chip mono">${esc(f.deploys?.name ?? 'deploys.csv')} · ${plural(r.deploys.length, 'deploy')}</span>` : ''}
    <span class="chip">Checked in ${(Math.max(r.elapsedMs, 1) / 1000).toFixed(2)} s</span>
  </div></div>`;
}

// ---------- views ----------
function viewHome() {
  const f = state.files;
  const drop = (key, title, hint, optional) => `
    <label class="drop ${f[key] ? 'ok' : ''} ${optional ? 'optional' : ''}">
      <strong>${title}${optional ? ' <span class="muted" style="font-weight:500">(optional)</span>' : ''}</strong>
      <span class="muted" style="font-size:13px">${hint}</span>
      ${f[key] ? `<span class="file-ok">✓ ${esc(f[key].name)}</span>` : ''}
      <input type="file" accept=".csv,text/csv" data-file="${key}">
    </label>`;
  return `<div class="stack" style="gap:32px"><div class="row" style="gap:32px;align-items:stretch">
    <section class="hero">
      <span class="kicker">SENTRY FOR MONEY</span>
      <h1>Find the money your checkout lost silently, and the bug that lost it.</h1>
      <p>Dashboards only show errors. A dropped webhook or a retried charge throws no error, so customers get charged with no order, or charged twice. Paritas finds every one, traces it to the deploy or bug that caused it, and tells support what to say.</p>
      <div class="actions">
        <button class="btn btn-primary btn-lg" data-action="sample">See it on a sample sale day</button>
        <a class="btn btn-outline btn-lg" href="#lab">Beat the engine: on-call drill</a>
      </div>
      <div class="steps">
        <div class="step"><b>1 · DETECT</b><span>Every leak, in ₹ or $</span><small>Charged with no order, double charges, stuck refunds, UPI stuck pending.</small></div>
        <div class="step"><b>2 · TRACE</b><span>The bug behind it</span><small>Matched to the deploy that caused it, with evidence and the code fix.</small></div>
        <div class="step"><b>3 · RECOVER</b><span>Fix it and prove it</span><small>Approve refunds by name, reply to customers, and Paritas verifies they are fixed.</small></div>
      </div>
    </section>
    <section class="card upload" aria-label="Upload files">
      <h2 style="font-size:20px">Check your data</h2>
      ${drop('orders', 'Orders file (CSV)', 'Exported from your own database: order_id, amount, status, created_at…')}
      ${drop('payments', 'Payments file (CSV)', 'Razorpay, Stripe, PayU, Cashfree or any gateway export')}
      ${drop('deploys', 'Deploy times', 'Columns deployed_at, service, version. Lets Paritas name the deploy that caused a problem.', true)}
      ${problemsBlock()}
      <button class="btn btn-dark btn-lg" data-action="run" ${f.orders && f.payments ? '' : 'disabled'}>Run check</button>
      <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;font-size:13px">
        <span style="color:var(--green-ink);font-weight:600">● Your files never leave your browser</span>
        <button class="link-btn" data-action="download-sample" style="font-size:13px">Download sample files</button>
      </div>
    </section>
  </div>
  ${engineSection()}
  ${historySection()}
  </div>`;
}

function engineSection() {
  const steps = [
    ['Line up the timeline', 'Orders, payments and deploys on one clock, so every leak has a time and a neighbour.'],
    ['Score every suspect', 'score = 3·A + 2·O + 2·L − 3·X for each deploy. Fixed weights: the same files always give the same answer.'],
    ['Confidence in words', 'High, Medium or Not sure, with the evidence listed. Never a made-up percentage.'],
    ['Rule out the decoys', 'Deploys that changed nothing are cleared, with the reason. AI only explains.']
  ];
  return `<section class="card engine">
    <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:16px;align-items:flex-end">
      <div style="display:flex;flex-direction:column;gap:6px;max-width:720px">
        <span class="kicker">ROOT CAUSE ENGINE</span>
        <h2 style="font-size:26px;font-weight:800">How the J.A.R.V.I.S. engine decides</h2>
        <p class="muted" style="margin:0">Paritas runs on the J.A.R.V.I.S. root-cause method: a blind lab, evidence for every claim and confidence in words. Here it is rebuilt for money.</p>
      </div>
      <a class="btn" href="#lab">Think you can beat it? Take the drill →</a>
    </div>
    <ol class="engine-steps">
      ${steps.map(([t, d], i) => `<li><span class="engine-num mono">${i + 1}</span><b>${t}</b><small>${d}</small></li>`).join('')}
    </ol>
    <p class="proof"><b>Blind-tested on 300 sale days:</b> named the right deploy on <b>132/132</b> outages, where “blame the latest deploy” got 64/132 and 0/68 on hard days. Caught <b>749/749</b> hidden faults, 0 false alarms. Every Blind Lab diagnosis is signed before the reveal.</p>
  </section>`;
}

function historySection() {
  const h = loadHistory();
  if (!h.length) return '';
  const when = (t) => new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const src = { upload: 'Your files', sample: 'Sample day', lab: 'Blind Lab day', live: 'Live mode' };
  return `<section class="card stack" style="gap:12px">
    <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;align-items:center">
      <h2 style="font-size:17px">Recent checks <span class="muted" style="font-weight:500;font-size:13px">· totals only, saved on this device</span></h2>
      <button class="link-btn" data-action="clear-history" style="font-size:13px">Clear history</button>
    </div>
    <div class="table-wrap"><table style="min-width:640px">
      <thead><tr><th>WHEN</th><th>DATA</th><th>MONEY AT RISK</th><th>ISSUES</th><th>TOP ROOT CAUSE</th></tr></thead>
      <tbody>${h.map((e) => `<tr><td class="mono">${when(e.at)}</td><td>${esc(src[e.source] ?? e.source)}<br><span class="muted mono" style="font-size:12px">${esc(e.files)}</span></td><td style="font-weight:700;color:${e.count ? 'var(--red)' : 'var(--green-ink)'}">${money(e.total, e.currency)}</td><td>${e.count}</td><td>${esc(e.top)}</td></tr>`).join('')}</tbody>
    </table></div>
  </section>`;
}

// J.A.R.V.I.S.-style topology, for the money path.
const FLOW = [
  { id: 'customer', label: 'Customer', sub: 'pays at checkout' },
  { id: 'checkout', label: 'Checkout API', sub: 'creates the charge' },
  { id: 'gateway', label: 'Payment gateway', sub: 'Razorpay / Stripe' },
  { id: 'webhook', label: 'Webhook handler', sub: 'confirms payment' },
  { id: 'orders', label: 'Orders DB', sub: 'order status' },
  { id: 'refunds', label: 'Refund job', sub: 'returns money' }
];
const ROOT_AT = { R1: 'webhook', R2: 'checkout', R3: 'checkout', R4: 'checkout', R5: 'webhook', R6: 'refunds' };
const SYMPTOM_AT = { R1: ['orders', 'customer'], R2: ['gateway', 'customer'], R3: ['gateway'], R4: ['orders'], R5: ['orders', 'customer'], R6: ['customer'] };

function flowMap(r) {
  const causes = r.trace.causes;
  const nodes = FLOW.map((n) => {
    const roots = causes.filter((c) => ROOT_AT[c.rule] === n.id);
    const symptoms = causes.filter((c) => (SYMPTOM_AT[c.rule] || []).includes(n.id));
    const status = roots.length ? 'root' : symptoms.length ? 'symptom' : 'healthy';
    const dep = roots.find((c) => c.deploy);
    return { ...n, status, roots, dep };
  });
  const label = { root: 'Likely root cause', symptom: 'Symptom', healthy: 'Healthy' };
  return `<section class="card stack" style="gap:14px">
    <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;align-items:baseline">
      <h2 style="font-size:17px">Payment flow map</h2>
      <span class="legend"><span><i class="dot dot-healthy"></i>healthy</span><span><i class="dot dot-symptom"></i>symptom</span><span><i class="dot dot-root"></i>likely root cause</span></span>
    </div>
    <div class="table-wrap"><div class="flow" role="list">
      ${nodes.map((n, i) => `${i ? '<span class="flow-arrow" aria-hidden="true">→</span>' : ''}
      <div class="node node-${n.status}" role="listitem">
        <span class="node-state"><i class="dot dot-${n.status}"></i>${label[n.status]}</span>
        <b>${n.label}</b><small>${n.sub}</small>
        ${n.dep ? `<span class="node-dep mono">after ${esc(deployName(n.dep.deploy))}</span>` : ''}
        ${n.roots.length ? `<span class="node-links">${n.roots.map((c) => `<button class="link-btn" data-goto-cause="${c.rank}">#${c.rank}</button>`).join(' ')}</span>` : ''}
      </div>`).join('')}
    </div></div>
  </section>`;
}

function problemsBlock() {
  const p = state.problems;
  if (!p) return '';
  const items = p.problems.map((x) => {
    if (!x.field) return `<span>${esc(x.message)}</span>`;
    const headers = x.file === 'orders' ? p.ordersHeaders : p.paymentsHeaders;
    return `<label>${esc(x.message)} Pick it:
      <select data-map="${x.file}" data-field="${x.field}">
        <option value="">Choose a column…</option>
        ${headers.map((h) => `<option value="${esc(h)}">${esc(h)}</option>`).join('')}
      </select></label>`;
  }).join('');
  return `<div class="problems" role="alert">${items}</div>`;
}

function emptyState(title, text) {
  return `<section class="card empty">
    <h2 style="font-size:20px">${title}</h2>
    <p class="muted" style="margin:0">${text}</p>
    <div class="actions" style="justify-content:center">
      <button class="btn btn-primary" data-action="sample">Load a sample sale day</button>
      <a class="btn" href="#home">Upload my files</a>
    </div>
  </section>`;
}

function chart(r, { hint = true } = {}) {
  const pays = r.payments.filter((p) => p.time !== null);
  if (!pays.length || r.analysis.latest === null) return '';
  const end = r.analysis.latest;
  const recent = pays.map((p) => p.time).filter((t) => t > end - 24 * 3600e3);
  const HALF = 30 * 60e3;
  const start = Math.floor(Math.min(...recent) / HALF) * HALF;
  const step = Math.max(Math.ceil((end - start) / 24 / (15 * 60e3)) * 15 * 60e3, 15 * 60e3);
  const n = Math.max(1, Math.min(24, Math.ceil((end - start + 1) / step)));
  const bins = Array.from({ length: n }, (_, i) => ({ t: start + i * step, count: 0, deploys: [] }));
  const idx = (t) => Math.min(n - 1, Math.floor((t - start) / step));
  for (const i of r.analysis.issues) if (i.time !== null && i.time >= start) bins[idx(i.time)].count++;
  for (const d of r.deploys) if (d.time >= start && d.time <= end) bins[idx(d.time)].deploys.push(d);
  const max = Math.max(1, ...bins.map((b) => b.count));
  const avg = bins.reduce((s, b) => s + b.count, 0) / n;
  const r1 = r.trace.causes.find((c) => c.rule === 'R1');
  return `<section class="card stack" style="gap:14px">
    <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;align-items:baseline">
      <h2 style="font-size:17px">Issues through the day</h2>
      <span class="muted" style="font-size:13px">Each bar = ${Math.round(step / 60e3)} minutes · <span style="color:var(--blue);font-weight:700">▼</span> = deploy</span>
    </div>
    <div class="table-wrap">
      <div class="chart" role="img" aria-label="Issues over time with deploy markers">
        ${bins.map((b) => `<div class="bar-col" title="${fmtTime(b.t)}: ${plural(b.count, 'issue')}${b.deploys.length ? ' · deploy ' + esc(b.deploys.map(deployName).join(', ')) : ''}">
          <span class="dep mono">${b.deploys.length ? '▼ ' + esc(b.deploys[0].version || b.deploys[0].service) + (b.deploys.length > 1 ? ' +' + (b.deploys.length - 1) : '') : ''}</span>
          <div class="bar ${b.count >= 3 && b.count >= avg * 3 ? 'spike' : ''}" style="height:${4 + Math.round((b.count / max) * 110)}px"></div>
        </div>`).join('')}
      </div>
      <div class="axis">${bins.map((b, i) => `<span class="mono">${i % 4 === 0 ? fmtTime(b.t) : ''}</span>`).join('')}</div>
    </div>
    ${r1 && hint ? `<p class="callout callout-red">Spike: ${r1.count} issues between ${fmtTime(r1.windowStart)} and ${fmtTime(r1.windowEnd)}${r1.deploy ? `, starting soon after deploy <span class="mono">${esc(deployName(r1.deploy))}</span>` : ''}. <a href="#trace" style="font-weight:700">See the trace →</a></p>` : ''}
  </section>`;
}

function viewCheck() {
  const r = state.report;
  if (!r) return emptyState('No data checked yet', 'Upload your orders and payments files, or load a sample sale day to see Paritas in action.');
  const a = r.analysis;
  const order = ['L1', 'L2', 'L6', 'L3', 'L5', 'L4'];
  const cards = order.map((k) => a.byType[k]).sort((x, y) => (y.count > 0) - (x.count > 0) || y.amount - x.amount);
  const open = state.openLeak && a.byType[state.openLeak];
  const ruled = r.trace.ruledOut.filter((x) => x.clean).length;
  return `<div class="stack">
    ${r.warnings.length ? `<p class="callout callout-amber">${r.warnings.slice(0, 3).map(esc).join('<br>')}${r.warnings.length > 3 ? `<br>…and ${r.warnings.length - 3} more` : ''}</p>` : ''}
    <section class="card summary">
      <div style="display:flex;flex-direction:column;gap:6px">
        <span class="eyebrow">MONEY AT RISK</span>
        <span class="big-money ${a.totalCount ? '' : 'zero'}">${m(a.totalAmount)}</span>
        <span class="muted">${plural(a.totalCount, 'issue')} across ${plural(a.orderCount, 'order')} and ${plural(a.paymentCount, 'payment')}</span>
      </div>
      <div class="minis">
        <div class="mini mini-red"><b>${a.byType.L1.count}</b><span>customers charged with no order</span></div>
        <div class="mini mini-blue"><b>${r.trace.causes.length}</b><span>root causes found</span></div>
        <div class="mini mini-grey"><b>${ruled}</b><span>deploys ruled out</span></div>
      </div>
      <div class="actions">
        <a class="btn btn-primary" href="#trace">See why it happened →</a>
        <button class="btn" data-action="copy-summary">Copy safe summary</button>
        <button class="btn" data-action="download-issues" ${a.totalCount ? '' : 'disabled'}>Download issues CSV</button>
      </div>
    </section>
    <section class="leaks" aria-label="Leaks by type">
      ${cards.map((c) => `<button class="leak ${c.count ? '' : 'clear'}" data-leak="${c.key}" aria-expanded="${state.openLeak === c.key}" ${c.count ? '' : 'disabled'}>
        <span style="display:flex;justify-content:space-between;align-items:center;gap:8px;width:100%">
          <span class="pill ${c.count ? 'pill-' + c.severity : 'pill-good'}">${c.count ? c.severity : 'Clear'}</span>
          <span class="mono muted" style="font-size:13px">${plural(c.count, 'issue')}</span>
        </span>
        <h3>${c.title}</h3>
        <span class="amt">${m(c.amount)}</span>
        <p>${c.meaning}</p>
        ${c.count ? `<span class="act">Action: ${c.action} · ${state.openLeak === c.key ? 'Hide' : 'View'} rows</span>` : ''}
      </button>`).join('')}
    </section>
    ${open ? issueTable(open) : ''}
    ${chart(r)}
  </div>`;
}

function issueTable(group) {
  return `<section class="card stack" style="gap:12px" id="rows">
    <h2 style="font-size:17px">${group.title}: ${plural(group.count, 'issue')}</h2>
    <div class="table-wrap"><table>
      <thead><tr><th>ORDER</th><th>PAYMENT</th><th>AMOUNT</th><th>METHOD</th><th>TIME</th><th>WHAT WE SEE</th><th></th></tr></thead>
      <tbody>${group.issues.slice(0, 200).map((i) => `<tr>
        <td class="mono">${esc(i.orderId || '—')}</td><td class="mono">${esc(i.paymentId || '—')}</td>
        <td>${m(i.amount)}</td><td>${esc((i.method || '').toUpperCase())}</td>
        <td class="mono">${i.time !== null ? fmtTime(i.time) : '—'}</td><td>${esc(i.detail)}</td>
        <td><button class="link-btn" data-lookup="${esc(i.paymentId || i.orderId)}">Look up</button></td></tr>`).join('')}
      </tbody></table></div>
    ${group.count > 200 ? `<span class="muted">Showing 200 of ${group.count}. Download the CSV for all.</span>` : ''}
  </section>`;
}

function sevBadge(sev) {
  if (!sev) return '';
  return `<span class="sev sev-${sev.level}" title="${esc(sev.reason)}">${sev.level}</span>`;
}

function timelineBlock(r) {
  const t = r.trace;
  const ev = [];
  for (const d of r.deploys) ev.push({ t: d.time, kind: 'deploy', text: `Deploy ${deployName(d)} went live`, culprit: t.causes.some((c) => c.deploy === d) });
  for (const c of t.causes) {
    if (c.windowStart) { ev.push({ t: c.windowStart, kind: 'start', text: `Spike begins: "charged, no order" (#${c.rank})` }); ev.push({ t: c.windowEnd, kind: 'end', text: `Spike ends: ${plural(c.count, 'payment')} affected (#${c.rank})` }); }
  }
  if (!ev.length) return '';
  ev.sort((a, b) => a.t - b.t);
  return `<section class="card stack" style="gap:10px">
    <h2 style="font-size:17px">Incident timeline</h2>
    <ol class="timeline">${ev.map((e) => `<li class="tl-${e.kind}${e.culprit ? ' tl-culprit' : ''}"><span class="mono tl-time">${fmtTime(e.t)}</span><span>${esc(e.text)}${e.culprit ? ' <b class="tl-tag">likely root cause</b>' : ''}</span></li>`).join('')}</ol>
  </section>`;
}

function suspectsTable(c) {
  if (!c.suspects || !c.suspects.length) return '';
  return `<details class="suspects" open>
    <summary>Why J.A.R.V.I.S. believes it: every suspect deploy, scored</summary>
    <div class="table-wrap"><table style="min-width:560px">
      <thead><tr><th>DEPLOY</th><th title="Share of the spike after it went live">A ×3</th><th title="Went live 0–30 min before the spike">O ×2</th><th title="On the money path">L ×2</th><th title="Issues already rising before it">X ×−3</th><th>SCORE</th><th>VERDICT</th></tr></thead>
      <tbody>${c.suspects.map((x) => `<tr${x.verdict === 'Root cause' ? ' class="win"' : ''}><td class="mono" title="${esc(x.why.join('; '))}">${esc(deployName(x.deploy))} <span class="muted">${fmtTime(x.deploy.time)}</span></td><td>${x.terms.A}</td><td>${x.terms.O}</td><td>${x.terms.L}</td><td>${x.terms.X}</td><td><b>${x.score}</b></td><td>${x.verdict === 'Root cause' ? '<span class="pill pill-bad">Root cause</span>' : '<span class="pill pill-locked">Ruled out</span>'}</td></tr>`).join('')}</tbody>
    </table></div>
    <small class="muted">score = 3·A + 2·O + 2·L − 3·X · weights fixed before testing · High needs ≥ 5 and a lead of ≥ 2</small>
  </details>`;
}

function recoveryBlock(r, c) {
  const plan = RECOVERY[c.rule];
  const items = recoveryItems(r, c);
  const audit = loadAudit().filter((e) => e.rule === c.rule && e.fingerprint === state.fingerprint && e.status === 'approved');
  if (audit.length) return `<div class="recovery done"><b>✓ Approved by ${esc(audit[0].by)}</b> · ${plural(audit[0].count, 'action')} exported · recovery is checked on your next upload or live data. <button class="link-btn" data-undo="${audit[0].id}">Undo</button></div>`;
  if (!plan.action) return `<div class="recovery"><b>Recovery</b><span class="muted">${esc(plan.runbook)}</span></div>`;
  if (state.recoveryOpen !== c.rank) return `<button class="btn" data-recovery="${c.rank}">Plan recovery (${plural(items.length, 'customer')}) →</button>`;
  return `<div class="recovery">
    <b>Recovery plan · preview</b>
    <span>${esc(plan.action)} for <b>${plural(items.length, 'payment')}</b> (${m(items.reduce((s, i) => s + i.amount, 0))}).</span>
    <div class="table-wrap" style="max-height:180px"><table style="min-width:420px"><thead><tr><th>PAYMENT</th><th>ORDER</th><th>AMOUNT</th></tr></thead>
    <tbody>${items.slice(0, 50).map((i) => `<tr><td class="mono">${esc(i.paymentId || '—')}</td><td class="mono">${esc(i.orderId || '—')}</td><td>${m(i.amount)}</td></tr>`).join('')}</tbody></table></div>
    <span class="muted" style="font-size:13px">Paritas never moves money. Approving exports a file for your gateway's bulk tool, logs your name, and re-checks these IDs when new data arrives.</span>
    <form class="approve" data-form="approve" data-rank="${c.rank}">
      <input name="by" placeholder="Your name" aria-label="Your name" required maxlength="60">
      <button class="btn btn-primary">Approve &amp; export</button>
      <button type="button" class="link-btn" data-recovery="">Cancel</button>
    </form>
  </div>`;
}

function auditBlock() {
  const a = loadAudit();
  if (!a.length) return '';
  const label = { approved: '<span class="pill pill-warn">Waiting for new data</span>', recovered: '<span class="pill pill-good">✓ Recovered</span>', escalated: '<span class="pill pill-bad">⚠ Escalate</span>', undone: '<span class="pill pill-locked">Undone</span>', done: '<span class="pill pill-locked">Logged</span>' };
  return `<section class="card stack" style="gap:10px">
    <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;align-items:center"><h2 style="font-size:17px">Recovery audit log</h2><button class="link-btn" data-action="clear-audit" style="font-size:13px">Clear log</button></div>
    <div class="table-wrap"><table style="min-width:680px"><thead><tr><th>WHEN</th><th>APPROVED BY</th><th>ACTION</th><th>AMOUNT</th><th>STATUS</th></tr></thead>
    <tbody>${a.map((e) => `<tr><td class="mono">${new Date(e.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</td><td>${esc(e.by)}</td><td>${esc(e.action)} · ${plural(e.count, 'payment')}</td><td>${money(e.amount, e.currency)}</td><td>${label[e.status]}${e.check ? `<br><small class="muted">${e.check.resolved} resolved · ${e.check.still} still open${e.check.unseen ? ` · ${e.check.unseen} not in the new data yet` : ''}</small>` : ''}</td></tr>`).join('')}</tbody></table></div>
  </section>`;
}

function incidentReport() {
  const r = state.report, t = r.trace, a = r.analysis;
  const sev = t.severity;
  const lines = [
    `# Payment incident report`,
    ``,
    `**Severity:** ${sev.level}: ${sev.reason}`,
    `**Money at risk:** ${m(a.totalAmount)} across ${plural(a.totalCount, 'issue')} (${a.orderCount} orders, ${a.paymentCount} payments checked)`,
    `**Generated:** ${new Date().toISOString()} by Paritas (J.A.R.V.I.S. evidence engine). Customer IDs are not included.`,
    ``,
    `## Summary`,
    t.causes.length ? t.causes.map((c) => `${c.rank}. ${c.title} (confidence: ${c.confidence}; ${plural(c.count, 'issue')}, ${m(c.amount)})`).join('\n') : 'No clear root cause found.',
    ``,
    `## Timeline`,
    ...[...r.deploys.map((d) => [d.time, `Deploy ${deployName(d)} went live`]), ...t.causes.filter((c) => c.windowStart).flatMap((c) => [[c.windowStart, `Spike begins (#${c.rank})`], [c.windowEnd, `Spike ends (#${c.rank})`]])].sort((x, y) => x[0] - y[0]).map(([tt, txt]) => `- ${fmtTime(tt)} ${txt}`),
    ``,
    `## Root causes and evidence`,
    ...t.causes.flatMap((c) => [
      `### ${c.rank}. ${c.title}`,
      `Confidence: **${c.confidence}**`,
      ...c.evidence.map((e) => `- ${e}`),
      ...(c.suspects?.length ? ['', '| Deploy | A | O | L | X | Score | Verdict |', '|---|---|---|---|---|---|---|', ...c.suspects.map((x) => `| ${deployName(x.deploy)} | ${x.terms.A} | ${x.terms.O} | ${x.terms.L} | ${x.terms.X} | ${x.score} | ${x.verdict} |`)] : []),
      '', 'Fix:', '```', c.fix, '```', ''
    ]),
    `## Ruled out`,
    ...(t.ruledOut.length ? t.ruledOut.map((x) => `- ${x.reason}`) : ['- Nothing to rule out.']),
    ``,
    `## Recovery`,
    ...(loadAudit().filter((e) => e.fingerprint === state.fingerprint).map((e) => `- ${e.action}: ${plural(e.count, 'payment')}, ${money(e.amount, e.currency)}. Approved by ${e.by}, status: ${e.status}.`)),
    `- Customer replies: use Customer lookup in Paritas for a ready reply per payment.`,
    ``,
    `## Follow-ups`,
    `- Ship the fixes above and add a reconciliation job that runs every 10 minutes.`,
    `- Send deploy events to Paritas (POST /api/deploys) so the next incident names its deploy in minutes.`
  ];
  return lines.join('\n');
}

function viewTrace() {
  const r = state.report;
  if (!r) return emptyState('Nothing to trace yet', 'Run a money check first. Root causes appear here, with evidence and fixes.');
  const t = r.trace;
  const rest = r.analysis.totalCount - t.explainedCount;
  return `<div class="stack" style="gap:18px">
    <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px">
      <div style="display:flex;flex-direction:column;gap:4px">
        <h1 style="font-size:30px;font-weight:800;display:flex;gap:12px;align-items:center;flex-wrap:wrap">Why did this happen? ${sevBadge(t.severity)}</h1>
        ${t.severity && t.severity.level !== 'OK' ? `<span style="font-size:14px;color:var(--ink2)">${esc(t.severity.reason)}</span>` : ''}
        <span class="muted">${t.causes.length ? `${plural(t.causes.length, 'root cause')} explain ${t.explainedCount} of ${plural(r.analysis.totalCount, 'issue')} (${m(t.explainedAmount)} of ${m(r.analysis.totalAmount)}).` : 'No clear root cause found.'}</span>
      </div>
      <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">
        <button class="btn" data-action="report">Download incident report</button>
        <span class="badge-dark">J.A.R.V.I.S. engine · rules decide, AI explains</span>
      </div>
    </div>
    ${t.causes.length ? flowMap(r) : ''}
    ${timelineBlock(r)}
    ${t.causes.map((c) => `<article class="card cause" id="cause-${c.rank}">
      <div class="cause-main">
        <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
          <span class="rank mono">#${c.rank}</span>
          <span class="pill conf-${c.confidence.split(' ')[0]}">Confidence: ${c.confidence}</span>
          <span class="muted" style="font-size:13px">${plural(c.count, 'issue')} · ${m(c.amount)}</span>
        </div>
        <h2>${esc(c.title)}</h2>
        <span class="eyebrow" style="font-size:12px">EVIDENCE</span>
        <ul>${c.evidence.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>
        ${suspectsTable(c)}
        ${recoveryBlock(r, c)}
      </div>
      <div class="cause-fix">
        <span class="eyebrow" style="font-size:12px">SUGGESTED FIX</span>
        <pre class="code">${esc(c.fix)}</pre>
        <button class="btn" data-copy-fix="${c.rank}">Copy fix</button>
      </div>
    </article>`).join('')}
    ${t.ruledOut.length || rest > 0 ? `<section class="ruled">
      <h2 style="font-size:16px;color:var(--ink)">Ruled out</h2>
      ${t.ruledOut.map((x) => `<span>${esc(x.reason)}</span>`).join('')}
      ${rest > 0 ? `<span>${plural(rest, 'issue')} ha${rest === 1 ? 's' : 've'} no clear cause and look${rest === 1 ? 's' : ''} random. Check your gateway's status page for those times.</span>` : ''}
    </section>` : ''}
    ${auditBlock()}
    ${!r.deploys.length ? `<p class="callout callout-blue">Tip: add your deploy times on the Home tab and Paritas can name the deploy behind each problem.</p>` : ''}
  </div>`;
}

function viewResolve() {
  const r = state.report;
  if (!r) return emptyState('Load data to look up customers', 'Customer lookup searches the files from your latest money check.');
  const f = state.found;
  const examples = [];
  const r1 = r.trace.causes.find((c) => c.rule === 'R1');
  const l1 = r1 ? r1.issueKeys[0] : r.analysis.byType.L1.issues[0]?.paymentId; if (l1) examples.push(l1);
  const l2 = r.analysis.byType.L2.issues[0]; if (l2) examples.push(l2.orderId);
  const okOrder = r.orders.find((o) => o.status === 'paid'); if (okOrder) examples.push(okOrder.orderId);
  return `<div class="row" style="align-items:flex-start">
    <form class="card search-card" data-form="lookup">
      <h1 style="font-size:24px;font-weight:800">Customer says they were charged?</h1>
      <p class="muted" style="margin:0;font-size:14px">Search a payment ID, an order ID or an amount.</p>
      <label style="display:flex;flex-direction:column;gap:6px;font-size:13px;font-weight:600">Search
        <input class="mono" name="q" value="${esc(state.query)}" placeholder="pay_… or ORD-… or 1299" autocomplete="off">
      </label>
      <button class="btn btn-primary" type="submit">Find payment</button>
      ${examples.length ? `<div class="try"><span class="muted">Try:</span>${examples.map((e) => `<button type="button" class="mono" data-lookup="${esc(e)}">${esc(e)}</button>`).join('')}</div>` : ''}
    </form>
    <section class="verdict-col">${f ? verdictBlock(f) : `<div class="card empty" style="padding:40px"><p class="muted" style="margin:0">The verdict and a ready reply for the customer appear here.</p></div>`}</section>
  </div>`;
}

function verdictBlock(f) {
  if (f.status === 'notfound') return `<div class="card"><h2 style="font-size:18px">Not found in these files</h2><p class="muted">No payment or order matches “${esc(state.query)}”. Check the ID, or the customer may have paid with a different account. Payments made after your export won't be in these files.</p></div>`;
  if (f.status === 'choose') return `<div class="card stack" style="gap:10px"><h2 style="font-size:18px">${esc(f.note)}</h2>${f.matches.map((p) => `<button class="btn" style="justify-content:flex-start" data-lookup="${esc(p.paymentId)}"><span class="mono">${esc(p.paymentId)}</span> · ${esc(p.orderId || 'no order')} · ${p.time !== null ? fmtTime(p.time) : ''} · ${esc(p.status)}</button>`).join('')}</div>`;
  if (f.status !== 'found') return '';
  const tone = f.verdict.tone === 'bad' ? 'pill-bad' : f.verdict.tone === 'warn' ? 'pill-warn' : 'pill-good';
  return `<article class="card stack" style="gap:14px">
      <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center">
        <span class="pill ${tone}" style="font-size:13px;padding:5px 12px">${esc(f.verdict.label)}</span>
        <span class="muted" style="font-size:14px">${esc(f.verdict.summary)}</span>
      </div>
      <div class="facts">
        ${f.payment ? `<div class="fact"><b>PAYMENT</b><span class="mono" style="font-weight:700">${esc(f.payment.id)}</span><span>${esc(f.payment.amount)} · ${esc(f.payment.method)} · ${esc(f.payment.status)} ${esc(f.payment.time)}</span>${f.extraPayments ? `<span style="color:var(--red);font-weight:600">+${plural(f.extraPayments, 'more payment')} for this order</span>` : ''}</div>` : '<div class="fact"><b>PAYMENT</b><span>None found at the gateway</span></div>'}
        ${f.order ? `<div class="fact"><b>ORDER</b><span class="mono" style="font-weight:700">${esc(f.order.id)}</span><span>${esc(f.order.amount)} · status: ${esc(f.order.status)} · ${esc(f.order.time)}</span></div>` : '<div class="fact"><b>ORDER</b><span>No order found in your system</span></div>'}
      </div>
      ${f.cause ? `<p class="callout callout-blue">Likely cause: <a href="#trace" style="font-weight:700">#${f.cause.rank} ${esc(f.cause.title)}</a></p>` : ''}
      ${f.actions.length && state.actPending ? `<form class="approve" data-form="act"><span style="flex:1 1 100%;font-size:14px"><b>${esc(state.actPending)}</b>: Paritas logs your approval and checks it is fixed in the next data. Do the action in your gateway or admin panel.</span><input name="by" placeholder="Your name" aria-label="Your name" required maxlength="60"><button class="btn btn-primary">Approve &amp; log</button><button type="button" class="link-btn" data-action="act-cancel">Cancel</button></form>`
        : f.actions.length ? `<div class="actions">${f.actions.map((a, i) => `<button class="btn ${i === 0 ? 'btn-primary' : ''}" data-action="act" data-label="${esc(a)}">${esc(a)}</button>`).join('')}</div>` : ''}
    </article>
    ${f.reply ? `<article class="card stack" style="gap:12px">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
        <h2 style="font-size:16px">Reply to the customer</h2>
        <button class="btn" data-action="copy-reply">Copy reply</button>
      </div>
      <p class="reply">${esc(f.reply)}</p>
    </article>` : ''}`;
}

function viewLab() {
  const L = state.lab;
  const D = state.drill;
  const head = `<section class="lab-hero">
    <div style="display:flex;flex-direction:column;gap:8px;flex:1 1 460px;min-width:0">
      <span class="eyebrow" style="color:#a9bcff">ON-CALL DRILL · BLIND LAB</span>
      <h1>You vs the J.A.R.V.I.S. engine</h1>
      <p>We generate a sale day, then secretly break checkout with 2–3 hidden payment bugs and decoy deploys. You get what an on-call engineer gets: the spike and the deploy log. Make your call. The engine signs its answer before either of you sees the truth.</p>
    </div>
    <div class="actions" style="width:auto;flex-direction:column;align-items:stretch">
      <button class="btn btn-primary btn-lg" data-action="simulate">${L ? 'New incident' : 'Start a drill'}</button>
      ${D.rounds ? `<span class="drill-tally mono">You ${D.you}/${D.rounds} · Engine ${D.engine}/${D.rounds}</span>` : ''}
    </div>
  </section>`;
  if (!L) return `<div class="stack" style="gap:18px">${head}
    <section class="card empty"><h2 style="font-size:20px">No incident yet</h2><p class="muted" style="margin:0">Press “Start a drill”. 400 orders, hidden bugs, decoy deploys. Takes about a minute.</p></section>
    ${benchBlock()}</div>`;

  const r = L.report;
  const r1 = r.trace.causes.find((c) => c.rule === 'R1');
  const truth = L.data.lab.truth.find((x) => x.fault === 'webhook_outage');
  const truthDeploy = truth ? r.deploys.find((d) => d.service === truth.deploy.service && d.version === truth.deploy.version) : null;
  const guessDeploy = L.guess !== undefined && L.guess !== 'none' ? r.deploys[Number(L.guess)] : null;
  const youRight = !!truthDeploy && guessDeploy === truthDeploy;
  const engineRow = L.score.rows.find((x) => x.fault === 'webhook_outage');
  const engineRight = !!engineRow && engineRow.match;
  const challenge = L.challenge && !L.revealed ? `<p class="callout callout-blue" style="margin:0">Someone challenged you with incident <span class="mono">#${L.data.lab.seed}</span>: the same day, the same hidden bugs. Make your call.</p>` : '';
  const near = truth && truth.hard ? r.deploys.find((d) => d.time > truth.deploy.time && d !== truthDeploy && r1 && d.time <= r1.windowStart) : null;

  const call = !L.revealed ? `<section class="card stack" style="gap:14px">
      <div class="alert-head"><span class="sev sev-SEV1">ALERT</span><b>${r1 ? `Customers are paying but getting no order: ${plural(r1.count, 'payment')} between ${fmtTime(r1.windowStart)} and ${fmtTime(r1.windowEnd)}.` : 'Something is off with payments today.'}</b></div>
      ${chart(r, { hint: false })}
      <h2 style="font-size:17px">Your call: which deploy broke checkout?</h2>
      <form class="guess" data-form="guess">
        ${r.deploys.map((d, i) => `<label class="guess-opt"><input type="radio" name="g" value="${i}" ${String(L.guess) === String(i) ? 'checked' : ''}><span class="mono">${fmtTime(d.time)}</span><b>${esc(deployName(d))}</b></label>`).join('')}
        <label class="guess-opt"><input type="radio" name="g" value="none" ${L.guess === 'none' ? 'checked' : ''}><span class="mono">—</span><b>None of these deploys</b></label>
        <button class="btn btn-primary btn-lg" data-action="reveal" ${L.guess === undefined ? 'disabled' : ''}>Lock in my call &amp; reveal</button>
      </form>
    </section>`
  : `<section class="card stack drill-result ${youRight ? 'won' : 'lost'}" style="gap:12px">
      <span class="eyebrow">RESULT · INCIDENT #${L.data.lab.seed}</span>
      <h2 style="font-size:26px;font-weight:800">${youRight && engineRight ? 'Tie: you both found it.' : !youRight && engineRight ? 'The engine wins this one.' : youRight ? 'You beat the engine!' : 'Nobody found it.'}</h2>
      <div class="vs">
        <div><small>YOU SAID</small><b class="mono">${guessDeploy ? esc(deployName(guessDeploy)) : 'None of these'}</b>${youRight ? '<span class="pill pill-good">✓ Right</span>' : '<span class="pill pill-bad">✗ Wrong</span>'}</div>
        <div><small>J.A.R.V.I.S. ENGINE SAID</small><b class="mono">${r1 && r1.deploy ? esc(deployName(r1.deploy)) : 'Not sure'}</b>${engineRight ? `<span class="pill pill-good">✓ Right · ${esc(r1.confidence)}</span>` : '<span class="pill pill-bad">✗ Wrong</span>'}</div>
        <div><small>HIDDEN TRUTH</small><b class="mono">${truthDeploy ? esc(deployName(truthDeploy)) : '—'}</b><span class="pill pill-locked">${truth && truth.hard ? 'Hard day' : 'Normal day'}</span></div>
      </div>
      ${near ? `<p style="margin:0;font-size:14px;color:var(--ink2)"><span class="mono">${esc(deployName(near))}</span> shipped <i>after</i> the culprit, right before the spike: the trap. ${guessDeploy === near ? 'That’s the one you picked, and the one most people pick.' : ''} The engine ruled it out because ${esc(r1?.suspects?.find((x) => x.deploy === near)?.why.slice(2).join('; ') || 'it scored lower')}.</p>` : ''}
      <div class="share-row">
        <button class="btn btn-primary" data-action="share-lab">Copy challenge</button>
        ${appUrl() ? `<button class="btn" data-action="share-x">Post on X</button><button class="btn" data-action="share-li">Share on LinkedIn</button>` : ''}
      </div>
    </section>`;

  const rows = r.trace.causes.map((cause) => {
    const row = L.score.rows.find((x) => x.found === cause);
    const res = row && row.match ? '<span class="pill pill-match">✓ MATCH</span>' : '<span class="pill pill-bad">✗ FALSE ALARM</span>';
    return `<tr><td style="font-weight:600">${esc(cause.title)}</td><td>${cause.confidence}</td><td>${esc(row ? row.label : 'Not injected')}</td><td>${res}</td></tr>`;
  });
  const missed = L.score.rows.filter((x) => !x.match).map((x) => `<tr><td class="muted">Not found</td><td>—</td><td>${esc(x.label)}</td><td><span class="pill pill-bad">✗ MISS</span></td></tr>`);

  return `<div class="stack" style="gap:18px">${head}${challenge}
    <div class="row" style="gap:18px;align-items:flex-start">
      <div class="stack" style="flex:3 1 640px;min-width:0;gap:18px">
        ${call}
        <section class="card stack" style="gap:12px">
          <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px">
            <h2 style="font-size:17px">The engine's full diagnosis</h2>
            <span class="muted" style="font-size:13px">${r.orders.length} orders · ${r.payments.length} payments · ${plural(r.deploys.length, 'deploy')} · ${plural(L.data.lab.truth.length, 'hidden bug')}</span>
          </div>
          ${L.revealed ? `<div class="table-wrap"><table style="min-width:560px">
            <thead><tr><th>ENGINE SAID</th><th>CONFIDENCE</th><th>HIDDEN TRUTH</th><th>RESULT</th></tr></thead>
            <tbody>${rows.join('')}${missed.join('')}</tbody>
          </table></div>
          <p class="proof" style="margin:0">${L.score.caught === L.score.total && !L.score.falseAlarms.length ? `Caught all ${L.score.total} hidden bugs with 0 false alarms.` : `${L.score.caught}/${L.score.total} caught · ${plural(L.score.falseAlarms.length, 'false alarm')}.`}</p>
          <div class="actions">
            <button class="btn" data-action="lab-open">Open the full trace</button>
            <button class="btn" data-action="lab-download">Download this data</button>
          </div>`
          : `<p class="sealed">🔒 Sealed: the engine has committed ${plural(r.trace.causes.length, 'finding')}. They unlock when you lock in your call.</p>`}
        </section>
      </div>
      <aside class="card stack" style="flex:1 1 260px;min-width:0;gap:10px">
        <span class="eyebrow">THIS SESSION</span>
        <div class="tally"><div><small>YOU</small><b>${D.you}/${D.rounds}</b></div><div><small>ENGINE</small><b>${D.engine}/${D.rounds}</b></div></div>
        <div class="signed">
          <b>${L.revealed ? (L.verified ? '✓ Signature verified' : '✗ Signature does not match') : '🔒 Engine answer signed'}</b>
          <span class="mono" title="SHA-256 of the committed diagnosis">${L.commit.hash.slice(0, 16)}…${L.commit.hash.slice(-6)}</span>
          <small class="muted">${L.revealed ? (L.verified ? 'The answer was not changed after it was committed.' : 'The answer changed after commit.') : `Committed at ${new Date(L.commit.committedAt).toLocaleTimeString('en-GB')}, before anyone sees the truth.`}</small>
          <button class="link-btn" data-action="copy-commit" style="font-size:13px;align-self:flex-start">Copy signed statement</button>
        </div>
        <small class="muted">Why drills? Most incident time is spent blaming the wrong change. Practise on a sale day before it's real.</small>
      </aside>
    </div>
    ${benchBlock()}
  </div>`;
}

function benchBlock() {
  const b = state.bench;
  const pct = (x, n) => (n ? Math.round((x / n) * 100) : 0) + '%';
  return `<section class="card stack" style="gap:12px">
    <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:10px;align-items:center">
      <div style="display:flex;flex-direction:column;gap:4px"><h2 style="font-size:17px">Benchmark: the evidence score vs simple rules</h2>
      <span class="muted" style="font-size:14px">Same blind sale days, same data. Which deploy broke checkout?</span></div>
      <button class="btn btn-primary" data-action="bench">${b ? 'Run again' : 'Run 100 blind days'}</button>
    </div>
    ${b ? `<div class="table-wrap"><table style="min-width:560px">
      <thead><tr><th>METHOD</th><th>ALL OUTAGE DAYS (${b.outageDays})</th><th>HARD DAYS (${b.hardDays})</th></tr></thead>
      <tbody>
        <tr class="win"><td><b>Paritas · J.A.R.V.I.S. evidence score</b></td><td><b>${b.paritas.deployRight}/${b.outageDays} · ${pct(b.paritas.deployRight, b.outageDays)}</b><div class="bbar"><span style="width:${pct(b.paritas.deployRight, b.outageDays)}"></span></div></td><td><b>${b.paritas.hardRight}/${b.hardDays} · ${pct(b.paritas.hardRight, b.hardDays)}</b></td></tr>
        ${BASELINES.map((x) => { const v = b.baselines[x.id]; return `<tr><td>${x.name}</td><td>${v.right}/${b.outageDays} · ${pct(v.right, b.outageDays)}<div class="bbar bbar-grey"><span style="width:${pct(v.right, b.outageDays)}"></span></div></td><td>${v.hardRight}/${b.hardDays} · ${pct(v.hardRight, b.hardDays)}</td></tr>`; }).join('')}
      </tbody></table></div>
      <p class="proof">Across ${b.days} days Paritas caught <b>${b.paritas.faultsCaught}/${b.paritas.faultsTotal}</b> hidden faults with <b>${b.paritas.falseAlarms}</b> false alarms. Synthetic data; weights fixed before testing.</p>`
      : '<p class="muted" style="margin:0">Runs in your browser in about a second.</p>'}
  </section>`;
}

// ---------- render ----------
// ---------- Live mode ----------
// With the Paritas server (npm start): gateway webhooks, your app and your CI send events to /api/*.
// Without it (static hosting, or the single-file build): the same engine runs in the browser.
async function liveDetect() {
  const L = state.live;
  if (L.mode) return;
  try {
    if (!/^https?:$/.test(location.protocol)) throw new Error('no server');
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 2500);
    const r = await fetch('api/health', { signal: ctl.signal, cache: 'no-store' }); clearTimeout(t);
    const j = await r.json();
    L.mode = j && j.service === 'paritas' ? 'server' : 'browser';
  } catch { L.mode = 'browser'; }
  if (L.mode === 'browser' && !L.store) L.store = new LiveStore();
}

async function liveRefresh() {
  const L = state.live;
  let next;
  if (L.mode === 'server') {
    try { next = await (await fetch('api/live', { cache: 'no-store' })).json(); } catch { return; }
  } else if (L.store) {
    next = { ...L.store.summary(), simulation: L.sim ? { running: !!L.sim.timer, sent: L.sim.sent, total: L.sim.total } : null, security: null };
  } else return;
  const changed = !L.summary || next.version !== L.summary.version || JSON.stringify(next.simulation) !== JSON.stringify(L.summary.simulation);
  L.summary = next;
  if (changed && view() === 'live') $app.innerHTML = viewLive();
}

async function liveStart() {
  const L = state.live;
  if (L.poll) return;
  L.poll = setInterval(liveRefresh, 1000);
  await liveDetect();
  await liveRefresh();
  if (view() === 'live') $app.innerHTML = viewLive();
}
function liveStop() { const L = state.live; if (L.poll) { clearInterval(L.poll); L.poll = null; } }

async function liveSimulate() {
  const L = state.live;
  await liveDetect();
  if (L.mode === 'server') {
    try { await fetch('api/simulate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); } catch { toast('Could not reach the Paritas server.'); }
  } else {
    if (L.sim?.timer) clearInterval(L.sim.timer);
    L.store.reset();
    const { events } = labEvents(Math.floor(Math.random() * 1e9));
    L.sim = { total: events.length, sent: 0, timer: null };
    L.sim.timer = setInterval(() => {
      for (let i = 0; i < 8 && L.sim.sent < events.length; i++) applyEvent(L.store, events[L.sim.sent++]);
      if (L.sim.sent >= events.length) { clearInterval(L.sim.timer); L.sim.timer = null; }
    }, 120);
  }
  toast('Streaming a sale day: watch the events arrive');
  liveRefresh();
}

async function liveReset() {
  const L = state.live;
  if (L.mode === 'server') {
    const r = await fetch('api/reset', { method: 'POST' }).catch(() => null);
    if (!r || !r.ok) { toast(r && r.status === 401 ? 'This server needs an API key to reset.' : 'Could not reach the Paritas server.'); return; }
  } else if (L.store) { if (L.sim?.timer) clearInterval(L.sim.timer); L.sim = null; L.store.reset(); }
  L.summary = null; toast('Live data cleared'); liveRefresh();
}

async function liveOpen() {
  const L = state.live;
  let texts;
  if (L.mode === 'server') {
    const r = await fetch('api/export', { cache: 'no-store' }).catch(() => null);
    if (!r || !r.ok) { toast(r && r.status === 401 ? 'This server needs an API key to export.' : 'Could not reach the Paritas server.'); return; }
    texts = await r.json();
  } else texts = L.store.texts();
  state.files = { orders: { name: 'live-orders', text: texts.ordersText }, payments: { name: 'live-payments', text: texts.paymentsText }, deploys: texts.deploysText ? { name: 'live-deploys', text: texts.deploysText } : null };
  if (run(texts, 'live', { ordersMinor: true, paymentsMinor: true })) go('trace');
}

function viewLive() {
  const L = state.live, S = L.summary;
  const cur2 = S?.currency ?? 'INR';
  const mm = (v) => money(v, cur2);
  const sim = S?.simulation;
  const modePill = !L.mode ? '<span class="pill pill-locked">● Connecting…</span>'
    : L.mode === 'server' ? '<span class="pill pill-good">● Paritas server connected · receiving events</span>'
    : '<span class="pill pill-warn">● Browser demo · no Paritas server on this host</span>';
  const origin = /^https?:$/.test(location.protocol) ? location.origin + location.pathname.replace(/[^/]*$/, '') : 'https://YOUR-PARITAS-SERVER/';
  const kpi = (label, value, tone = '') => `<div class="kpi"><small>${label}</small><b class="${tone}">${value}</b></div>`;
  const feed = S?.feed ?? [];
  const kindTag = { order: 'ORDER', payment: 'PAYMENT', deploy: 'DEPLOY' };
  const causes = S?.causes ?? [];
  const endpoints = [
    ['Razorpay webhook', 'api/webhooks/razorpay', 'Dashboard → Webhooks: payment.captured, payment.failed, refund.processed'],
    ['Stripe webhook', 'api/webhooks/stripe', 'Developers → Webhooks: payment_intent.*, charge.refunded'],
    ['Your app: orders', 'api/orders', 'POST when an order is created, paid or refunded'],
    ['Your CI: deploys', 'api/deploys', 'POST after every deploy so Paritas can name the one that broke things']
  ];
  const ciSnippet = `curl -X POST ${origin}api/deploys \\\n  -H "content-type: application/json" \\\n  -d '{"service":"checkout-api","version":"v2.7"}'`;
  return `<div class="stack">
    <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:16px;align-items:flex-end">
      <div style="display:flex;flex-direction:column;gap:6px;max-width:760px">
        <span class="kicker">LIVE MODE</span>
        <h1 style="font-size:32px;font-weight:800">Catch leaks while the sale is still running</h1>
        <p class="muted" style="margin:0">Point your gateway webhooks, your app and your CI at Paritas. Every event re-runs the J.A.R.V.I.S. engine, so a broken deploy shows up in minutes, not at month-end reconciliation.</p>
      </div>
      ${modePill}
    </div>

    <div class="card" style="display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between">
      <div style="display:flex;flex-wrap:wrap;gap:10px">
        <button class="btn btn-primary btn-lg" data-action="live-sim" ${sim?.running ? 'disabled' : ''}>${sim?.running ? 'Streaming…' : 'Send test events'}</button>
        <button class="btn btn-lg" data-action="live-open" ${S?.ready ? '' : 'disabled'}>Open full trace →</button>
        <button class="link-btn" data-action="live-reset" style="font-size:13px">Clear live data</button>
      </div>
      <span class="muted" style="font-size:13px">${sim ? (sim.running ? `Streaming event ${sim.sent} of ${sim.total} from a simulated sale day with hidden faults` : `Done: ${sim.total} events streamed`) : 'Test events replay a sale day with 2–3 hidden payment bugs and decoy deploys.'}</span>
    </div>
    ${sim?.running ? `<div class="progress"><span style="width:${Math.round((sim.sent / sim.total) * 100)}%"></span></div>` : ''}

    <div class="kpis">
      ${kpi('EVENTS RECEIVED', S ? S.received.toLocaleString('en-IN') : '0')}
      ${kpi('MONEY AT RISK', S?.ready ? mm(S.totalAmount) : '—', S?.ready && S.totalCount ? 'red' : '')}
      ${kpi('OPEN ISSUES', S?.ready ? S.totalCount : '—', S?.ready && S.totalCount ? 'red' : '')}
      ${kpi('SEVERITY', S?.ready && S.severity ? `<span class="sev sev-${S.severity}" style="font-size:20px">${S.severity}</span>` : '—')}
    </div>

    <div class="live-grid">
      <section class="card stack" style="gap:10px">
        <h2 style="font-size:17px">Incoming events</h2>
        ${feed.length ? `<ul class="feed">${feed.map((e) => `<li><span class="tag tag-${e.kind}">${kindTag[e.kind]}</span><span class="mono feed-id">${esc(e.id)}</span><span class="feed-text">${esc(e.text)}</span><span class="feed-amt mono">${e.amount !== null && e.amount !== undefined ? money(e.amount, e.currency || cur2) : ''}</span><small class="muted">${esc(e.source)}</small></li>`).join('')}</ul>`
          : '<p class="muted" style="margin:0">No events yet. Click <b>Send test events</b>, or connect a webhook below.</p>'}
      </section>
      <section class="card stack" style="gap:12px">
        <div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px;flex-wrap:wrap"><h2 style="font-size:17px">Root cause right now</h2><span class="badge-dark" style="font-size:12px;padding:5px 10px">J.A.R.V.I.S. engine</span></div>
        ${!S?.ready ? '<p class="muted" style="margin:0">Waiting for orders and payments…</p>'
          : !causes.length ? `<p class="callout" style="margin:0">${S.totalCount ? 'Issues found, but no single cause stands out yet.' : 'No leaks so far. Money and orders match.'}</p>`
          : causes.slice(0, 4).map((c) => `<div class="live-cause"><div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center"><span class="pill conf-${c.confidence.split(' ')[0]}">${esc(c.confidence)}</span><span class="muted" style="font-size:13px">${plural(c.count, 'issue')} · ${mm(c.amount)}</span></div><b>${esc(c.title)}</b></div>`).join('')}
        ${S?.ruledOut?.filter((x) => x.clean).length ? `<p class="muted" style="margin:0;font-size:13px">Ruled out: ${S.ruledOut.filter((x) => x.clean).map((x) => `<span class="mono">${esc(deployName(x.deploy))}</span>`).join(', ')} (no rise in issues after them)</p>` : ''}
      </section>
    </div>

    <section class="card stack" style="gap:14px">
      <h2 style="font-size:17px">Connect your stack</h2>
      ${L.mode === 'browser' ? '<p class="callout callout-amber" style="margin:0">This copy is running without the Paritas server, so it can\'t receive webhooks. Run <span class="mono">npm start</span> (Node 18+, no dependencies) and these URLs go live.</p>' : ''}
      <div class="table-wrap"><table style="min-width:720px">
        <thead><tr><th>SOURCE</th><th>URL (POST)</th><th>SET UP</th><th></th></tr></thead>
        <tbody>${endpoints.map(([n, path, how]) => `<tr><td><b>${n}</b></td><td class="mono" style="font-size:12.5px">${esc(origin + path)}</td><td class="muted" style="font-size:13px">${how}</td><td><button class="link-btn" data-copy-text="${esc(origin + path)}" style="font-size:13px">Copy</button></td></tr>`).join('')}</tbody>
      </table></div>
      <div class="live-grid">
        <div class="stack" style="gap:8px"><b style="font-size:14px">Add one line to your deploy pipeline</b><pre class="code">${esc(ciSnippet)}</pre><button class="btn" data-copy-text="${esc(ciSnippet)}">Copy command</button></div>
        <div class="stack" style="gap:8px"><b style="font-size:14px">Security</b>
          <ul class="muted" style="margin:0;padding-left:18px;font-size:14px;line-height:1.7">
            <li>Razorpay signatures are checked when <span class="mono">RAZORPAY_WEBHOOK_SECRET</span> is set${S?.security ? (S.security.razorpaySigned ? ' <b style="color:var(--green-ink)">(on)</b>' : ' (off)') : ''}.</li>
            <li>Stripe signatures are checked when <span class="mono">STRIPE_WEBHOOK_SECRET</span> is set${S?.security ? (S.security.stripeSigned ? ' <b style="color:var(--green-ink)">(on)</b>' : ' (off)') : ''}.</li>
            <li>Your app and CI send <span class="mono">Authorization: Bearer</span> with <span class="mono">PARITAS_API_KEY</span>${S?.security ? (S.security.apiKey ? ' <b style="color:var(--green-ink)">(on)</b>' : ' (off)') : ''}.</li>
            <li>New root causes are posted to Slack when <span class="mono">ALERT_WEBHOOK_URL</span> is set${S?.security ? (S.security.alerts ? ' <b style="color:var(--green-ink)">(on)</b>' : ' (off)') : ''}.</li>
            <li>Emails and phone numbers in webhooks are replaced by a pseudonymous ID before storage.</li>
            <li>The dashboard shows totals only: no customer contact details.</li>
          </ul>
        </div>
      </div>
    </section>
  </div>`;
}

function render() {
  const v = view();
  document.querySelectorAll('.tabs a').forEach((a) => { if (a.dataset.tab === v) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  strip(v);
  const seed = v === 'lab' ? hashSeed() : null;
  if (seed !== null && (!state.lab || state.lab.data.lab.seed !== seed)) { newLab(seed); state.lab.challenge = true; }
  $app.innerHTML = { home: viewHome, check: viewCheck, live: viewLive, trace: viewTrace, resolve: viewResolve, lab: viewLab }[v]();
  if (v === 'live') liveStart(); else liveStop();
}
window.addEventListener('hashchange', () => { render(); window.scrollTo(0, 0); });

// ---------- events ----------
$app.addEventListener('change', async (e) => {
  const g = e.target.closest('[data-form=guess] input[name=g]');
  if (g && state.lab && !state.lab.revealed) { state.lab.guess = g.value; render(); return; }
  const input = e.target.closest('[data-file]');
  if (input && input.files[0]) {
    const file = input.files[0];
    if (file.size > 50 * 1024 * 1024) { toast('That file is over 50 MB. Export a shorter date range.'); return; }
    state.files[input.dataset.file] = { name: file.name, text: await file.text() };
    state.problems = null; state.overrides = { orders: {}, payments: {} };
    render();
    return;
  }
  const sel = e.target.closest('[data-map]');
  if (sel && sel.value) {
    state.overrides[sel.dataset.map][sel.dataset.field] = sel.value;
    runUploaded();
  }
});

$app.addEventListener('submit', (e) => {
  if (e.target.closest('[data-form=guess]')) { e.preventDefault(); return; }
  const af = e.target.closest('[data-form=act]');
  if (af) {
    e.preventDefault();
    const by = String(new FormData(af).get('by') || '').trim();
    const f = state.found, iss = f.issue;
    if (!by) { toast('Type your name to approve.'); return; }
    const key = iss ? (iss.paymentId || iss.orderId) : (f.payment?.id || f.order?.id || '');
    const audit = loadAudit();
    // Issues get a recovery check on the next data; a plain follow-up (e.g. resend confirmation) is just logged.
    audit.unshift({ id: Date.now().toString(36), at: Date.now(), by, rule: f.cause?.rule ?? iss?.type ?? 'support', title: f.verdict.label, action: state.actPending, count: 1, amount: iss ? iss.amount : 0, currency: state.report.analysis.currency, keys: key ? [key] : [], fingerprint: state.fingerprint, status: iss ? 'approved' : 'done' });
    saveAudit(audit);
    toast(`Logged: ${state.actPending} · approved by ${by}`);
    state.actPending = null; render(); return;
  }
  const ap = e.target.closest('[data-form=approve]');
  if (ap) { e.preventDefault(); approveRecovery(ap.dataset.rank, String(new FormData(ap).get('by') || '').trim()); return; }
  const form = e.target.closest('[data-form=lookup]');
  if (!form) return;
  e.preventDefault();
  doLookup(new FormData(form).get('q'));
});

function doLookup(q) {
  state.query = String(q ?? '').trim();
  const r = state.report;
  state.actPending = null;
  state.found = lookup({ orders: r.orders, payments: r.payments, analysis: r.analysis, causes: r.trace.causes }, state.query);
  if (view() !== 'resolve') go('resolve'); else render();
}

function challengeUrl() { return appUrl() ? `${appUrl()}#lab/${state.lab.data.lab.seed}` : ''; }
function challengeText() {
  const L = state.lab, r1 = L.report.trace.causes.find((c) => c.rule === 'R1');
  const truth = L.data.lab.truth.find((x) => x.fault === 'webhook_outage');
  const g = L.guess !== 'none' ? L.report.deploys[Number(L.guess)] : null;
  const name = (d) => (d ? `${d.service} ${d.version}`.trim() : 'no deploy');
  const head = L.youRight
    ? `On-call drill #${L.data.lab.seed}: checkout broke and I found the bad deploy (${name(g)}) ✅`
    : `On-call drill #${L.data.lab.seed}: checkout broke and I blamed ${name(g)} ❌`;
  const engine = L.engineRight ? `The J.A.R.V.I.S. engine in Paritas named ${name(r1?.deploy)} ✅` : 'The J.A.R.V.I.S. engine missed it too';
  const url = challengeUrl();
  return `${head}. ${engine}, caught ${L.score.caught}/${L.score.total} hidden payment bugs, and signed its answer before the reveal.${truth && truth.hard && !L.youRight ? ' The trap: a decoy deploy right before the spike.' : ''} Can you beat it?${url ? ' ' + url : ''} #SantaiHackWeek`;
}

function newLab(fixedSeed = null) {
  const seed = fixedSeed ?? Math.floor(Math.random() * 1e9);
  const data = labDataset(seed, { withOutage: true });
  const res = runCheck({ ordersText: data.ordersText, paymentsText: data.paymentsText, deploysText: data.deploysText });
  // Commit (sign) the diagnosis before anyone sees the truth.
  state.lab = { data, report: res.report, score: scoreLab(data.lab.truth, res.report.trace.causes), revealed: false, commit: commitDiagnosis(seed, res.report.trace.causes) };
}

$app.addEventListener('click', (e) => {
  const t = e.target.closest('button, [data-action]');
  if (!t) return;
  const a = t.dataset.action;
  if (t.dataset.leak) { state.openLeak = state.openLeak === t.dataset.leak ? null : t.dataset.leak; render(); if (state.openLeak) document.getElementById('rows')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
  if (t.dataset.recovery !== undefined) { state.recoveryOpen = t.dataset.recovery ? Number(t.dataset.recovery) : null; render(); return; }
  if (t.dataset.undo) { undoRecovery(t.dataset.undo); return; }
  if (t.dataset.copyText) { copy(t.dataset.copyText, 'Copied'); return; }
  if (t.dataset.gotoCause) { document.getElementById('cause-' + t.dataset.gotoCause)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
  if (t.dataset.lookup) { doLookup(t.dataset.lookup); return; }
  if (t.dataset.copyFix) { const c = state.report.trace.causes.find((x) => String(x.rank) === t.dataset.copyFix); copy(c.fix, 'Fix copied'); return; }
  switch (a) {
    case 'sample': loadSample(); break;
    case 'run': runUploaded(); break;
    case 'live-sim': liveSimulate(); break;
    case 'report': download('paritas-incident-report.md', incidentReport()); toast('Incident report downloaded'); break;
    case 'clear-audit': saveAudit([]); render(); break;
    case 'bench': t.disabled = true; t.textContent = 'Running…'; setTimeout(() => { state.bench = runBenchmark(100, Math.floor(Math.random() * 1e6)); render(); }, 30); break;
    case 'copy-commit': copy(`${state.lab.commit.statement}\nsha256: ${state.lab.commit.hash}`, 'Signed statement copied'); break;
    case 'live-reset': liveReset(); break;
    case 'live-open': liveOpen(); break;
    case 'clear-history': try { localStorage.removeItem(HISTORY_KEY); } catch { /* ignore */ } render(); toast('History cleared'); break;
    case 'download-sample': {
      const d = labDataset(...SAMPLE);
      download('sample-orders.csv', d.ordersText); download('sample-payments.csv', d.paymentsText); download('sample-deploys.csv', d.deploysText);
      toast('3 sample files downloaded'); break;
    }
    case 'copy-summary': {
      const r = state.report, an = r.analysis;
      const lines = [`Paritas check: ${m(an.totalAmount)} at risk across ${plural(an.totalCount, 'issue')} (${an.orderCount} orders, ${an.paymentCount} payments).`];
      for (const k of ['L1', 'L2', 'L6', 'L3', 'L5', 'L4']) if (an.byType[k].count) lines.push(`• ${an.byType[k].title}: ${an.byType[k].count} (${m(an.byType[k].amount)})`);
      if (r.trace.causes.length) { lines.push('Root causes:'); r.trace.causes.forEach((c) => lines.push(`${c.rank}. ${c.title} (confidence: ${c.confidence})`)); }
      lines.push('Checked with Paritas');
      copy(lines.join('\n'), 'Summary copied: no IDs or customer data'); break;
    }
    case 'download-issues': {
      const rows = state.report.analysis.issues.map((i) => ({ leak: LEAK_TYPES[i.type].title, order_id: i.orderId, payment_id: i.paymentId, amount: (i.amount / 100).toFixed(2), method: i.method, time: i.time !== null ? new Date(i.time).toISOString() : '', detail: i.detail, action: LEAK_TYPES[i.type].action }));
      download('paritas-issues.csv', toCSV(rows)); break;
    }
    case 'copy-reply': copy(state.found.reply, 'Reply copied'); break;
    case 'act': state.actPending = t.dataset.label; render(); setTimeout(() => document.querySelector('[data-form=act] input')?.focus(), 0); break;
    case 'act-cancel': state.actPending = null; render(); break;
    case 'simulate': newLab(); if (hashSeed() !== null) { history.replaceState(null, '', '#lab'); } render(); break;
    case 'reveal': {
      e.preventDefault();
      const L = state.lab; if (!L || L.revealed || L.guess === undefined) break;
      L.revealed = true; L.verified = verifyCommit(L.commit);
      const truth = L.data.lab.truth.find((x) => x.fault === 'webhook_outage');
      const g = L.guess !== 'none' ? L.report.deploys[Number(L.guess)] : null;
      L.youRight = !!truth && !!g && g.service === truth.deploy.service && g.version === truth.deploy.version;
      L.engineRight = !!L.score.rows.find((x) => x.fault === 'webhook_outage' && x.match);
      state.drill.rounds++; if (L.youRight) state.drill.you++; if (L.engineRight) state.drill.engine++;
      state.labRuns++; state.labCaught += L.score.caught; state.labTotal += L.score.total;
      render(); break;
    }
    case 'lab-open': {
      const d = state.lab.data;
      state.files = { orders: { name: 'lab-orders.csv', text: d.ordersText }, payments: { name: 'lab-payments.csv', text: d.paymentsText }, deploys: { name: 'lab-deploys.csv', text: d.deploysText } };
      if (run({ ordersText: d.ordersText, paymentsText: d.paymentsText, deploysText: d.deploysText }, 'lab')) go('check');
      break;
    }
    case 'lab-download': {
      const d = state.lab.data;
      download('lab-orders.csv', d.ordersText); download('lab-payments.csv', d.paymentsText); download('lab-deploys.csv', d.deploysText); break;
    }
    case 'share-lab': copy(challengeText(), appUrl() ? 'Challenge copied: anyone who opens the link gets the same incident' : 'Result copied'); break;
    case 'share-x': window.open('https://twitter.com/intent/tweet?text=' + encodeURIComponent(challengeText()), '_blank', 'noopener'); break;
    case 'share-li': copy(challengeText(), 'Post text copied: paste it into LinkedIn'); window.open('https://www.linkedin.com/sharing/share-offsite/?url=' + encodeURIComponent(challengeUrl()), '_blank', 'noopener'); break;
  }
});

render();
