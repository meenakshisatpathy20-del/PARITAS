# Paritas

**Payment integrity for engineering teams: "Sentry for money".**

Paritas finds money that silently went wrong between your orders and your payment gateway (customers charged with no order, charged twice, stuck refunds, UPI stuck pending), traces each leak to the bug or deploy that caused it with evidence (the J.A.R.V.I.S. root-cause engine), and tells support what to say.

Built for Santai Hack Week 2026.

| | |
|---|---|
| 🎥 **Demo video (3 min)** | https://youtu.be/IxYuKnz4cB4 |
| 🌐 **Live app** | https://margin-employer-herald-proven.artifacts.sant.ai |
| 🧩 **Santai codebase** | https://hub.sant.ai/base/1101 |
| 📚 **Knowledge Base** | [Paritas Payment Leak Playbook](https://hub.sant.ai/base/1104) (attached to the codebase and the agent) |
| 🤖 **Agent** | Paritas Assistant (on Santai, answers from the playbook) |
| 🎯 **Try it in 30 s** | [Beat the engine: on-call drill](https://margin-employer-herald-proven.artifacts.sant.ai/#lab/1004) |

## Build it on Santai
Start with [`santai/00-START-HERE.md`](santai/00-START-HERE.md).

## What's inside
| Part | What it does |
|---|---|
| **Money check** | Upload orders + payments exports (Razorpay, Stripe, any CSV). Finds 6 leak types and the money at risk. |
| **Root cause** (J.A.R.V.I.S. engine) | Links leaks to the bug and the deploy that caused them. Every suspect deploy gets an evidence score (`3·A + 2·O + 2·L − 3·X`), shown in a table. Severity (SEV1–3) from fixed thresholds, incident timeline, payment flow map (root cause vs symptoms), confidence in words, code fix, decoy deploys ruled out with the reason. |
| **Verified recovery** | Preview the affected payments → a named person approves → Paritas exports the file for your gateway's bulk tool and logs it → on the next upload or live data it verifies the issues are gone (Recovered) or still open (Escalate). Undo. Paritas never moves money itself. |
| **Incident report** | One click: a postmortem in Markdown with severity, timeline, score table, evidence, fixes and recovery. No customer IDs. |
| **Customer lookup** | Search a payment or order ID to get a verdict and a ready reply for the customer. |
| **Live mode** (Node server) | Gateway webhooks (Razorpay, Stripe), your app and your CI stream events to Paritas. Every event re-runs the engine, so a bad deploy shows up in minutes. "Send test events" streams a simulated sale day. |
| **On-call drill** | You vs the J.A.R.V.I.S. engine: an incident with the spike and the deploy log. Make your call, then the engine's signed answer and the hidden truth are revealed. Share a challenge link (same incident for anyone), post to X or LinkedIn with a preview card. |
| **Blind Lab** | Generates a sale day with 2–3 hidden faults and decoy deploys (on hard days an unrelated service ships right before the spike). Paritas diagnoses blind and **signs** its diagnosis (SHA-256) before the reveal. Built-in benchmark against simple rules. |

## Proof
On 300 blind sale days (`npm run benchmark`, full table in [docs/BENCHMARK.md](docs/BENCHMARK.md)):

| Which deploy broke checkout? | All outage days | Hard days |
|---|---|---|
| **Paritas (J.A.R.V.I.S. evidence score)** | **132/132** | **68/68** |
| Blame the latest deploy before the spike | 64/132 | 0/68 |
| Blame the last deploy of the day | 9/132 | 0/68 |
| Random deploy (expected) | 33.5/132 | 15.3/68 |

All 749 hidden faults caught, 0 false alarms. Synthetic data; weights fixed before testing.

## From J.A.R.V.I.S. to Paritas
| J.A.R.V.I.S. (incidents) | Paritas (money) |
|---|---|
| Evidence score with fixed weights, LLM only explains | Same score shape for suspect deploys; rules decide |
| Blind lab with signed diagnosis | Blind Lab with SHA-256 signed diagnosis, verified at reveal |
| Benchmark vs baselines (15/15) | Benchmark vs "latest deploy", "last deploy", random |
| Topology: root cause ringed, symptoms marked | Payment flow map |
| Confidence in words, severity from fixed thresholds | Same |
| Verified fix: preview → approve → act → recovery check → Escalate | Verified recovery with approval, audit log and undo |
| PII scrub before storage | Emails/phones in webhooks pseudonymised |
| Live ingest + upload + webhook routes | Gateway webhooks + CSV upload + CI deploy API, Slack alerts |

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
