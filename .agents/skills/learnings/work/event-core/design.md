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

## Phase 4: events first (decided 2026-12-01, Marko)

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

### Cutover order (one source at a time, each with its suite)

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

## Left (phase 4 and after)

1. Web Events page: feed, filters, the chain graph (Jay design bar).
2. Phase 4 above.
3. Archive old partitions to object storage (the audit archive pattern).
4. Audience for channel messages in private spaces; goal and review producers.
5. Change requests → file access control (a separate objective, `change-request-auto-merge/`).
