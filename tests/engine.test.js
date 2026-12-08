import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCheck, labDataset, scoreLab, parseCSV, lookup } from '../src/engine/index.js';

test('CSV parser handles quotes, commas and CRLF', () => {
  const { headers, rows } = parseCSV('a,b\r\n"x, y","say ""hi"""\r\n');
  assert.deepEqual(headers, ['a', 'b']);
  assert.deepEqual(rows[0], { a: 'x, y', b: 'say "hi"' });
});

test('Blind Lab: every injected fault is caught with no false alarms (300 sale days)', () => {
  let caught = 0, total = 0, falseAlarms = 0;
  const failures = [];
  for (let seed = 1; seed <= 300; seed++) {
    const { lab, ordersText, paymentsText, deploysText } = labDataset(seed);
    const res = runCheck({ ordersText, paymentsText, deploysText });
    assert.ok(res.ok, `seed ${seed}: check failed`);
    const score = scoreLab(lab.truth, res.report.trace.causes);
    caught += score.caught; total += score.total; falseAlarms += score.falseAlarms.length;
    if (score.caught !== score.total || score.falseAlarms.length) {
      failures.push({ seed, faults: lab.faults, said: res.report.trace.causes.map((c) => c.rule), missed: score.rows.filter((r) => !r.match).map((r) => r.fault) });
    }
  }
  assert.equal(failures.length, 0, `${caught}/${total} caught, ${falseAlarms} false alarms. First failures: ${JSON.stringify(failures.slice(0, 5))}`);
});

test('Decoy deploys are ruled out and the culprit deploy is named', () => {
  for (let seed = 1; seed <= 100; seed++) {
    const { lab, ordersText, paymentsText, deploysText } = labDataset(seed);
    if (!lab.faults.includes('webhook_outage')) continue;
    const { report } = runCheck({ ordersText, paymentsText, deploysText });
    const r1 = report.trace.causes.find((c) => c.rule === 'R1');
    assert.equal(r1.confidence, 'High', `seed ${seed}`);
    assert.ok(report.trace.ruledOut.every((x) => x.clean), `seed ${seed}: a decoy was not ruled out cleanly`);
  }
});

test('Payments in paise and orders in rupees are matched without false mismatches', () => {
  const { ordersText, paymentsText } = labDataset(7);
  const { report } = runCheck({ ordersText, paymentsText });
  const mismatches = report.analysis.byType.L4.issues.filter((i) => i.amount > 1);
  assert.equal(mismatches.length, 0);
});

test('Missing columns give a friendly message instead of a crash', () => {
  const res = runCheck({ ordersText: 'foo,bar\n1,2\n', paymentsText: 'id,amount,status\np1,100,captured\n' });
  assert.equal(res.ok, false);
  assert.match(res.problems[0].message, /couldn't find a column/);
});

test('Empty files give a friendly message', () => {
  const res = runCheck({ ordersText: '', paymentsText: '' });
  assert.equal(res.ok, false);
  assert.equal(res.problems.length, 2);
});

test('Customer lookup finds a charged-no-order payment and drafts a reply', () => {
  for (let seed = 1; seed <= 50; seed++) {
    const { lab, ordersText, paymentsText, deploysText } = labDataset(seed);
    if (!lab.faults.includes('webhook_outage')) continue;
    const { report } = runCheck({ ordersText, paymentsText, deploysText });
    const r1 = report.trace.causes.find((c) => c.rule === 'R1');
    const res = lookup({ ...report, causes: report.trace.causes }, r1.issueKeys[0]);
    assert.equal(res.status, 'found');
    assert.equal(res.verdict.label, 'Charged, no order');
    assert.ok(res.cause && res.cause.rule === 'R1');
    assert.match(res.reply, /received your payment/);
    return;
  }
});

test('Benchmark: evidence score names the culprit deploy on every outage day; "latest deploy" fails on hard days', async () => {
  const { runBenchmark } = await import('../src/engine/bench.js');
  const b = runBenchmark(120, 1);
  assert.ok(b.hardDays > 10);
  assert.equal(b.paritas.deployRight, b.outageDays);
  assert.equal(b.paritas.hardRight, b.hardDays);
  assert.equal(b.baselines.latest.hardRight, 0);
});

test('Signed diagnosis: SHA-256 commit verifies, and any edit breaks it', async () => {
  const { commitDiagnosis, verifyCommit } = await import('../src/engine/sign.js');
  const { createHash } = await import('node:crypto');
  const c = commitDiagnosis(42, [{ rule: 'R1', confidence: 'High', deploy: { service: 'checkout-api', version: 'v2.6' }, count: 9 }], 1);
  assert.equal(c.hash, createHash('sha256').update(c.statement).digest('hex'));
  assert.ok(verifyCommit(c));
  assert.ok(!verifyCommit({ ...c, statement: c.statement.replace('R1', 'R2') }));
});

test('Severity uses fixed thresholds', () => {
  const d = labDataset(5, { faults: ['webhook_outage'] });
  assert.equal(runCheck(d).report.trace.severity.level, 'SEV1');
  const f = labDataset(5, { faults: ['float_bug'] });
  assert.equal(runCheck(f).report.trace.severity.level, 'SEV3');
});

test('On-call drill days (always an outage) are diagnosed right, deploy named, 300 days', () => {
  for (let seed = 1000; seed < 1300; seed++) {
    const d = labDataset(seed, { withOutage: true });
    assert.ok(d.lab.faults.includes('webhook_outage'));
    const r = runCheck(d).report;
    const s = scoreLab(d.lab.truth, r.trace.causes);
    assert.equal(s.caught, s.total, `seed ${seed}`);
    assert.equal(s.falseAlarms.length, 0, `seed ${seed}`);
  }
});
