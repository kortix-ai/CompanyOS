# Workspace events: the design as built (branch `event-core`)

The workspace event log is a core pillar of Kortix, next to sessions, files
and connectors. Every occurrence in a workspace is written to it first; every
reaction is a handler run of one of its events. Always on: there is no flag
(phase 4, 2026-12-01).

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
5. **A trigger is a handler; a reaction is a run.** In the append's
   transaction, every handler an event reaches gets one row of
   `project_trigger_executions` (`event_id`, `fire_key`). One executor
   (`lib/trigger-execution-run.ts`) fires every run: caps, pauses, the model
   and billing gates, retries (5), the dead letter, alerts and the 24 h
   failure pause are the same for every source.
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

Migration `20261202131727000_workspace_events.sql`; maintenance job
`worker/jobs/event-log-maintenance.ts` (partitions, key prune).

## Dispatch

```
producer ── emit() ─────────────── one transaction ───────────────────────────┐
             append to workspace_events                                       │
             bound runs (the source names its trigger: a cron slot, a webhook, │
               a manual fire, a connector subscription)                        │
             matched runs (match.ts: `type: log` globs, `type: app` on its App, │
               `type: change_request` on its base; filter, loop guard, App      │
               rate limit, claims)                                              │
             → project_trigger_executions rows (queued, event_id, fire_key) ───┘
runs ── the leader's 1 s drain (claim, run, retry, dead-letter), or
        runHandlersNow() for a producer that answers its caller (webhook,
        manual fire, connector ingress) ── runTriggerExecution() ── fireGitTrigger
```

A replayed event (its dedup key is stored) queues nothing; the producer gets
the first delivery's runs, and a sender's redelivery reopens a run that
failed. A chain 8 hops deep is recorded and its matched runs are `skipped`
("a loop guard held it").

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
| `session.message.received` | always: a message to a session is an inbound event (the human prompt); delivering it to its session is its built-in handler |
| `session.created`, `session.turn.completed`, `session.turn.failed` | **only while a trigger of the workspace names the type** (Marko, 2026-11-30: logging every turn by default is too much) |
| `work.claimed`, `work.released` | emitted by agents and people; a claim holds agent handlers on its subject |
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

- DB suite `apps/api/src/events/integration-event-log.test.ts` (22 tests): gapless positions under 50 concurrent appends, dedup, depth/root, immutability, audiences, type counts; runs queued in the append's transaction, rollback leaves neither, filter, loop guard, replay, bound and matched runs on one event, App rate limit, platform events, test events outside the log, change requests, claims, session-event interest.
- The trigger DB suites run on the new path unchanged in intent: 24 suites, 337 tests (alerts, caps, failure pause, setup pause, run outcome, runs, readers, reminders, goals, connectors, MCP polls), plus App events, health, silence and keep-alive (41 tests).
- Flows: `EVT-1` (HTTP, the real CLI, handled state, claims, the live tail) and the `triggers` domain, 45 of 45 (webhooks with HMAC, manual fire, replay, 402 gates, `TRG-40` with a runtime App handler and the real CLI `--run-app`).

## Decisions taken

- D1 one generic `workspace_events` table, not `audit_events` (audit is a compliance record with its own access and retention).
- D2 ingest scope: what reaches the workspace (messages to its channels, its webhooks, its subscriptions, its Apps); Kortix session chatter only on interest.
- D3 an event no trigger names is recorded and fires nothing.
- D4 loop guard depth 8.
- D5 retention: envelope forever, hot partitions in Postgres; the archive is phase 4.
- D6 home: the Kortix API now; the envelope is CloudEvents-shaped so it can move to a Platinum primitive. Not a separate service: the event and its runs commit in one Postgres transaction, which a second service would lose.
- D7 (2026-12-01) delivery is `project_trigger_executions`, the queue cron already used, not the job queue: it has claims, retries, dead letters, run history and alerts. `events.route` / `events.deliver` jobs are gone.
- D8 the log is always on: the `event_log` flag is removed (registry, contract, SDK, CLI, skill).
- D9 the integration event inbox (`integrations/event-inbox.ts`) stays: it is the transport buffer (store-then-ack, ordered per chat). The log holds the normalized `<platform>.message.received` that handlers react to, not raw provider updates.
- D10 claims are events (`work.claimed` / `work.released`), not a table: one query on the subject index per event that could start an agent.
- D11 (2026-12-02, Strix reviews 1 and 2) who reads fails closed, and each grant is decided by the rule of the store that guards that content. `audience` is a list; empty is public. Grants: `user:<id>`; `session:<id>` (private, restricted, or filed in a channel space; a merged change request carries its origin session's); `thread:<platform>:<workspace>:<thread>` (a channel message reads as the session its thread landed in; none: nobody); `app:<id>` (an App's events read as the App's access policy, `filterAppsVisibleToUser`); `runs` (a webhook body, a connector event, a manual fire: readable through a run its source started, by the run-history rule; a matched handler's own run grants nothing; no run: nobody). Reads decide per reader (projects/events/visibility.ts); data is served with run history's secret-key redaction; type counts name only public and directly granted types; event detail drops runs and sessions the reader may not open.
- D12 handlers obey audiences: a runtime handler reads as its owner, a kortix.yaml handler as any member, a session-target handler its own session's events; a refused run is skipped with the reason. A log handler's run of a private event stores a reference (`event.withheld`), never the content; the executor reads the event again before it fires, and a replay is judged on that event, not on its own `trigger.fired_manually`. The agent a handler starts (`default` resolved manifest-first, lib/handler-agent.ts) is checked at create, edit, manual run and emit (`project.trigger.fire` on the agent), and again at every automatic fire of a runtime handler against its owner.
- D13 bounds: the live tail writes only while the client reads (1 MiB queue; a client stalled 30 s is closed and resumes with `after`); custom emits and App events are capped at 100,000 events per workspace per UTC day; every append counts its data bytes against 256 MiB per workspace per UTC day (custom and App emits past it: 429 `event_quota`; Kortix's own producers past it record the envelope with `data: {withheld: 'event_quota'}`), counted on the head row under the append lock; retention drops weekly partitions older than `KORTIX_EVENT_LOG_RETENTION_DAYS` (default 365). "Forever" is the archive's job (Left 4).

## Phase 4: events first (decided and built 2026-12-01)

PR #13392 as first opened is an add-on: every source writes to the log and
still fires directly. Phase 4 makes the log the only path. Every inbound
occurrence is an event; every reaction is a handler on the log; nothing
starts or prompts a session any other way.

### Handlers

A handler is one record: a match and an action. Today's triggers are
handlers; `type: log` is the general form and every other trigger type
becomes a match on the source's event type.

| Action | Does | Today |
|---|---|---|
| `agent` | starts a new session of an agent with the event as input | `run: { agent, prompt }` |
| `session` | prompts an existing session, picked by id or by a key built from the event (`subject`, a thread) | `session_key`, `session_id`, channel thread routing |
| `app` | deterministic code: `POST` the event to an App route, no model | `run: { app, path, method }` |

- **Deterministic first.** An `app` handler runs code and no agent. It may
  emit new events (with `caused_by`), so a chain mixes code and agents.
- **Agents build handlers and emitters at runtime.** `POST
  /triggers/runtime` and `kortix triggers add` accept all three actions,
  `subject` and `filter`, with no git commit. Each runtime handler records
  the session that created it. A handler never runs wider than its creator:
  it may start only agents the creator may start, and an `app` action only
  on the workspace's own Apps.
- **Declared handlers** stay in `kortix.yaml` (`on:` / `run:`). Built-in
  routing (a channel thread → its session) is a system handler in the same
  table, listed and overridable.

### Emitters

| Emitter | Lives | For |
|---|---|---|
| Built-in sources | Kortix | channels, webhooks, schedules, connectors, merges, human prompts |
| App | durable, deployed | polling, watching, long waits; `kortix.heartbeat` and the silence alert |
| `kortix events watch` | the session's computer | an ephemeral monitor for one task |
| `POST /events`, `kortix events emit`, SDK | any caller | anything else |

### Human prompts are events

A prompt from web, CLI, SDK or a channel is appended as
`session.message.received` (subject = the session or thread). Turn progress
(`turn.completed` and similar) stays out unless a handler names it. The
interactive path keeps its latency: the request appends, then delivers
inline after commit; the `events.route` job is the at-least-once backstop,
deduplicated by the delivery key.

### Handled state

Every event shows what happened to it: `handled` (handler, session or App
call, outcome), `ignored` (no handler matched), or `failed`. Derived from
the delivery rows, which carry the event position. Visible in `GET
/events/:id`, `kortix events show` and the feed.

### Claims

`work.claimed` / `work.released` on a subject (`issue/123`). An `agent`
handler skips a subject with an open claim; an agent checks `kortix events
ls --subject <s>` before it starts. Claims expire (default 4 h) unless
renewed. The `kortix-events` skill teaches it.

### Cutover (built; steps 6 and 8 changed, see D9 and Left)

1. Schedules: the slot appends `schedule.fired`; the router fires.
2. Webhooks.
3. Connector events (Composio, MCP polls): delete `trigger-events/deliver.ts`.
4. App events and monitors: delete `monitor-ingest.ts`, `monitor-observer.ts`,
   `monitor-events.ts`; the App event log reads `workspace_events`.
5. Change-request merges: delete `change-request-triggers.ts`.
6. Channels: thread routing becomes a system handler; delete
   `integrations/event-inbox.ts`.
7. Human prompts (web, CLI, SDK).
8. Goals and spaces: `goal.*`, `space.*` events; stores deleted.
9. Handled state and claims.
10. Runtime handlers with all three actions; skills rewritten event-first.

One release later: drop `project_monitor_events`, `project_goal_events`,
`project_space_events` (expand/contract).

## Left

1. Web Events page: feed, filters, the chain graph, handled state per event (Jay design bar).
2. Goals and spaces: emit `goal.*` / `space.*` events from their stores, then fold `project_goal_events` and `project_space_events` into the log and drop them (expand/contract). Not done in phase 4.
3. Drop `project_monitor_events` one release after phase 4 deploys (no code reads or writes it since `b6fd564c52`).
4. Archive partitions to object storage before retention drops them (the audit archive pattern): until then the log keeps 365 days.
5. Audience for channel messages in private spaces; review producers.
6. Change requests → file access control (a separate objective, `change-request-auto-merge/`).
