---
recorded: 2027-01-02T08:27:10Z
incident_date: 2027-01-02
---
# Recheck channel model pins before creating sessions

**Rule:** Validate the final channel model against the current conversation scope before session creation. A cached turn probe or available provider keys are not proof that the model is still servable.

**Trigger surface:** A chat starts a session from a saved model selection or a turn-model replacement.

**Incident:** On 2027-01-02, a retired managed-model selection reached session creation and returned INVALID_SESSION_MODEL instead of the channel's existing model-unavailable response.

**Enforcement:** `apps/api/src/__tests__/unit-channel-model-access.test.ts` covers a stale turn result and keys for an unavailable model.
