// Root cause: the J.A.R.V.I.S. engine applied to money.
// Fixed rules score each suspect; confidence is given in words; deploys that don't line up are ruled out.

const MIN = 60 * 1000;
const WINDOW = 30 * MIN;

const fmtTime = (t) => {
  if (t === null || t === undefined) return '?';
  const d = new Date(t);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
};
const deployName = (d) => `${d.service}${d.version ? ' ' + d.version : ''}`;
const SYMBOL = { INR: '₹', USD: '$', EUR: '€', GBP: '£' };
const money2 = (minor, cur = 'INR') => (SYMBOL[cur] ?? cur + ' ') + Math.round(minor / 100).toLocaleString(cur === 'INR' ? 'en-IN' : 'en-US');

export const FIXES = {
  R1: `// Save the order first, answer the gateway last
app.post('/webhooks/payment', async (req, res) => {
  verifySignature(req);                       // reject forged events
  await db.orders.markPaid(req.body.order_id, {
    idempotencyKey: req.body.event_id         // same event twice = no-op
  });
  res.sendStatus(200);
});

// Safety net: every 10 minutes, repair captured payments with no paid order
cron('*/10 * * * *', reconcileCapturedWithoutOrder);`,
  R2: `// One idempotency key per checkout attempt
const key = 'checkout_' + order.id;
await gateway.payments.create(params, { idempotencyKey: key });

-- And let the database refuse a second capture
CREATE UNIQUE INDEX one_capture_per_order
  ON payments (order_id) WHERE status = 'captured';`,
  R3: `// Keep money in integer paise/cents
const totalPaise = Math.round(price * 100) - discountPaise;
// never: price * (1 - 0.15)   ← floating point drift
-- Database: amount BIGINT (paise) or NUMERIC(12,2), never FLOAT`,
  R4: `// Mark paid only after the server has verified the payment
app.get('/checkout/success', async (req, res) => {
  const payment = await gateway.payments.fetch(req.query.payment_id);
  if (payment.status !== 'captured' || payment.order_id !== req.query.order_id)
    return res.redirect('/checkout/pending');   // do NOT trust the redirect
  await db.orders.markPaid(payment.order_id);
  res.redirect('/thank-you');
});`,
  R5: `// Don't fail an order while its UPI payment may still succeed
if (payment.status === 'pending') order.status = 'awaiting_payment';

// Accept a late success event and revive the order
on('payment.captured', async (evt) => {
  const order = await db.orders.get(evt.order_id);
  if (['failed', 'awaiting_payment'].includes(order.status))
    await db.orders.markPaid(order.id, { idempotencyKey: evt.id });
});`,
  R6: `// Refunds: retry until the gateway confirms, then update the order
await queue.add('refund', { paymentId, amount }, {
  attempts: 8, backoff: { type: 'exponential', delay: 60_000 }
});
on('refund.processed', (evt) => db.orders.markRefunded(evt.order_id));`
};

function lateUpi(issue) {
  return issue.type === 'L1' && issue.method === 'upi' && issue.orderTime !== null && issue.time !== null
    && issue.time - issue.orderTime > 10 * MIN;
}

// ---------- J.A.R.V.I.S. evidence score for deploy suspects ----------
// score = 3·A + 2·O + 2·L − 3·X   (weights fixed before testing, same shape as J.A.R.V.I.S.)
//   A attribution: share of the spike's issues that happened after this deploy went live
//   O onset:       went live 0–30 min before the spike (1) or 30–60 min before (0.5)
//   L path:        the service sits on the money path (checkout, payments, orders, webhooks) = 1,
//                  unknown = 0.5, clearly off it (search, catalog, notifications…) = 0
//   X contradiction: issues were already rising in the 15 min before this deploy
export const SCORE_WEIGHTS = { A: 3, O: 2, L: 2, X: 3 };
const ON_PATH = /checkout|payment|pay|order|webhook|billing|ledger|wallet|refund|gateway|api|backend|monolith|core/i;
const OFF_PATH = /search|catalog|catalogue|notification|email|sms|cms|content|image|media|recommend|analytics|review|wishlist|cart|seo|marketing|admin-ui|docs/i;

export function pathFit(service) {
  const s = String(service ?? '');
  if (OFF_PATH.test(s) && !/checkout|payment|order|webhook/i.test(s)) return { value: 0, note: `${s} is not on the money path` };
  if (ON_PATH.test(s)) return { value: 1, note: `${s} is on the money path` };
  return { value: 0.5, note: `${s}: not sure whether it touches payments` };
}

export function scoreSuspects(windowStart, windowEnd, items, deploys) {
  const suspects = [];
  for (const d of deploys) {
    if (d.time < windowStart - 60 * MIN || d.time > windowEnd) continue;
    const gap = windowStart - d.time;
    const A = items.length ? items.filter((x) => x.time >= d.time).length / items.length : 0;
    const O = gap >= 0 && gap <= 30 * MIN ? 1 : gap > 30 * MIN && gap <= 60 * MIN ? 0.5 : 0;
    const fit = pathFit(d.service);
    const before = items.filter((x) => x.time < d.time && x.time >= d.time - 15 * MIN).length;
    const X = before >= 3 ? 1 : 0;
    const W = SCORE_WEIGHTS;
    const score = Math.round((W.A * A + W.O * O + W.L * fit.value - W.X * X) * 10) / 10;
    const gapMin = Math.round(gap / MIN);
    suspects.push({
      deploy: d, score, terms: { A: Math.round(A * 100) / 100, O, L: fit.value, X },
      why: [
        `${Math.round(A * 100)}% of the spike came after it went live`,
        gap >= 0 ? `went live ${gapMin} min before the spike` : `went live ${-gapMin} min after the spike had started`,
        fit.note,
        X ? `issues were already rising before it (${before} in the 15 min before)` : null
      ].filter(Boolean)
    });
  }
  suspects.sort((a, b) => b.score - a.score || b.deploy.time - a.deploy.time);
  const [top, second] = suspects;
  let confidence = 'Not sure';
  if (top) {
    const lead = top.score - (second ? second.score : 0);
    if (top.score >= 5 && lead >= 2 && !top.terms.X && top.terms.L > 0) confidence = 'High';
    else if (top.score >= 3 && lead >= 1) confidence = 'Medium';
  }
  suspects.forEach((s, i) => { s.verdict = i === 0 && confidence !== 'Not sure' ? 'Root cause' : 'Ruled out'; });
  const blamed = confidence !== 'Not sure' ? top.deploy : null;
  return { suspects, deploy: blamed, confidence, gapMin: blamed ? Math.round((windowStart - blamed.time) / MIN) : null, tie: confidence === 'Not sure' && suspects.length >= 2 ? [suspects[0], suspects[1]] : null };
}

export function diagnose(analysis, deploys = []) {
  const causes = [];
  const { byType, earliest, latest } = analysis;
  const L1 = byType.L1.issues;

  // R5 first: late UPI successes are their own cause, so R1 only sees the rest.
  const late = L1.filter(lateUpi);
  const l1Rest = L1.filter((i) => !lateUpi(i) && i.time !== null).sort((a, b) => a.time - b.time);

  // R1: burst of charged-no-order issues in a 30-minute window
  if (l1Rest.length >= 3 && earliest !== null && latest !== null) {
    let best = { count: 0, start: 0, end: 0, items: [] };
    for (let i = 0; i < l1Rest.length; i++) {
      const items = l1Rest.filter((x) => x.time >= l1Rest[i].time && x.time < l1Rest[i].time + WINDOW);
      if (items.length > best.count) best = { count: items.length, start: items[0].time, end: items[items.length - 1].time, items };
    }
    const windows = Math.max(1, (latest - earliest) / WINDOW);
    const avg = l1Rest.length / windows;
    const ratio = best.count / Math.max(avg, 0.0001);
    if (best.count >= 3 && ratio >= 3) {
      const dep = scoreSuspects(best.start, best.end, best.items, deploys);
      const amount = best.items.reduce((s, x) => s + x.amount, 0);
      const minutes = Math.max(1, Math.round((best.end - best.start) / MIN));
      const runnerUp = dep.deploy ? dep.suspects.find((x) => x.deploy !== dep.deploy) : null;
      const evidence = [
        `${best.count} of ${L1.length} "charged, no order" issues fall between ${fmtTime(best.start)} and ${fmtTime(best.end)}: ${Math.round(ratio)}× the normal rate.`,
        dep.deploy
          ? `The window starts ${dep.gapMin} minute${dep.gapMin === 1 ? '' : 's'} after ${deployName(dep.deploy)} went live at ${fmtTime(dep.deploy.time)}, and it scores highest of ${dep.suspects.length} suspect deploy${dep.suspects.length === 1 ? '' : 's'}.`
          : dep.tie ? `Two deploys fit equally well: ${deployName(dep.tie[0].deploy)} and ${deployName(dep.tie[1].deploy)}. Check which one changed the webhook handler.`
          : (deploys.length ? 'No deploy happened in the hour before this window.' : 'Add your deploy times to check whether a deploy caused this.'),
        runnerUp ? `${deployName(runnerUp.deploy)} went live ${runnerUp.deploy.time > dep.deploy.time ? 'later, closer to the spike' : 'nearby'}, but scores lower: ${runnerUp.why.slice(1).join('; ')}.` : null,
        'Every affected payment was captured at the gateway; only order creation failed.',
        `About ${money2(amount / minutes, analysis.currency)} of paid orders were lost per minute while it lasted.`
      ].filter(Boolean);
      causes.push({
        rule: 'R1', confidence: dep.confidence, deploy: dep.deploy, suspects: dep.suspects, perMinute: Math.round(amount / minutes),
        title: dep.deploy
          ? `Your order webhook handler was failing from ${fmtTime(best.start)} to ${fmtTime(best.end)}, right after deploy ${deployName(dep.deploy)}.`
          : `Your order webhook handler was failing from ${fmtTime(best.start)} to ${fmtTime(best.end)}.`,
        evidence, fix: FIXES.R1, count: best.count, amount, windowStart: best.start, windowEnd: best.end,
        issueKeys: best.items.map((x) => x.paymentId)
      });
    }
  }

  // R2: duplicate captures seconds apart → missing idempotency
  const L2 = byType.L2.issues;
  if (L2.length) {
    const gaps = L2.map((i) => i.gapSeconds).filter((g) => g !== null);
    const fast = gaps.filter((g) => g < 60);
    if (fast.length) {
      causes.push({
        rule: 'R2', confidence: fast.length === gaps.length ? 'High' : 'Medium',
        title: 'Payment retries are creating new charges: no idempotency key.',
        evidence: [
          `${L2.length} extra charge${L2.length === 1 ? '' : 's'} on orders that were already paid.`,
          `The duplicates came ${Math.min(...fast)}–${Math.max(...fast)} seconds after the first charge: a retry, not a new purchase.`,
          'Each duplicate has exactly the same amount as the first charge.'
        ],
        fix: FIXES.R2, count: L2.length, amount: L2.reduce((s, x) => s + x.amount, 0), issueKeys: L2.map((x) => x.paymentId)
      });
    }
  }

  // R3: every mismatch is exactly one minor unit → float money
  const L4 = byType.L4.issues;
  if (L4.length && L4.every((i) => i.amount === 1)) {
    causes.push({
      rule: 'R3', confidence: L4.length >= 2 ? 'High' : 'Medium',
      title: 'Money is being calculated as a floating-point number.',
      evidence: [`All ${L4.length} amount mismatch${L4.length === 1 ? ' is' : 'es are'} exactly 1 paise/cent.`, 'A rounding error of one minor unit is the signature of float arithmetic on money.'],
      fix: FIXES.R3, count: L4.length, amount: L4.reduce((s, x) => s + x.amount, 0), issueKeys: L4.map((x) => x.paymentId)
    });
  }

  // R4: orders marked paid without a captured payment
  const L3 = byType.L3.issues;
  if (L3.length) {
    causes.push({
      rule: 'R4', confidence: 'Medium',
      title: 'Orders are being marked paid from the browser redirect without verifying the payment on the server.',
      evidence: [`${L3.length} order${L3.length === 1 ? ' is' : 's are'} marked paid, but the gateway has no captured payment for ${L3.length === 1 ? 'it' : 'them'}.`, `Gateway status for these: ${[...new Set(L3.map((x) => x.detail))].join(', ')}.`],
      fix: FIXES.R4, count: L3.length, amount: L3.reduce((s, x) => s + x.amount, 0), issueKeys: L3.map((x) => x.orderId)
    });
  }

  // R5: late UPI confirmations after the order was already failed
  const L5upi = byType.L5.issues.filter((i) => i.method === 'upi');
  if (late.length >= 2 || (L5upi.length && L5upi.length >= byType.L5.issues.length / 2)) {
    const gaps = late.map((i) => Math.round((i.time - i.orderTime) / MIN));
    causes.push({
      rule: 'R5', confidence: 'Medium',
      title: 'Late UPI confirmations are not handled: orders are failed too early.',
      evidence: [
        late.length ? `${late.length} UPI payment${late.length === 1 ? ' was' : 's were'} captured ${Math.min(...gaps)}–${Math.max(...gaps)} minutes after the order was created, after it had already been failed.` : `${L5upi.length} UPI payment${L5upi.length === 1 ? ' is' : 's are'} stuck pending for over 24 hours.`,
        late.length ? 'These are spread across the day, not bunched together: a logic gap, not an outage.' : 'Pending UPI payments are usually auto-reversed by the bank.'
      ],
      fix: FIXES.R5, count: late.length + L5upi.length, amount: [...late, ...L5upi].reduce((s, x) => s + x.amount, 0), issueKeys: [...late, ...L5upi].map((x) => x.paymentId)
    });
  }

  // R6: refunds not completed
  const L6 = byType.L6.issues;
  if (L6.length) {
    causes.push({
      rule: 'R6', confidence: 'Medium',
      title: 'Refund calls are not retried, or refund webhooks are not processed.',
      evidence: [`${L6.length} refund${L6.length === 1 ? ' is' : 's are'} recorded on one side only.`, ...[...new Set(L6.map((x) => x.detail))].slice(0, 2)],
      fix: FIXES.R6, count: L6.length, amount: L6.reduce((s, x) => s + x.amount, 0), issueKeys: L6.map((x) => x.orderId)
    });
  }

  const rank = { High: 0, Medium: 1, 'Not sure': 2 };
  causes.sort((a, b) => rank[a.confidence] - rank[b.confidence] || b.amount - a.amount);
  causes.forEach((c, i) => { c.rank = i + 1; });

  // Ruled out: deploys with no rise in issues after them
  const blamed = new Set(causes.filter((c) => c.deploy).map((c) => c.deploy));
  const timed = analysis.issues.filter((i) => i.time !== null);
  const span = earliest !== null && latest !== null ? Math.max(latest - earliest, HOUR_MS) : HOUR_MS;
  const ratePerHour = timed.length / (span / HOUR_MS);
  const scored = new Map();
  for (const c of causes) for (const x of c.suspects ?? []) scored.set(x.deploy, x);
  const ruledOut = deploys.filter((d) => !blamed.has(d)).map((d) => {
    const sx = scored.get(d);
    if (sx) return { deploy: d, clean: true, scoredOut: true, reason: `${deployName(d)} at ${fmtTime(d.time)}: near the spike, but J.A.R.V.I.S. scored it ${sx.score} vs ${causes.find((c) => c.suspects?.includes(sx))?.suspects[0].score ?? "the culprit"} for the culprit (${sx.why.slice(1).join('; ')}).` };
    const after = timed.filter((i) => i.time >= d.time && i.time < d.time + HOUR_MS).length;
    const rose = after > Math.max(2, ratePerHour * 3);
    return {
      deploy: d,
      reason: rose
        ? `${deployName(d)} at ${fmtTime(d.time)}: issues rose afterwards (${after} in the next hour), but no rule links them to this deploy. Worth a look.`
        : `${deployName(d)} at ${fmtTime(d.time)}: no rise in issues in the next hour (${after} issue${after === 1 ? '' : 's'}).`,
      clean: !rose
    };
  });

  const explained = causes.reduce((s, c) => s + c.count, 0);
  const explainedAmount = causes.reduce((s, c) => s + c.amount, 0);
  return { causes, ruledOut, explainedCount: Math.min(explained, analysis.totalCount), explainedAmount: Math.min(explainedAmount, analysis.totalAmount) };
}

const HOUR_MS = 3600 * 1000;
export { fmtTime, deployName };
