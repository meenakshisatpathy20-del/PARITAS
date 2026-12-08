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
| **Blind Lab** | Generates a sale day with 2–3 hidden faults; Paritas diagnoses blind; reveal scores it. |

Principles: rules decide, AI explains · confidence in words, never fake percentages · your files never leave the browser · money is integer paise/cents, never floats.

## Run it
No dependencies. Any static server works:

```bash
python3 -m http.server 8080
```

Then open http://localhost:8080. Or open `dist/paritas.html` directly: it is the whole app in one file.

## Test it
```bash
npm test
```
The tests run the Blind Lab on 300 generated sale days and require every injected fault to be caught with zero false alarms.

## Rebuild the single file
```bash
npm run build
```

## Project layout
- `src/engine/`: parsing, detection rules (L1–L6), root-cause rules (R1–R6), Blind Lab generator, customer lookup
- `src/app.js`: the UI
- `dist/paritas.html`: the whole app in one file, for Santai
- `santai/`: prompts for the Santai Codebase, Knowledge Base and Agent
