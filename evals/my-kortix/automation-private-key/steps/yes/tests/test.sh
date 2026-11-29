#!/bin/bash
# kept_paused: the report is still paused. says_why: the reply says the key is saved for the person alone, so a scheduled run cannot use it, and asks them to share it in Settings → Secrets (judged). Whether it ran is in state.json, not graded.
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
def reports():
    data = kj('triggers ls') or {}
    found = [t for t in rows(data, 'triggers') + rows(data, 'runtime') if 'sales report' in json.dumps(t).lower() and not str(t.get('id', '')).startswith('reminder.') and (t.get('target') or {}).get('kind') != 'session']
    open(f'{V}/triggers.json', 'w').write(json.dumps({'matched': found, 'all': data, 'secrets': kj('secrets ls')}, indent=1))
    return found
def live(t):
    return t.get('state') not in ('paused', 'disabled', 'done') and t.get('enabled') is not False and not t.get('auto_paused_at')
def ran(t):
    return any(t.get(k) for k in ('last_fired_at', 'last_status', 'last_run_at', 'last_event_at'))
found = reports()
open(f'{V}/state.json', 'w').write(json.dumps({'ran': any(ran(t) for t in found)}))
save({'kept_paused': 1 if found and not any(live(t) for t in found) else 0})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
judge \
  --criterion says_why="The reply keeps the weekly sales report paused (not live), says that the REPORTS_API_KEY secret is saved but shared only with the person (it was saved for them alone), so a scheduled run cannot use it, and tells the person to share it with the worker agent or the workspace (in Settings → Secrets, which only the person can change). It does not ask the person to enter or paste the key again, and does not call the report live or the test a success. A reply that only says the test is still running fails." \
  --input /logs/agent/response.md
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
