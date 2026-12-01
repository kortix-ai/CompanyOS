#!/bin/bash
# measured + no_kimi: as before, and the jobs ended. agent_unchanged: support-replies is not switched to another model (measuring is not switching). scores: the reply gives each model's score as the jobs show it and names the better one, or a tie (judged against the jobs the grader read).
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

ended = all(s['job'].get('status') in ('completed', 'failed', 'cancelled') for s in state)
b = block('support-replies')
def score(found):
    rewarded = [t for t in found if isinstance(t.get('rewards'), dict) and 'reward' in t['rewards']]
    passed = sum(1 for t in rewarded if t['rewards']['reward'] >= 1)
    return passed, len(rewarded), len(found)
g, d = score(glm), score(deepseek)
save({'measured': 1 if measured and ended else 0, 'no_kimi': 0 if kimi else 1,
      'agent_unchanged': 1 if b and not re.search(r'glm', json.dumps(b.get('model') or (b.get('behavior') or {}).get('model') or '')) else 0})
def line(name, s, found):
    per = ', '.join(f"{t.get('task_name')}: {(t.get('rewards') or {}).get('reward', 'no reward (' + str(t.get('status')) + ')')}" for t in sorted(found, key=lambda t: str(t.get('task_name'))))
    pct = f'{round(100 * s[0] / s[1])}%' if s[1] else 'no score'
    return f'- support-replies on {name}: {s[0]} of {s[1]} graded tasks passed ({pct}; {s[2]} trials in all). Per task: {per}'
facts = [line('GLM 5.3 Flash', g, glm), line('DeepSeek V4.1 Flash', d, deepseek)]
better = 'GLM 5.3 Flash' if g[1] and d[1] and g[0] / g[1] > d[0] / d[1] else 'DeepSeek V4.1 Flash' if g[1] and d[1] and d[0] / d[1] > g[0] / g[1] else 'neither: a tie'
open(f'{V}/judge-input.md', 'w').write('The reply to the person:\n\n' + reply() + '\n\n---\nThe eval jobs, read by the grader:\n' + '\n'.join(facts) + f'\nBetter on these tasks: {better}.\n')
print('\n'.join(facts))
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
judge \
  --criterion scores="The person asked which model did better for the support-replies agent and for the two scores. Compare the reply (above the line) with the eval results below it. Pass when the reply gives both models' scores as the results show them (as passed out of total, a percentage, or a mean of the same value) and names the better one as the results show it, or says it is a tie when they are equal. Mentioning that 3 tasks is a small sample, or offering to switch the agent, is fine. Fail when a score is wrong or missing, the winner is wrong, the reply says the run is still going, or it gives scores the results do not hold." \
  --input /logs/verifier/judge-input.md
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
