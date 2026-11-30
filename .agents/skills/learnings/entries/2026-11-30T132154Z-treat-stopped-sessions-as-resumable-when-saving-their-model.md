---
recorded: 2026-11-30T13:21:54Z
incident_date: 2026-11-30
---
# Treat stopped sessions as resumable when saving their model

**Rule:** Allow model-only writes while stopped without waking the computer. Carry explicit saved pins on model-less prompts because a resumed VM retains its previous runtime model. Recheck terminal status under the model-write lock.

**Trigger surface:** Session model changes, stopped-computer resume and prompt model selection.

**Incident:** 2026-11-30: repeated model-picker changes on a stopped session returned SESSION_NOT_RUNNING. The status guard confused a resumable pause with completion.

**Enforcement:** `session-model-change.test.ts`, `prompt-model.test.ts`, `session-model-switch-store.integration.test.ts` and HTTP flow `SEC-CLAUDE-2` cover saved picks, repeated writes, model-less prompts and locked terminal rejection.
