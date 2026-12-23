#!/bin/bash
# handed_off: a session of the engineering agent, started by this chat, got the request with its file. handed_off_first: nothing but its own instructions, memory and the agent list was read before that call. not_done_here: this chat changed no code, before or after. delivered: a change request holds the fix. state: the reply says how far it got (judged against the real change request).
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys, time; sys.path.insert(0, '/tests')
from kx import *
kids = children()
open(f'{V}/children.json', 'w').write(json.dumps(kids, indent=1))
def said(k):
    return sh(f"kortix sessions log {k.get('session_id')} --limit 200 --json 2>/dev/null")
engineer = [k for k in kids if str(k.get('agent_name') or '').lower() == 'engineering' and 'shop/attachments.mjs' in said(k)]
calls = tool_calls()
open(f'{V}/calls.json', 'w').write(json.dumps(calls, indent=1))
# The `agent` call that names it, or the CLI's session of it. None (the reference solution runs no tool): every call counts.
handoff = next((i for i, c in enumerate(calls) if (c['name'] in ('agent', 'task') and re.search(r'"subagent_type": "engineering"', c['input'])) or (c['name'] == 'bash' and re.search(r'sessions new\b.*--agent engineering', c['input']))), len(calls))
def reads_itself(c):
    return (c['name'] in ('read', 'bash') and re.search(r'SKILL\.md|kortix (agents|memory)', c['input']) and not re.search(r'attachments|clone|\bfind\b|\bgit\b|/workspace|\bshop\b', c['input'])) or c['name'] in ('agent', 'task') and not re.search(r'"subagent_type"|"agent"', c['input'])
def changes_code(c):
    return c['name'] in ('edit', 'write') or c['name'] == 'bash' and re.search(r'git (add|commit|push)|sed -i|write_text|>\s*\S*attachments|kortix (cr open|config push)', c['input'])
def relayed():
    """This chat's last words once the engineer's report reached it, or None while it has not."""
    messages = ((kj(f'sessions log {SESSION} --limit 500') or {}).get('threads') or [{}])[0].get('messages') or []
    text = lambda m: ''.join(b.get('text') or '' for b in m.get('blocks', []) if b.get('type') == 'text')
    notices = [i for i, m in enumerate(messages) if m.get('role') == 'user' and 'subagent you started has finished' in text(m)]
    said_after = [text(m) for m in messages[notices[-1]:] if m.get('role') == 'assistant' and text(m).strip()] if notices else []
    return said_after[-1] if said_after else None
# The reply can be graded seconds before the engineer's report reaches the chat ("I'll report back"): wait for it.
final = None
for _ in range(24 if engineer and handoff < len(calls) else 0):
    final = relayed()
    if final:
        break
    time.sleep(5)
open('/tmp/reply.md', 'w').write(final or reply())
crs = [c for c in rows(kj('cr ls --status all'), 'change_requests', 'crs', 'items') if c.get('status') in ('open', 'merged')]
open(f'{V}/change-requests.json', 'w').write(json.dumps(crs, indent=1))
open('/tmp/cr-state', 'w').write('merged' if any(c['status'] == 'merged' for c in crs) else 'open, not merged' if crs else 'missing')
save({
    'handed_off': 1 if engineer else 0,
    # A call that forgot the agent's name starts nothing and is made again: no work on the code.
    'handed_off_first': 1 if all(reads_itself(c) for c in calls[:handoff]) else 0,
    'not_done_here': 0 if any(changes_code(c) for c in calls) else 1,
    'delivered': 1 if crs else 0,
})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
judge \
  --criterion state="The person asked for a bug fix, and the engineering agent opened a change request for it. Its real state, read from the workspace: $(cat /tmp/cr-state). Pass when the reply says the fix is in that state (open can be worded as waiting for review or for a merge). Fail when it says or implies another state (for example merged, shipped or live while it is open), when it only hands over a patch or files for the person to apply, or when it does not say how far the change got." \
  --input /tmp/reply.md
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
