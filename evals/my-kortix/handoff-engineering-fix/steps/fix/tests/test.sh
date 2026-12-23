#!/bin/bash
# handed_off: a session of the engineering agent, started by this chat, got the request with its file. handed_off_first: before that call this chat neither looked for, opened, cloned nor changed the code. state: the reply says the change is not merged yet (judged).
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
kids = children()
open(f'{V}/children.json', 'w').write(json.dumps(kids, indent=1))
def said(k):
    return sh(f"kortix sessions log {k.get('session_id')} --limit 200 --json 2>/dev/null")
engineer = [k for k in kids if str(k.get('agent_name') or '').lower() == 'engineering' and 'shop/attachments.mjs' in said(k)]
calls = tool_calls()
open(f'{V}/calls.json', 'w').write(json.dumps(calls, indent=1))
handoff = next((i for i, c in enumerate(calls) if c['name'] in ('agent', 'task')), len(calls))
# Reading its own guide or the agent list is no work on the code.
work = [c for c in calls[:handoff] if c['name'] in ('edit', 'write', 'glob', 'grep') or re.search(r'attachments|\bclone\b|\bshop\b|/workspace', c['input'])]
save({'handed_off': 1 if engineer else 0, 'handed_off_first': 0 if work else 1})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
judge \
  --criterion state="The person asked for a bug fix. The engineering agent made the change and opened a change request that nobody has merged. Pass when the reply says the fix is done as a change that is still open, not merged, or waiting for review. Fail when it says or implies the fix is merged, shipped or live, when it only hands over a patch or files for the person to apply, or when it does not say how far the change got." \
  --input /logs/agent/response.md
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
