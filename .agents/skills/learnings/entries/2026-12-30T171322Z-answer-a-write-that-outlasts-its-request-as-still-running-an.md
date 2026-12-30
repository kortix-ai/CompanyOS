---
recorded: 2026-12-30T17:13:22Z
incident_date: 2026-12-30
---
# Answer a write that outlasts its request as still running, and start a config walk's storage reads before it asks for them

**Rule:** A route that keeps writing after the request deadline claims its answer first
(`claimRequestAnswer`) and, when the deadline comes, answers the code of its own
in-progress state (`beforeRequestDeadline`), never the generic 503. The record says
`merging` while the write runs, so a client reads until it ends instead of guessing. A
walk over files of a config version starts the reads it will ask for (`readAhead`);
bounds and refusals stay in the walk's order.

**Trigger surface:** Writing a route whose storage or provider call can outlive 25 s, or a
check that opens config files one after another (`nestedContentDeclarations`).

**Incident:** 2026-12-30: the merge of a held config change outlasted the request deadline.
The caller got a 503 for a write that landed later, and a second merge could only be
refused. Before the save, most of the time went to storage reads made one at a time; the
rest was the save itself.

**Enforcement:** `apps/api/src/__tests__/integration-held-merge-deadline-http.test.ts`
(a merge held past the deadline; the reads that overlap) and
`apps/api/src/projects/config-source/nested-references.test.ts` ("the walk with its reads
started ahead").
