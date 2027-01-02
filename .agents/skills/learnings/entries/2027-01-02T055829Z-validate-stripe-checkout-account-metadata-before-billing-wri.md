---
recorded: 2027-01-02T05:58:29Z
incident_date: 2027-01-02
---
# Validate Stripe checkout account metadata before billing writes

**Rule:** Check checkout `metadata.account_id` with the shared UUID validator before retrieving a subscription, locking an account, or writing to the wallet.

**Trigger surface:** Stripe checkout completion and asynchronous payment success handlers.

**Incident:** A signed development checkout carrying the synthetic `repro-account-id` reached a UUID database column and returned HTTP 500 twice instead of being ignored like missing metadata.

**Enforcement:** `apps/api/src/billing/services/stripe-checkout-account-id.test.ts` exercises both payment event types, malformed subscription metadata, and a valid paid purchase.
