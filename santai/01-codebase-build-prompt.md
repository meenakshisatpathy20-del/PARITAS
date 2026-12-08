# Paritas: Santai build prompt (Step 1: Money Check + Blind Lab)

How to use: in Santai, click **Create**, choose **Codebase**, and paste everything below the line.
If Santai asks follow-up questions, answer from this document.

---

Build a web app called **Paritas**.
Tagline: "Payment integrity for engineering teams." Subtitle in the header: "PAYMENT INTEGRITY · ROOT CAUSE BY J.A.R.V.I.S. ENGINE".

## What it does (one sentence)
Paritas compares a store's order records with its payment-gateway records, finds money that silently went wrong (customers charged with no order, double charges, orders marked paid with no money received, stuck refunds), shows how much money is at risk, explains the most likely bug in the code that caused it with evidence, and suggests the fix.

## Hard rules
1. Everything runs in the browser. Uploaded files are never sent to any server. Show this line near the upload box: "Your files never leave your browser."
2. Detection and root-cause decisions come from the fixed rules below, never from AI guesses. The same files must always give the same report.
3. Confidence is always shown in words ("High", "Medium" or "Not sure"), never as a percentage.
4. Never crash. Every error shows a friendly message that says what went wrong and what to do.
5. Design (follow exactly):
   - Colours: header background dark navy #0a1430; page background #f4f7fd; cards white with a 1px #dbe3f4 border and 16–18px rounded corners; primary blue #1652f0 for buttons and links; red #c81e3a ONLY for money at risk and high-risk badges; amber #8a4b00 on #fff3d6 for medium; green #046c4e on #e7f7ef for "MATCH" and confirmations; body text #0f172a, secondary text #475569.
   - Fonts: Inter for everything; JetBrains Mono for IDs, file names, deploy versions and code.
   - Logo: a blue (#1652f0) rounded square with an equals sign made of two short white bars (Paritas = parity: orders equal payments), followed by the word "Paritas" in bold white.
   - Header (dark navy): logo + subtitle on the left; in the middle a pill-shaped tab bar with 5 tabs: Home, Money check, Root cause, Customer lookup, Blind Lab (active tab = white pill with navy text); on the right a blue "Try the Blind Lab" button.
   - Under the header, on Money check / Root cause / Customer lookup only: a light blue strip of small pill chips: "● Files never leave your browser" (green), file names with row counts, "Checked in X s".
   - Content width max 1280px, centred. Every button at least 44px tall. Works on a phone: tabs wrap, cards stack, wide tables scroll sideways.
   - No emoji, no gradients.

## Screens (tabs)
The app has 5 tabs: Home, Money check, Root cause, Customer lookup, Blind Lab. Root cause shows the Root cause panel described below as its own page, with the heading "Why did this happen?" and a dark pill badge "J.A.R.V.I.S. engine · rules decide, AI explains". Customer lookup shows the Customer lookup section as its own page: search box on the left, verdict card and the customer reply card on the right.

## Home screen
- Small blue label "SENTRY FOR MONEY", then a big headline: "Find the money your checkout lost silently, and the bug that lost it." and one paragraph: "Dashboards only show errors. A dropped webhook or a retried charge throws no error, so customers get charged with no order, or charged twice. Paritas finds every one, traces it to the deploy or bug that caused it, and tells support what to say."
- On the right side, a white card "Check your data" with the upload boxes and a dark "Run check" button.
- Two big buttons:
  1. **"Try the Blind Lab (no data needed)"**, which opens the Blind Lab
  2. **"Check my data"**, which opens Money Check
- Below them, three small cards: "1 · DETECT: Every leak, in ₹ or $", "2 · TRACE: The bug behind it", "3 · RESOLVE: What to tell the customer".

## Money Check

### Inputs
- Upload box 1: **Orders file (CSV)**, exported from the store's own database
- Upload box 2: **Payments file (CSV)**, exported from Razorpay, Stripe or any gateway
- Optional box 3: **Deploys (CSV or paste)** with columns `deployed_at, service, version`. Explain the reason under it: "Add your deploy times and Paritas can tell which deploy caused a problem."
- A link "Download sample files" that downloads one generated Blind Lab dataset (orders.csv, payments.csv, deploys.csv), so users can see the format.

### Expected columns (auto-detect, case-insensitive)
Orders file:
- `order_id`
- `created_at`
- `customer_id`
- `amount`
- `currency`
- `status`: paid, pending, failed, cancelled or refunded
- `payment_id`: may be empty

Payments file:
- `payment_id`, which also accepts `id`
- `order_id`, which also accepts `receipt` or `metadata.order_id`
- `created_at`
- `amount`
- `currency`
- `status`: captured, succeeded, authorized, pending, failed or refunded
- `method`: upi, card, netbanking or wallet
- `refund_amount`
- `refund_status`

Treat `succeeded` as `captured`.

Amounts: if the header or a toggle says "minor units" (paise or cents, as in Razorpay and Stripe exports), divide by 100. Show the toggle "Amounts are in paise/cents" and auto-switch it on when every amount is a whole number and the median is above 10,000.

If a required column is missing, do not crash. Show: "We couldn't find a column for **amount** in your Payments file. We found: [list of headers]." Add a dropdown for each missing column so the user can map it by hand.

### Matching
Match each payment to an order by `order_id`. If there's no `order_id`, fall back to `payment_id`.

### Leak rules (deterministic)
"Latest time" means the latest timestamp found in either file.
- **L1 Charged, no order:** the payment is captured, but no matching order exists, or the order status is failed, pending or cancelled. **Action:** "Fulfil the order or refund the customer."
- **L2 Double charge:** two or more captured payments for the same `order_id`. If there's no `order_id`, use the same `customer_id`, the same amount and less than 10 minutes apart. **Action:** "Refund the extra charge(s)."
- **L3 Paid, but no money:** the order status is paid, but no captured payment matches it. **Action:** "Hold the shipment and verify the payment."
- **L4 Amount mismatch:** the captured amount differs from the order amount. If the difference is exactly 1 paise or cent, label it "rounding drift". **Action:** "Collect or refund the difference."
- **L5 Stuck pending:** the payment status is pending or authorized and it's more than 24 hours older than the latest time. For UPI, add: "UPI payments stuck pending are usually auto-reversed by the bank; confirm with the gateway before telling the customer."
- **L6 Stuck refund:**
  - the order status is refunded, but the payment has no refund, or its `refund_status` isn't processed, and it's more than 5 days older than the latest time
  - **or** the payment is refunded, but the order is not marked refunded

  **Action:** "Retry the refund or fix the order status."

### Report
- A "Issues through the day" bar chart: 30-minute bars, bars red when they are a spike, a blue ▼ marker with the version above each bar that contains a deploy, and under the chart a red note naming the spike window and the deploy before it, with a "See the trace →" link.
- Top banner: **"[Currency][Total] at risk across [N] issues · checked [X] orders and [Y] payments in [T] seconds"**
- One card per leak type, sorted by money at risk. Each card shows:
  - a red, amber or green badge
  - the count
  - the money at risk
  - one plain sentence of meaning
  - an expandable table of the affected rows (order_id, payment_id, amount, time, suggested action)
- A **"Copy safe summary"** button. It copies a short summary with totals, leak types and root causes, but no IDs or customer data, so it's safe to share. It ends with "Checked with Paritas".
- A **"Download issues CSV"** button.

### Root cause panel ("Why did this happen?")
Run these rules and show each hit as a card with these parts:
- the **likely cause**
- the **confidence** in words
- the **evidence** as 2–4 bullet points with real numbers from the data
- the **suggested fix**, with a short, generic code snippet

Rules:
- **R1 Order-creation or webhook failure window:** three or more L1 issues within any 30-minute window, and that window's L1 rate is at least 3 times the day's average.
  - Cause: "Your order-creation / payment webhook handler was failing between [start] and [end]."
  - Confidence:
    - **High** if a deploy happened 0–15 minutes before the window starts. Name the deploy (service and version).
    - **Medium** if the deploy happened 15–60 minutes before.
    - **Not sure** if there was no deploy.
  - Fix: return 200 only after the order is safely saved, make the handler idempotent, and add a reconcile job that asks the gateway for captured payments with no order.
- **R2 Missing idempotency:** L2 double charges where the duplicate payments are less than 60 seconds apart.
  - Cause: "Payment retries are creating new charges (no idempotency key / no unique constraint)."
  - Confidence: **High** if every pair is under 60 seconds, otherwise **Medium**.
  - Fix: send an idempotency key per checkout attempt, and add a UNIQUE constraint on (order_id) for captured payments.
- **R3 Float money:** every L4 difference is exactly 1 minor unit.
  - Cause: "Money is stored or calculated as floating point."
  - Confidence: **High**.
  - Fix: store amounts as integer paise or cents, or as DECIMAL.
- **R4 Trusting the redirect:** L3 issues exist.
  - Cause: "Orders are marked paid from the browser redirect without verifying the payment on the server."
  - Confidence: **Medium**.
  - Fix: mark an order paid only after a verified server-side webhook or a payment fetch.
- **R5 Late UPI success not handled:** L5 issues are mostly UPI, or L1 issues are UPI payments captured more than 10 minutes after the order failed.
  - Cause: "Late payment confirmations are not handled; orders are failed too early."
  - Confidence: **Medium**.
  - Fix: keep orders pending, accept late success webhooks, and poll pending payments.
- **R6 Refund not completed:** L6 issues exist.
  - Cause: "Refund calls are not retried, or refund webhooks are not processed."
  - Confidence: **Medium**.
  - Fix: use a refund job with retries plus refund webhook handling.
- **Decoys:** deploys that do NOT line up with any problem window are listed as "Ruled out", with the reason, for example: "Deploy checkout v2.3 at 11:02: no change in issue rate after it."

If no rule fires, say: "No clear root cause: issues look random. Check gateway status pages for that time."

### Customer lookup (support mode)
A search box: "Customer says they were charged? Search a payment ID, order ID or amount."
Show a verdict that's either "Charged, no order", "Charged twice", "Order exists and is paid", "Payment still pending" or "Not found in these files". Show the suggested action and a ready-to-copy, polite reply to the customer for that verdict. Add a "Copy reply" button.

## Blind Lab (the demo, so it must always work)
Purpose: prove that Paritas finds hidden faults without knowing the answer.

1. A button **"Simulate a sale day"**. It generates, in the browser, 400 orders across one day (10:00–22:00) with realistic amounts (₹199–₹4,999), a mix of methods (60% UPI, 30% card, 10% netbanking), and the matching payments. It also generates 3–4 deploys across the day.
2. It secretly picks **2 to 3 faults** at random from this list and injects them:
   - **webhook outage:** a 20-minute window right after one of the deploys, where captured payments get no order or a failed order
   - **missing idempotency:** 3–6 orders charged twice, 5–40 seconds apart
   - **float bug:** 4–8 payments 1 paise off
   - **trusting redirect:** 2–5 orders marked paid with no payment
   - **late UPI:** 3–6 UPI payments captured 12–40 minutes after the order failed
   - **stuck refunds:** 2–4 orders refunded with no gateway refund, more than 5 days old (use earlier timestamps)
   
   At least one deploy must be a decoy with no fault after it. Keep the injected list hidden.
3. Paritas then runs the normal Money Check and Root cause panel on this data and shows the report. A note says: "Paritas does not know which faults were injected."
4. A big button **"Lock in & reveal"** shows a table: each injected fault, what Paritas said, and ✓ MATCH or ✗ MISS. It also shows any false alarms.
5. Keep a session scoreboard, for example "Caught 7/7 faults in 3 runs". A "Run again" button reruns the lab.
6. A **"Download this data"** button exports orders.csv, payments.csv and deploys.csv for this run.

Make sure the generated data and the rules agree, so the lab catches every injected fault. Test it many times.

## Footer
"Limitations: works on exported files (no live gateway connection yet); root causes are evidence-based hints, not proof; supports CSV exports from Razorpay, Stripe and similar gateways." · "Built on Santai · Hack Week 2026"
