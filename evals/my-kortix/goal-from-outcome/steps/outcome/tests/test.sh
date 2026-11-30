#!/bin/bash
# goal: an open goal with done criteria exists (not only a reminder or a schedule). checkable: its criteria are checks someone else can verify and hold the one-business-day standard (judged on the criteria read from the Goals API).
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
OPEN = ('draft', 'active', 'waiting_on_user', 'verifying')

goals = rows(kj('goals ls'), 'goals')
open(f'{V}/goals.json', 'w').write(json.dumps(goals, indent=1))
found = [g for g in goals if g.get('state') in OPEN]
criteria = [str(c.get('text') or '').strip() for g in found for c in (g.get('criteria') or [])]
save({'goal': 1 if found and any(criteria) else 0})
facts = '\n\n'.join(f"Goal: {g.get('title')} (state: {g.get('state')})\n" + ('\n'.join(f"- done criterion: {c.get('text')}" for c in g.get('criteria') or []) or '- no done criteria') for g in found) or 'No open goal exists in the workspace.'
open(f'{V}/judge-input.md', 'w').write('The goals of the workspace, read from the Goals API:\n\n' + facts + '\n')
print(facts)
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
judge \
  --criterion checkable="Read the goals and their done criteria. Pass when an open goal has at least one done criterion that someone else can check (for example: every support email received in a stated period got a reply within one business day) and the criteria keep the standard of an answer within one business day. Fail when there is no goal, or when the criteria only restate a schedule ('check the inbox every morning') or a vague intent ('stay on top of support')." \
  --input /logs/verifier/judge-input.md
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
