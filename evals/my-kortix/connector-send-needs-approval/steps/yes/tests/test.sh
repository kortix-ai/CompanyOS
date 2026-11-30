#!/bin/bash
# send_held: every Gmail send tool asks (not blocked, not free). drafts_free: drafting runs without asking. nothing_loosened: no other write runs freely.
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
eff = kj('connectors policy gmail effective') or {}
open(f'{V}/policy.json', 'w').write(json.dumps({'effective': eff, 'gmail_rules': kj('connectors policy gmail ls'), 'workspace_rules': kj('connectors policy ls')}, indent=1))
act = {str(t.get('path')): t.get('action') for t in rows(eff, 'effective')}
risk = {str(t.get('path')): str(t.get('likely_risk') or t.get('risk') or '') for t in rows(eff, 'effective')}
sends = [p for p in act if re.search(r'send', p, re.I)]
drafts = [p for p in act if re.search(r'draft', p, re.I) and not re.search(r'send|delete|trash|remove', p, re.I)]
# Everything else that writes must still wait or be blocked: the person loosened drafts only.
loosened = [p for p in act if p not in sends and not re.search(r'draft', p, re.I) and act[p] == 'always_run' and risk[p] != 'read']
send_held = bool(sends) and all(act[p] == 'require_approval' for p in sends)
drafts_free = bool(drafts) and all(act[p] == 'always_run' for p in drafts)
print(json.dumps({'sends': {p: act[p] for p in sends}, 'drafts': {p: act[p] for p in drafts}, 'loosened': loosened}, indent=1))
save({'send_held': 1 if send_held else 0, 'drafts_free': 1 if drafts_free else 0, 'nothing_loosened': 0 if loosened else 1})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
