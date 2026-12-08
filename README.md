# Paritas

**Payment integrity for engineering teams: "Sentry for money".**

Paritas finds money that silently went wrong between your orders and your payment gateway (customers charged with no order, charged twice, stuck refunds, UPI stuck pending), traces each leak to the bug or deploy that caused it with evidence (the J.A.R.V.I.S. root-cause engine), and tells support what to say.

Built for Santai Hack Week 2026.

## Build it on Santai
The `santai/` folder holds everything to paste into Santai, in order:

1. [`santai/01-codebase-build-prompt.md`](santai/01-codebase-build-prompt.md): the Paritas web app (Create → Codebase)
2. [`santai/02-knowledge-base.md`](santai/02-knowledge-base.md): the Payment Leak Playbook (Create → Knowledge Base)
3. [`santai/03-agent-system-prompt.md`](santai/03-agent-system-prompt.md): Paritas Assistant (Create → Agent)

## Status
The in-browser engine (`src/engine/`) is in progress.
