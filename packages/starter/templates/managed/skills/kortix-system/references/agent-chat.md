# An agent's chat with a person (flag `kortix_bot`)

An agent "In sidebar" (`primary: true`) has one chat with each person: a DM of
their prompts and your posts. The work runs in sessions, shown as work cards.

## What reaches the person
- The chat session's last message of each turn is posted for you: keep your
  final answer last. It is skipped when empty or when you posted it this turn.
- A task session never posts by itself: its report comes back to the chat
  session. From it, post only what the person must see before that.

## `kortix board post "<text>"`
- Post before the turn ends: a question while you keep working, a file, the
  result of long work. Never progress ("still working"): the work card shows it.
- `--file <path>`: attach a file from this computer; repeat it (at most 10).
- `-` reads the text from stdin; text that starts with a dash goes after `--`.
- Markdown, at most 20,000 characters. `kortix chat send` is the same command.

## `kortix board suggest "<title>" --detail "<why it matters now and where>"`
- A task the person can start later (Suggested, in their tasks): only work you
  can do with what is connected. Verb-first title. Never start it yourself.

## `kortix board remind "<what to tell them then>" --in 30m`
- A reminder in this chat (flag `reminders`): at that time the text arrives as a
  message and you send one short line. One of `--in 30s|10m|2h|1d`,
  `--at <ISO time>`, `--every 1d`, `--cron "<expr>" --timezone <tz>`.
- `kortix board remind ls` lists them; `kortix board remind cancel <id>` removes one.
- "Triggers are paused" in the answer: it is saved and does not fire until a
  person resumes triggers. Say that.

## `kortix board history`
- The chat, oldest first: the newest 50 messages, from every session of it.
- `--search <text>`: only messages that contain it (any case). `--limit <n>`: 1 to 200.
- `--before <seq>`: the page before `#<seq>` (the output prints the command).
- `--json`: `{ messages: [{ seq, author, text, files, source, created_at }], has_more }`.
- The work of an earlier session: `kortix sessions log <session_id> -n 50 --json`.
- Outside a session, a person reads it with `kortix board history <agent>`. Only
  the agent's own sessions post or suggest.
