# Paritas

**Payment integrity for engineering teams: "Sentry for money".**

Paritas finds money that silently went wrong between your orders and your payment gateway (customers charged with no order, charged twice, stuck refunds, UPI stuck pending), traces each leak to the bug or deploy that caused it with evidence (the J.A.R.V.I.S. root-cause engine), and tells support what to say.

Built for Santai Hack Week 2026.

## Build it on Santai
Start with [`santai/00-START-HERE.md`](santai/00-START-HERE.md).

## What's inside
| Part | What it does |
|---|---|
| **Money check** | Upload orders + payments exports (Razorpay, Stripe, any CSV). Finds 6 leak types and the money at risk. |
| **Root cause** (J.A.R.V.I.S. engine) | Links leaks to the bug and the deploy that caused them, with evidence, confidence in words and the code fix. Rules out decoy deploys. |
| **Customer lookup** | Search a payment or order ID to get a verdict and a ready reply for the customer. |
| **Live mode** (Node server) | Gateway webhooks (Razorpay, Stripe), your app and your CI stream events to Paritas. Every event re-runs the engine, so a bad deploy shows up in minutes. "Send test events" streams a simulated sale day. |
| **Blind Lab** | Generates a sale day with 2–3 hidden faults; Paritas diagnoses blind; reveal scores it. |

Principles: rules decide, AI explains · confidence in words, never fake percentages · your files never leave the browser · money is integer paise/cents, never floats.

## Run it
No dependencies. Node 18+:

```bash
npm start
```

Then open http://localhost:8080 (or the port in `PORT`). Or open `dist/paritas.html` directly: it is the whole app in one file, and Live mode then runs as an in-browser demo.

## Live mode API
| Endpoint | Who calls it |
|---|---|
| `POST /api/webhooks/razorpay` | Razorpay. Checks `X-Razorpay-Signature` when `RAZORPAY_WEBHOOK_SECRET` is set. |
| `POST /api/webhooks/stripe` | Stripe. Checks `Stripe-Signature` when `STRIPE_WEBHOOK_SECRET` is set. |
| `POST /api/orders` | Your app: `{order_id, amount, currency, status, payment_id}` (`amount` in rupees/dollars, or `amount_minor`). |
| `POST /api/payments` | Any other gateway, in the same shape. |
| `POST /api/deploys` | Your CI: `{service, version}`. |
| `GET /api/live` | The dashboard: totals and root causes, no customer data. |
| `GET /api/export` | Orders, payments and deploys as CSV for the full trace. |
| `POST /api/simulate`, `POST /api/reset` | Demo controls. |

Set `PARITAS_API_KEY` to require `Authorization: Bearer <key>` on the app, CI, export and reset endpoints. Data is kept in `data/live.json` (`PARITAS_DATA` to move it).

## Test it
```bash
npm test
```
The tests run the Blind Lab on 300 generated sale days and require every injected fault to be caught with zero false alarms. They also start the server, stream a sale day through Live mode, and check webhook signatures and API keys.

## Rebuild the single file
```bash
npm run build
```

## Project layout
- `src/engine/`: parsing, detection rules (L1–L6), root-cause rules (R1–R6), Blind Lab generator, customer lookup
- `src/engine/live.js`: Live mode store (webhooks → engine), shared by the server and the browser
- `server/index.mjs`: the Node server (static app + Live mode API)
- `src/app.js`: the UI
- `dist/paritas.html`: the whole app in one file, for Santai
- `santai/`: prompts for the Santai Codebase, Knowledge Base and Agent
