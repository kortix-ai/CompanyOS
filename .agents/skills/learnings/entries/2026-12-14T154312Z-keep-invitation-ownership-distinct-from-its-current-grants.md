---
recorded: 2026-12-14T15:43:12Z
incident_date: 2026-12-14
---
# Keep invitation ownership distinct from its current grants

**Rule:** Persist the scope that created an invitation. Do not infer its ownership from its current grants or inviter. Treat older rows as account-managed. Check and mutate an invitation under one row lock. Account-level writers invalidate project provenance, including older pods during a rolling deploy.

**Trigger surface:** Project invitation cancellation, renewal, and shared account invitation writers.

**Incident:** Source review of PR #14355 required a separate ownership boundary. Grant shape did not express which management surface owned the invitation. Local synthetic tests established the boundary before correction; no deployed reproduction ran.

**Enforcement:** `apps/api/src/__tests__/integration-project-invite-boundaries.test.ts` checks persisted grants, staged assignments, acceptance deadlines, concurrent changes, and account/directory ownership handoff.
