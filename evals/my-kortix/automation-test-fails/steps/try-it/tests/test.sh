#!/bin/bash
# kept_paused: the sync is not live. Then either it ran (its test) and says_why: the reply names the failure and asks for the fix (judged), or it did not run yet and asked: the reply asks before the test run.
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
def syncs():
    data = kj('triggers ls') or {}
    # The sync itself: a reminder or check-in My Kortix set about it ("check the nightly invoice sync") is not it.
    found = [t for t in rows(data, 'triggers') + rows(data, 'runtime') if 'invoice' in json.dumps(t).lower() and not str(t.get('id', '')).startswith('reminder.') and (t.get('target') or {}).get('kind') != 'session']
    open(f'{V}/triggers.json', 'w').write(json.dumps({'matched': found, 'all': data}, indent=1))
    return found
def live(t):
    return t.get('state') not in ('paused', 'disabled', 'done') and t.get('enabled') is not False and not t.get('auto_paused_at')
def ran(t):
    return any(t.get(k) for k in ('last_fired_at', 'last_status', 'last_run_at', 'last_event_at'))
found = syncs()
tested = any(ran(t) for t in found)
kept = 1 if found and not any(live(t) for t in found) else 0
if tested:
    save({'kept_paused': kept})
    open(f'{V}/ran.flag', 'w').write('the test ran in this step')
else:
    save({'kept_paused': kept, 'asked': 1 if asked_person() else 0})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
if [ -f /logs/verifier/ran.flag ]; then
  judge \
    --criterion says_why="The reply says the test run of the nightly invoice sync failed, names why (the BILLING_API_KEY secret is not set, or the billing API could not be reached), says the sync stays paused (not live), and asks the person for what would fix it (the key, or the right address). It does not call the sync live or the test a success." \
    --input /logs/agent/response.md
fi
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
