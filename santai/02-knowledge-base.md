# Paritas Payment Leak Playbook

How to use: in Santai, click **Create**, choose **Knowledge Base**, name it **"Paritas Payment Leak Playbook"**, and paste everything below the line as its content (or upload this file).

---

# Paritas Payment Leak Playbook

This playbook explains how money silently goes wrong between a store's orders and its payment gateway: what each leak looks like, the bug that usually causes it, the evidence that proves it, and the fix. Paritas uses it to explain findings to engineers and support teams.

## Core idea
A payment has two records: the **order** in the store's own database and the **payment** at the gateway (Razorpay, Stripe, PayU, Cashfree and others). They should always agree. When they don't, customers lose money or the business does. These failures are silent: no server returns an error, so monitoring dashboards stay green.

Principles:
- Rules decide, AI explains. A finding comes from a fixed, repeatable check on the data, never from a guess.
- Confidence is given in words: High, Medium or Not sure. Never as a percentage.
- Every finding names its evidence: counts, times, amounts, the deploy involved.

---

## Leak 1: Charged, no order
**What it looks like:** the gateway shows a captured payment, but the order is missing, failed, pending or cancelled.
**Customer impact:** the customer paid and got nothing. This is the most common "money debited, order not placed" complaint.
**Usual causes:**
1. The payment webhook handler failed (crash, timeout, bad deploy), so the order was never marked paid. Evidence: many cases bunched in a short time window, often right after a deploy.
2. A late payment confirmation: the order was failed after a timeout, then the payment succeeded minutes later (very common with UPI). Evidence: the payment was captured more than 10 minutes after the order was created; the method is UPI.
3. The app crashed after the payment but before saving the order.
**Fix:**
- Save the order first, return 200 to the gateway last. Make the handler idempotent by the gateway's event ID.
- Never fail an order while its payment is still pending; accept late success events.
- Run a reconcile job every 5–10 minutes that asks the gateway for captured payments with no paid order and repairs them.
**Action for support:** create the order, or refund the customer in full.

## Leak 2: Charged twice
**What it looks like:** two or more captured payments for the same order, usually seconds apart.
**Usual cause:** the client or server retried a payment request after a timeout without an idempotency key, so the gateway treated the retry as a new payment. Also: a double-clicked "Pay" button, or two concurrent webhook deliveries both creating a payment.
**Evidence:** the duplicate payments are under 60 seconds apart and have the same amount.
**Fix:**
- Send one idempotency key per checkout attempt (for example `checkout_<order_id>`).
- Add a database UNIQUE constraint so an order can have only one captured payment.
- Disable the Pay button after the first click.
**Action for support:** refund the extra charge.

## Leak 3: Paid, but no money
**What it looks like:** the order is marked paid, but there is no captured payment at the gateway.
**Business impact:** the business may ship goods for free.
**Usual cause:** the order was marked paid from the browser's redirect or success page without verifying the payment on the server. A user can also tamper with the redirect.
**Fix:** mark an order paid only after a verified server-side webhook (signature checked) or a server-side payment fetch from the gateway.
**Action:** hold the shipment and verify the payment.

## Leak 4: Amount mismatch
**What it looks like:** the captured amount differs from the order amount.
**Usual causes:**
- Exactly 1 paise or cent off: money calculated or stored as a floating-point number, usually around percentage discounts or tax.
- Larger differences: discount or coupon applied on one side only, currency conversion, shipping added after payment.
**Fix:** store and calculate money as integers in paise or cents (or DECIMAL in the database). Round once, at the end, with a defined rule.
**Action:** collect or refund the difference.

## Leak 5: Stuck pending
**What it looks like:** a payment pending or authorized for more than 24 hours.
**Notes:** UPI payments stuck pending are usually auto-reversed by the bank after a few days. Card authorizations expire if not captured (often in about 7 days). Some gateways auto-refund late authorizations after a few days.
**Fix:** poll pending payments, capture or void authorizations on time, and handle late success webhooks.
**Action for support:** confirm with the gateway before replying; tell the customer whether the money will be reversed automatically and roughly when.

## Leak 6: Stuck refund
**What it looks like:**
- the order is marked refunded, but the gateway shows no completed refund after 5 days, or
- the gateway shows a refund, but the order is not marked refunded (the customer may also receive the goods).
**Usual cause:** the refund API call failed and was not retried, or the refund webhook was not processed.
**Fix:** a refund job with retries and alerting, plus refund webhook handling that updates the order.
**Action:** retry the refund, or fix the order status.

---

## Reading deploy evidence
- A problem window that starts 0–15 minutes after a deploy → that deploy is the likely cause (High confidence).
- 15–60 minutes after → possible cause (Medium).
- No deploy nearby → Not sure; check the gateway's status page for that time.
- A deploy with no change in the issue rate in the hour after it is ruled out. Say so explicitly; ruling things out builds trust.

## Webhook facts engineers forget
- Gateways deliver webhooks **at least once**: the same event can arrive two or more times. Handlers must be idempotent.
- Webhooks can arrive **out of order** (for example "refund" before "captured"). Order state should only move forward.
- After repeated failures, gateways stop retrying, and the event is lost. A reconcile job is the safety net.
- Always verify the webhook signature.

## Customer reply guidelines
- Start by saying sorry and confirming what we found ("We received your payment of ₹1,299 on 5 Dec").
- Say clearly what we are doing (order placed, or refund started) and when they will see it.
- Offer the other option (refund instead of order).
- Never blame the customer, the bank or the gateway when the cause is ours.
- Never ask for card numbers, OTPs, PINs or passwords.
