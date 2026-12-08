// Benchmark: the J.A.R.V.I.S. evidence score vs simple rules a busy team might use,
// on the same blind sale days. Like J.A.R.V.I.S.'s 15/15 table, but for money.
import { runCheck, labDataset } from './index.js';
import { scoreLab } from './lab.js';

const same = (a, b) => !!a && !!b && a.service === b.service && a.version === b.version;

export const BASELINES = [
  { id: 'latest', name: 'Blame the latest deploy before the spike' },
  { id: 'last', name: 'Blame the last deploy of the day' },
  { id: 'random', name: 'Pick a deploy at random (expected)' }
];

export function runBenchmark(days = 100, startSeed = 1) {
  const out = {
    days: 0, outageDays: 0, hardDays: 0,
    paritas: { deployRight: 0, hardRight: 0, faultsCaught: 0, faultsTotal: 0, falseAlarms: 0 },
    baselines: Object.fromEntries(BASELINES.map((b) => [b.id, { right: 0, hardRight: 0 }]))
  };
  for (let seed = startSeed; seed < startSeed + days; seed++) {
    const d = labDataset(seed);
    const res = runCheck(d);
    if (!res.ok) continue;
    out.days++;
    const { trace, deploys } = res.report;
    const s = scoreLab(d.lab.truth, trace.causes);
    out.paritas.faultsCaught += s.caught; out.paritas.faultsTotal += s.total; out.paritas.falseAlarms += s.falseAlarms.length;

    const t = d.lab.truth.find((x) => x.fault === 'webhook_outage');
    if (!t) continue;
    out.outageDays++;
    if (t.hard) out.hardDays++;
    const r1 = trace.causes.find((c) => c.rule === 'R1');
    const start = r1 ? r1.windowStart : null;
    const ok = (flag, key) => { if (flag) { key.right++; if (t.hard) key.hardRight++; } };

    if (r1 && same(r1.deploy, t.deploy)) { out.paritas.deployRight++; if (t.hard) out.paritas.hardRight++; }

    const before = start === null ? [] : deploys.filter((x) => x.time <= start);
    ok(before.length && same(before[before.length - 1], t.deploy), out.baselines.latest);
    ok(deploys.length && same(deploys[deploys.length - 1], t.deploy), out.baselines.last);
    // Random: expected value, 1 / number of deploys that day
    const b = out.baselines.random;
    b.right += deploys.length ? 1 / deploys.length : 0;
    if (t.hard) b.hardRight += deploys.length ? 1 / deploys.length : 0;
  }
  const r = (x) => Math.round(x * 10) / 10;
  for (const b of Object.values(out.baselines)) { b.right = r(b.right); b.hardRight = r(b.hardRight); }
  return out;
}
