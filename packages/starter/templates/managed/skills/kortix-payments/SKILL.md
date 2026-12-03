---
name: kortix-payments
description: "Pay for things with the payment cards people gave you: Kortix Agentic Payments holds your cards (number, expiry, CVC, cardholder, billing address) with their limits per payment, per month and per site, and records every payment in your ledger. Load when a task needs you to buy, subscribe, top up credits, register a domain or pay any checkout, invoice or paywall with a card, or when you need to know which card you may use and how much is left."
metadata:
  kortix-feature-flag: agent_payments
---

<skill name="kortix-payments">

<overview>
**Kortix Agentic Payments** holds the payment cards a person gave you, each
with its limits: at most this much per payment, at most this much per
calendar month (UTC), only at these sites. You pay with `pay`: Kortix checks
the limits, records the payment in your ledger, and hands you the card for
that one checkout. Then you report what was charged with `report_payment`.

Your wallet is your own: no other agent sees your cards, and you never see
theirs. Only a person adds, changes, freezes or removes a card, so ask a
person when you have no card, the wrong one, or too little left.

It is work in progress. Every payment can need a person's approval: the
workspace's rules for this connector decide (Allow, Ask, Block). When `pay`
answers with an approval link, give the link to a person and stop; Kortix
resumes you after the decision.

The slug is `kortix-payments`; `kortix connectors ls` shows it. If it is
missing: `kortix connectors catalog install kortix:kortix_payments`.
</overview>

<pay>
1. Get to the checkout page and read the exact total (with tax and shipping).
2. Check you may: `list_cards` shows each card's limits and `left_this_month`.
3. Right before you enter the card:
   ```sh
   P=kortix-payments
   kortix connectors call $P pay '{"amount":"12.99","currency":"USD","merchant":"<checkout page URL>","description":"<what you buy and why>"}'
   ```
   Add `"card":"<id, label or last 4>"` when you have more than one card.
4. Type `caller_only.card_number`, `caller_only.expiry` (or `exp_month` and
   `exp_year`), `caller_only.cvc`, `caller_only.name` and, when the form asks,
   `caller_only.billing_address`, `email` and `phone` into the payment form.
   Submit it once.
5. Report how it ended, always:
   ```sh
   kortix connectors call $P report_payment '{"payment_id":"<id from pay>","status":"completed","reference":"<order number>"}'
   ```
   `status` is `completed` (charged; add `"amount":"13.49"` when the charge
   differs), `failed` (declined, or the checkout broke) or `cancelled` (you did
   not submit). A failed or cancelled payment no longer counts against the
   monthly limit.
</pay>

<refusals>
`pay` refuses, and says why, when the amount is over the per-payment limit,
the month's spending would pass the monthly limit, the site is not one the
card may pay at, the currency is not the card's, or the card is frozen or
expired. Do not split a payment to get under a limit, and do not try another
card to get around a refusal: tell a person what you need and why.
</refusals>

<rules>
- Pay only for what your task needs, at the site the task names. When the
  price is higher than the task expects, ask a person first.
- Never write a card number, expiry, CVC or billing address into a message,
  a file you keep, a commit, memory or a log. Type them only into the
  checkout form, then forget them.
- Give `pay` the true amount, site and description: a person reads them in
  the ledger and in approval requests.
- `pay` again with the same card, amount, site and description within 15
  minutes returns the same payment, not a second one: safe to repeat after an
  error. A new attempt with a changed total is a new payment: report the old
  one `cancelled`.
- Report every payment. An unreported payment keeps counting against the
  monthly limit.
- `list_payments` shows your ledger. `add_card`, `update_card` and
  `remove_card` are for people; they refuse you.
</rules>

</skill>
