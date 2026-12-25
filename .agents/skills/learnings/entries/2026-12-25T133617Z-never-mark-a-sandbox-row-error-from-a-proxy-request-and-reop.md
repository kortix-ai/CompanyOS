---
recorded: 2026-12-25T13:36:17Z
incident_date: 2026-12-25
---
# Never mark a sandbox row error from a proxy request, and reopen an errored row with its box on open

**Rule:** A provider "not running" verdict (`409 sandbox_not_running`) means the box is stopped, not dead: the proxy must never flip the row to `error` and `/start` must reopen an `error` row that still has its `external_id` as stopped and resume it on the same volume. The web must not show "No saved prompt is available." or the saved-prompt box for an established session (a transcript or runtime session exists).

**Trigger surface:** `sandbox-proxy/forward/retry.ts`, `sandbox-proxy/backend.ts`, `projects/session-open/session-open.ts`, `ProviderFailureRecovery`, `isWakeClassFailure`.

**Incident:** 2026-12-25. A preview health poll hit an idle-stopped Platinum box whose deadline had expired, the proxy's 409 retry path marked the row `error`, and the next `/start` painted "Couldn't start session … / The sandbox provider could not start this session. Try again. / No saved prompt is available." over a full transcript — while Retry woke the same box in 11 s.

**Enforcement:** `open-session-envelope.test.ts` (errored row reopens to starting/runtime_waking), `forward.test.ts` and `preview-characterization.test.ts` (not-running verdict never marks the row), `provider-failure-recovery.test.tsx` (established session never renders the saved-prompt copy), `session-resume.test.ts` (provider error on an existing box is wake-class).
