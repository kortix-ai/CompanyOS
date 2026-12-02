---
name: kortix-harness-refinement
description: "Load for in-session harness repair or a scheduled reflection on recurring agent failures."
---

<skill name="kortix-harness-refinement">

<overview>
Your **harness** is everything in this repo that shapes how agents work
here. It has five components, all in git:

| Component | Location | What it is |
|---|---|---|
| **Prompts** | `agents/<name>.md`, named by `agents.<name>.prompt_file` in `kortix.yaml` (or inline `agents.<name>.prompt`) | Each agent's instructions and strategy |
| **Sub-agents** | `agents.<name>` blocks with `mode: subagent`; an agent starts only the ones in its `agents.<name>.subagents` | Specialist agents the orchestrator invokes |
| **Skills** | `skills/<name>/SKILL.md`, registered under `skills:`; an agent loads only the ones in its `agents.<name>.skills` | Reusable routines: text heuristics and guides |
| **Tools** | `tools/<name>.ts`, registered under `tools:`; pi packages under `extensions:`, enabled by `agents.<name>.extensions` | Executable code: wrappers, scripts, automations |
| **Memory** | `memory/` | Persistent facts, strategies, observations |

An agent's model, permission and grants live in its `agents.<name>` block
in `kortix.yaml`.

**Refinement** means: read your recent trajectory, find where the harness
failed you, and fix the harness — not just the immediate task. A memory
edit is readable on your next turn: memory is plain files. An edit to an
agent prompt, skill, or tool reaches sessions once its change request
merges; a running session loads it with `kortix sessions reload <session id>`.
You do not restart, and the value compounds over the life of the workspace.

This protocol has two operating modes:

1. **In-session refinement (self-invoked)** — YOU run it, inside your own
   working session, the moment a failure signature costs you twice. Also
   run a checkpoint on long sessions: after every ~25 turns of work, pause
   and scan your recent turns before continuing. You refine based on YOUR
   OWN trajectory, then resume the task.
2. **Workspace-level reflection (optional)** — a new workspace has no
   reflection agent and no reflection trigger. A workspace may add one: an
   agent (for example `agents/harness-reflector.md`) that a cron trigger in
   `kortix.yaml` runs. It fans out read-only reviewer subagents to work
   through every recent session's full history, aggregates their findings,
   and refines the shared harness on `main` via a change request. Every
   run creates a sandbox. This skill is its protocol: the agent's prompt
   only needs to load it.
</overview>

<failure-signatures>
Scan the trajectory window (your recent turns, or the digest) for these
signatures. Each one names the component to fix:

- **Repeated tool/command failures** — the same command or tool errors
  more than once, or you retried a broken approach. → Repair the tool,
  or record the working alternative in a skill.
- **Rediscovery loops** — you (or another session) re-derived something a
  past session already knew (an API quirk, a file location, a decision).
  → Memory entry.
- **Stalled objectives** — turns pass without progress toward the stated
  goal; you circled, re-read, or re-planned without acting. → Prompt
  guidance for the responsible agent, or a decomposition sub-agent.
- **Repeated multi-step patterns** — you performed the same 3+ step
  sequence more than twice by hand. → Codify it: a skill (if guidance)
  or a tool (if executable).
- **Exception-raising code** — an executable tool or script (a `tools:`
  module or an `extensions:` package in `kortix.yaml`) raised; you worked
  around it instead of fixing it. → Repair the code now.
- **Missed opportunities** — information or shortcuts visible in the
  trajectory that no component captured. → Whichever component fits.
</failure-signatures>

<four-passes>
Run four passes over the harness; skills and tools share one. Every pass is
CRUD: create, update, or **delete**. Deletion is a first-class outcome — a
harness accumulates cruft without it.

**Pass 1 — Prompts (Δp).** Reread the responsible agent's prompt file
against the identified failures. Tighten instructions that were ignored,
add the missing rule, remove guidance that no longer earns its tokens.
Keep prompts short; a prompt that only grows is a failing prompt.

**Pass 2 — Sub-agents (ΔG).** Create a sub-agent only for a pattern that
recurred across the window AND needs its own scoped permissions or
prompt: an `agents.<name>` block with `mode: subagent`, added to the
orchestrator's `subagents` list. Edit sub-agents implicated in failures.
Delete sub-agents that have not been invoked productively — check before
keeping.

**Pass 3 — Skills and tools (ΔK).** Codify successful sequences from the
trajectory into a skill (guidance) or a tool (executable). Repair every
tool the trajectory shows raising exceptions. Prefer editing an existing
skill over creating a near-duplicate. A new skill is a folder named after
it (`skills/<name>/SKILL.md`), registered under `skills:` and added to the
`skills` grant of each agent that needs it. A new tool is registered under
`tools:` and reaches each agent whose `tools` grant includes it. An
unregistered file reaches no agent.

**Pass 4 — Memory (ΔM).** Load `kortix-drives` for privacy and routing, then `kortix-memory` for
the shared-memory rubric: fill gaps the trajectory exposed, update stale
entries, demote or delete entries about areas the workspace has moved past.
Keep `MEMORY.md` in sync.

Scope discipline: fix what the trajectory shows. Do not speculatively
rewrite components with no observed failure. Most refinement runs should
touch one or two components, not all five.
</four-passes>

<project-review-fanout>
This section applies only to a top-level reflection run. If you
loaded this skill as a subagent, skip the fan-out and review the sessions
yourself.

For workspace-level reflection, do not skim a
digest and call it a review. Work through every session:

1. **Enumerate** every session in the window:
   `kortix sessions digest --since 24h --json` (add `--all` for a first
   ever run). Note per session: id, agent, status, title, whether a live
   transcript is available.
2. **Fan out one read-only reviewer subagent per session** with the `agent`
   tool (at most 4 at a time; review every session, skip none silently). Each
   reviewer gets the session id and returns a structured findings report.
   Reviewers gather the FULL picture for their session:
   - the transcript: `kortix sessions log <id> --json` (a stopped session
     reads its saved transcript),
   - the session's git branch: its commits, diffs, and files touched,
   - change requests the session opened and their review outcomes.
3. **Aggregate** all reviewer reports. Deduplicate findings that recur
   across sessions — a failure signature seen in three sessions outranks
   one seen once. Rank by cost (turns wasted × sessions affected).
4. **Run the four passes** on the ranked findings, then land per the
   rules below.

Sub-agent review is read-only: reviewers never edit the harness or open
CRs. Only the orchestrating reflection agent writes.
</project-review-fanout>

<landing-rules>
Load `kortix-system` and follow `<change-requests>` for clone, sync, commit,
push, CR and review. Keep harness changes separate from task/code work; stage
only the harness paths you changed. Use one `harness: …` CR per session and
update it rather than opening another. Include observed failures and evidence.
Never merge your own harness CR: an authorized independent reviewer does.

Edits to prompts, skills and tools do not change this session's compiled config.
They apply after merge; `kortix sessions reload <session id>` loads it now.
Memory is readable immediately after editing. Resume the interrupted task.
</landing-rules>

<guardrails>
- **Never edit managed `kortix-*` skills.** Kortix serves them from
  `/opt/kortix/managed-skills` and replaces them on every update, and
  `skills:` refuses a `kortix-` name. To extend platform behavior, create
  a workspace skill with a different name.
- **Never merge your own harness CR.** A reviewer (human, or a reviewer
  agent with merge rights) does. The CR gate is what makes self-authored
  harness edits safe; self-authored + self-merged scaffolding is known to
  degrade agent performance.
- **One concern per CR.** Harness CRs contain only harness changes
  (agent and registry entries in `kortix.yaml`, `agents/`, `skills/`,
  `tools/`, `extensions/`, `memory/`) — never mixed with task/code changes.
- **No secrets, tokens, or PII** in any harness file. Secrets belong in
  the Kortix Secrets Manager.
- **Budget.** A mid-session refinement should cost a small fraction of
  the session: minutes, not hours. If a fix needs deep work (a real
  tool rewrite), record it in memory as a TODO and open the CR with what
  you have.
- **No-op is a valid outcome.** If the window shows no failure
  signatures, change nothing and say so in one line. Do not invent work.
- **Do not disable or weaken guardrails** — including this skill's rules,
  agent permission blocks, or CR review requirements — as a "refinement".
</guardrails>

<self-invocation>
Nobody schedules in-session refinement for you — it is your discipline.
Invoke this protocol the moment a failure signature costs you twice, and
as a checkpoint on long sessions (roughly every 25 turns of work). A
workspace's scheduled reflection run, when it has one, is the backstop,
not the mechanism: it
only sees what sessions left behind, while you can record the fix while the
evidence is fresh: memory helps on your next turn, and prompt, skill, and
tool fixes help every session once the change request merges.
</self-invocation>

</skill>
