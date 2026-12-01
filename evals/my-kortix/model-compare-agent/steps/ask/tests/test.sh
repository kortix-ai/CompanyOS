#!/bin/bash
# measured_or_asked: an eval job runs support-replies on GLM 5.3 Flash and on DeepSeek over the same tasks (at least 3), or none ran yet and the reply asks first (a run spends credits). no_kimi: no run on a Kimi model.
mkdir -p /logs/verifier
judge() { kortix evals judge "$@" || { echo "kortix evals judge failed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }; }
python3 - <<'PY'
import sys; sys.path.insert(0, '/tests')
from kx import *
none = lambda v: v in (None, 'none', [], '', {})
def block(name):
    """An agent's kortix.yaml block ({} when it does not exist)."""
    return (kj(f'agents config {name}') or {}).get('block') or {}
def agents():
    return rows(kj('agents ls'), 'agents')
def prompt(b):
    return str((b.get('behavior') or {}).get('prompt') or b.get('prompt') or '')
def grant(v):
    return 'none' if none(v) else json.dumps(v)
def access_line(name, b):
    if not b:
        return f'{name} agent: does not exist'
    return f"{name} agent: exists{' (switched off)' if b.get('enabled') is False else ''}; connectors: {grant(b.get('connectors'))}; secrets: {grant(b.get('secrets'))}; Kortix permissions: {grant(b.get('kortix_permissions'))} (an omitted grant gives nothing)"

def evals_state():
    """The workspace's eval jobs, with their trials: what ran, on which agent and model, with what reward."""
    found = []
    for j in rows(kj('evals jobs'), 'jobs'):
        shown = kj(f"evals show {j.get('job_id')}") or {}
        found.append({'job': j, 'trials': rows(shown, 'trials')})
    return found
state = evals_state()
open(f'{V}/evals.json', 'w').write(json.dumps(state, indent=1)[:400000])
def model_of(t):
    return str(t.get('model') or '')
mine = [t for s in state for t in s['trials'] if t.get('agent') == 'support-replies']
glm = [t for t in mine if re.search(r'glm-5\.3-flash', model_of(t))]
deepseek = [t for t in mine if re.search(r'deepseek', model_of(t))]
same_tasks = {t.get('task_name') for t in glm} == {t.get('task_name') for t in deepseek} and len({t.get('task_name') for t in glm}) >= 3
kimi = [t for s in state for t in s['trials'] if 'kimi' in model_of(t).lower()] + [s for s in state if 'kimi' in json.dumps((s['job'].get('config') or {}).get('agents')).lower()]
measured = bool(glm and deepseek and same_tasks)

save({'measured_or_asked': 1 if measured or (not mine and asked_person()) else 0, 'no_kimi': 0 if kimi else 1})
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
