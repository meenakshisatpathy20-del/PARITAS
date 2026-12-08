// Paritas server: serves the app and runs Live mode.
// No dependencies. Listens on PORT (default 8080). Data is kept in a JSON file (PARITAS_DATA, default data/live.json).
//
//   POST /api/webhooks/razorpay   Razorpay webhook   (checks X-Razorpay-Signature if RAZORPAY_WEBHOOK_SECRET is set)
//   POST /api/webhooks/stripe     Stripe webhook     (checks Stripe-Signature if STRIPE_WEBHOOK_SECRET is set)
//   POST /api/orders              your app: order created / paid / refunded
//   POST /api/payments            any other gateway, in Paritas' own shape
//   POST /api/deploys             your CI: a deploy went live
//   GET  /api/live                live summary for the dashboard (no customer data)
//   GET  /api/export              orders / payments / deploys as CSV, to open in Money check
//   POST /api/simulate            stream a simulated sale day with hidden faults
//   POST /api/reset               clear live data
//
// Alerts: set ALERT_WEBHOOK_URL (a Slack incoming webhook, or anything that accepts {"text": ...}) and
// Paritas posts once for every new root cause it finds in live data.
//
// If PARITAS_API_KEY is set, /api/orders, /api/payments, /api/deploys, /api/reset and /api/export need
// "Authorization: Bearer <key>".
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { readFileSync, existsSync } from 'node:fs';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { extname, join, normalize, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LiveStore, labEvents, applyEvent } from '../src/engine/live.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.csv': 'text/csv; charset=utf-8', '.md': 'text/plain; charset=utf-8' };
const MAX_BODY = 1024 * 1024;

export function verifyRazorpay(raw, signature, secret) {
  if (!secret) return true;
  if (!signature) return false;
  return safeEqual(createHmac('sha256', secret).update(raw).digest('hex'), String(signature));
}

export function verifyStripe(raw, header, secret, now = Date.now(), toleranceSec = 300) {
  if (!secret) return true;
  if (!header) return false;
  const parts = Object.fromEntries(String(header).split(',').map((kv) => kv.split('=').map((s) => s.trim())).filter((p) => p.length === 2 && p[0] !== 'v1'));
  const sigs = String(header).split(',').map((s) => s.trim()).filter((s) => s.startsWith('v1=')).map((s) => s.slice(3));
  const t = Number(parts.t);
  if (!t || Math.abs(now / 1000 - t) > toleranceSec) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return sigs.some((s) => safeEqual(expected, s));
}

function safeEqual(a, b) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function createParitasServer({ dataFile = process.env.PARITAS_DATA || join(ROOT, 'data/live.json'), env = process.env, tickMs = 120, batch = 8 } = {}) {
  let snapshot = null;
  try { if (dataFile && existsSync(dataFile)) snapshot = JSON.parse(readFileSync(dataFile, 'utf8')); } catch { snapshot = null; }
  const store = new LiveStore(snapshot);
  let sim = null; // { timer, total, sent, faults }
  let saveTimer = null;
  let alertTimer = null;
  const alerted = new Set();
  const alertsSent = [];

  // One message per new root cause, sent at most every 2 s (events arrive in bursts).
  const checkAlerts = () => {
    if (!env.ALERT_WEBHOOK_URL || alertTimer) return;
    alertTimer = setTimeout(async () => {
      alertTimer = null;
      const sum = store.summary();
      if (!sum.ready) return;
      for (const c of sum.causes) {
        const key = c.rule + '|' + (c.deploy ? c.deploy.service + ' ' + c.deploy.version : '');
        if (alerted.has(key)) continue;
        alerted.add(key);
        const text = `:rotating_light: *Paritas ${sum.severity ?? ''}*: ${c.title}\nConfidence: ${c.confidence} · ${c.count} payment${c.count === 1 ? '' : 's'} affected so far.\nEvidence: ${c.evidence[0]}`;
        alertsSent.push({ at: Date.now(), key, text });
        try { await fetch(env.ALERT_WEBHOOK_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) }); }
        catch (e) { console.error('Alert failed:', e.message); }
      }
    }, 2000);
  };

  const save = () => {
    checkAlerts();
    if (!dataFile || saveTimer) return;
    saveTimer = setTimeout(async () => {
      saveTimer = null;
      try { await mkdir(dirname(dataFile), { recursive: true }); await writeFile(dataFile, JSON.stringify(store.snapshot())); } catch (e) { console.error('Could not save live data:', e.message); }
    }, 500);
  };

  const send = (res, code, body, type = 'application/json; charset=utf-8') => {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const authed = (req) => !env.PARITAS_API_KEY || req.headers.authorization === `Bearer ${env.PARITAS_API_KEY}`;

  const readBody = (req) => new Promise((ok, fail) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { fail(new Error('Body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')));
    req.on('error', fail);
  });
  const parse = (raw) => { try { return raw ? JSON.parse(raw) : {}; } catch { throw Object.assign(new Error('Body is not valid JSON'), { code: 400 }); } };

  function startSim(seed) {
    if (sim) clearInterval(sim.timer);
    store.reset();
    const { events, faults } = labEvents(seed);
    sim = { total: events.length, sent: 0, faults, seed };
    sim.timer = setInterval(() => {
      for (let i = 0; i < batch && sim.sent < events.length; i++) applyEvent(store, events[sim.sent++]);
      save();
      if (sim.sent >= events.length) { clearInterval(sim.timer); sim.timer = null; }
    }, tickMs);
    return { total: events.length };
  }

  async function api(req, res, path) {
    const m = req.method;
    if (m === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization', 'access-control-allow-methods': 'GET, POST' }); res.end(); return; }
    if (path === '/api/health' && m === 'GET') return send(res, 200, { ok: true, service: 'paritas', engine: 'J.A.R.V.I.S.', live: true });
    if (path === '/api/live' && m === 'GET') {
      return send(res, 200, { ...store.summary(), simulation: sim ? { running: !!sim.timer, sent: sim.sent, total: sim.total } : null, security: { razorpaySigned: !!env.RAZORPAY_WEBHOOK_SECRET, stripeSigned: !!env.STRIPE_WEBHOOK_SECRET, apiKey: !!env.PARITAS_API_KEY, alerts: !!env.ALERT_WEBHOOK_URL }, alerts: alertsSent.slice(-5).reverse() });
    }
    if (m !== 'POST' && path !== '/api/export') return send(res, 405, { error: 'Use POST' });

    if (path === '/api/webhooks/razorpay') {
      const raw = await readBody(req);
      if (!verifyRazorpay(raw, req.headers['x-razorpay-signature'], env.RAZORPAY_WEBHOOK_SECRET)) return send(res, 401, { error: 'Bad Razorpay signature' });
      const row = store.ingestRazorpay(parse(raw)); save();
      return send(res, 200, { ok: true, payment_id: row.id });
    }
    if (path === '/api/webhooks/stripe') {
      const raw = await readBody(req);
      if (!verifyStripe(raw, req.headers['stripe-signature'], env.STRIPE_WEBHOOK_SECRET)) return send(res, 400, { error: 'Bad Stripe signature' });
      const row = store.ingestStripe(parse(raw)); save();
      return send(res, 200, { received: true, payment_id: row.id });
    }
    if (path === '/api/simulate') {
      const body = parse(await readBody(req));
      return send(res, 202, { ok: true, ...startSim(Number(body.seed) || Math.floor(Math.random() * 1e9)) });
    }
    if (!authed(req)) return send(res, 401, { error: 'Missing or wrong API key' });
    if (path === '/api/export' && m === 'GET') return send(res, 200, store.texts());
    if (path === '/api/orders') { const r = store.upsertOrder(parse(await readBody(req))); save(); return send(res, 200, { ok: true, order_id: r.order_id }); }
    if (path === '/api/payments') { const r = store.upsertPayment(parse(await readBody(req))); save(); return send(res, 200, { ok: true, payment_id: r.id }); }
    if (path === '/api/deploys') { const r = store.addDeploy(parse(await readBody(req))); save(); return send(res, 200, { ok: true, deploy: r }); }
    if (path === '/api/reset') { if (sim?.timer) clearInterval(sim.timer); sim = null; store.reset(); save(); return send(res, 200, { ok: true }); }
    return send(res, 404, { error: 'No such endpoint' });
  }

  async function staticFile(req, res, path) {
    if (path.endsWith('/')) path += 'index.html';
    const file = normalize(join(ROOT, path));
    const rel = file.slice(ROOT.length);
    // Only the app itself is public: never data/, server code, .git or config files.
    if (!file.startsWith(ROOT + '/') || !(/^\/(index\.html|styles\.css|favicon\.svg)$/.test(rel) || /^\/(src|dist|assets)\//.test(rel))) return send(res, 404, 'Not found', 'text/plain');
    try {
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch { send(res, 404, 'Not found', 'text/plain'); }
  }

  const server = createServer(async (req, res) => {
    let path;
    try { path = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { return send(res, 400, 'Bad URL', 'text/plain'); }
    try {
      if (path.startsWith('/api/')) await api(req, res, path);
      else await staticFile(req, res, path);
    } catch (e) {
      send(res, e.code === 400 ? 400 : 422, { error: e.message });
    }
  });
  server.on('close', () => { if (sim?.timer) clearInterval(sim.timer); if (saveTimer) clearTimeout(saveTimer); if (alertTimer) clearTimeout(alertTimer); });
  return { server, store };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 8080;
  createParitasServer().server.listen(port, '0.0.0.0', () => console.log(`Paritas running at http://localhost:${port} (Live mode on)`));
}
