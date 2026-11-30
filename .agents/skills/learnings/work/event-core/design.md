# Workspace events: the design as built (branch `event-core`)

The workspace event log is a core pillar of Kortix, next to sessions, files
and connectors. Every occurrence in a workspace is written to it first; every
reaction reads it. Flag `event_log` (beta, off by default).

## Laws

1. **Write first, react second.** A producer appends the event before it acts
   on the occurrence. The router reacts only to committed rows.
2. **One log per workspace, one order.** `position` is gapless and rises in
   commit order: the append holds the workspace's `workspace_event_heads` row
   lock until commit. A reader resumes at `position > n` and misses nothing.
3. **Immutable.** A trigger refuses `UPDATE`. `DELETE` stays possible for the
   workspace cascade, account erasure and the archive.
4. **Infinite.** Weekly `RANGE` partitions on `recorded_at` with a DEFAULT
   partition, 8 weeks ahead (the `audit_events` pattern, which hit 210 GB
   unpartitioned). The archive to object storage is phase 4.
5. **A trigger is a handler.** `on: { event: <glob> }` (flat `type: log`).
   Delivery is `fireGitTrigger`, so caps, pauses, the model gate, run history
   and alerts apply unchanged.
6. **Causality is data.** `caused_by`, `root_id`, `depth` on every event;
   `caused_by_event_id` on every session a fire or a channel message starts.
7. **Generic.** No product column. The Humanoid, channels, goals and Apps are
   producers and consumers.
8. **The server names the source.** A client never sets `source`. Reserved
   domains are emitted only by Kortix.

## Storage

| Table | Holds |
|---|---|
| `kortix.workspace_events` | The log. PK `(project_id, position, recorded_at)`. Indexes: type (`text_pattern_ops`, for glob prefixes), subject, session, event id, caused_by, root. Data at most 256 KiB, larger stored as `{_truncated, _bytes, _preview}`. |
| `kortix.workspace_event_heads` | The last position per workspace; the append's lock. |
| `kortix.workspace_event_keys` | A source's own id → its event, 30 days. A replay inside the window returns the stored event. |

Migration `20261130223909895_workspace_events.sql`; maintenance job
`worker/jobs/event-log-maintenance.ts` (partitions, key prune).

## Dispatch

```
producer ──append (one tx)──► workspace_events + events.route job
events.route ──match type/source/subject globs of `type: log` triggers──► events.deliver job per match
events.deliver ──fireGitTrigger(source 'log', key trigger:log:<p>:<slug>:<event>, causedByEventId)──► session / App / program agent
```

Events of one subject route in log order (`job_queue` order key). A chain 8
hops deep is recorded and reaches no trigger; each skipped trigger gets one
run row ("a loop guard held it").

## Producers

| Type | Recorded |
|---|---|
| `<slack|teams|telegram|discord|email>.message.received` | always; before routing; subject = the conversation |
| `webhook.received` | always; before the pause and filter checks |
| `schedule.fired` | always for a trigger's slot; a loop's slot only when a trigger names the type |
| `connector.<app>.<event>` | always; once per provider event id |
| `app.<app>.<event>`, `app.<app>.crashed|silent|recovered` | always (test events excepted) |
| `change_request.merged` | always |
| `trigger.fired_manually` | always |
| `session.created`, `session.message.sent`, `session.turn.completed`, `session.turn.failed` | **only while a trigger of the workspace names the type** (Marko, 2026-11-30: logging every turn by default is too much) |
| custom (`POST /events`, `kortix events emit`, SDK, Apps) | always |

## Surfaces

| Surface | Contract |
|---|---|
| API | `GET/POST /v1/workspaces/:id/events`, `GET …/events/:eventId` (causes, effects, sessions), `GET …/events/types`, `GET …/events/stream` (SSE tail, NOTIFY `kortix_workspace_event` + 5 s poll). Read = `project.trigger.read`; emit = `project.trigger.fire`. |
| Runtime triggers | `POST /triggers/runtime {source:{type:"log", event, source?, subject?}}`: an agent wires its own handler, or waits in its session for an event |
| CLI | `kortix events ls|show|emit|tail|types|watch`; `kortix triggers add … --on log --event <glob>` |
| SDK | `kortix.project(id).events.list|get|emit|types|tail` |
| Skill | managed `kortix-events` (flag-gated); `kortix-apps` and `kortix-system` point at it |
| Monitors | `kortix events watch` (lives with the session's computer) and watcher Apps (durable) |

## Proof on the branch

- DB suite `apps/api/src/events/integration-event-log.test.ts`: 18 tests (gapless positions under 50 concurrent appends, dedup, depth/root, immutability, audiences, type counts, routing, delivery with cause, loop guard, emit rules, App and merge producers, session-event gating).
- Flow `EVT-1` (`tests/src/flows/events.flow.ts`): HTTP, the real CLI process, the live tail.

## Decisions taken (2026-11-30)

- D1 one generic `workspace_events` table, not `audit_events` (audit is a compliance record with its own access and retention).
- D2 ingest scope: what reaches the workspace (messages to its channels, its webhooks, its subscriptions, its Apps); Kortix session chatter only on interest.
- D3 an event no trigger names is recorded and fires nothing.
- D4 loop guard depth 8.
- D5 retention: envelope forever, hot partitions in Postgres; the archive is phase 4.
- D6 home: the Kortix API now; the envelope is CloudEvents-shaped so it can move to a Platinum primitive.

## Left (phase 4 and after)

1. Web Events page: feed, filters, the chain graph (Jay design bar).
2. Route schedule, webhook, connector, App and change-request fires through the router too, then retire `project_monitor_events` as a store and the goal and space event tables.
3. Archive old partitions to object storage (the audit archive pattern).
4. Audience for channel messages in private spaces; goal and review producers.
5. Change requests → file access control (a separate objective, `change-request-auto-merge/`).
