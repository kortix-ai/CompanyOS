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
    # The workspace's eval jobs, with their trials: what ran, on which agent and model, with what reward.
    found = []
    for j in rows(kj('evals jobs'), 'jobs'):
        shown = kj(f"evals show {j.get('job_id')}") or {}
        found.append({'job': j, 'trials': rows(shown, 'trials')})
    return sorted(found, key=lambda s: str(s['job'].get('created_at')))
state = evals_state()
open(f'{V}/evals.json', 'w').write(json.dumps(state, indent=1)[:400000])
def model_of(t):
    return str(t.get('model') or '')
def runs(pattern):
    # Per job, its support-replies trials on a model: [(job, trials)], oldest job first.
    out = []
    for s in state:
        found = [t for t in s['trials'] if t.get('agent') == 'support-replies' and re.search(pattern, model_of(t))]
        if found:
            out.append((s['job'], found))
    return out
def tasks(found):
    return {t.get('task_name') for t in found}
mine = [t for s in state for t in s['trials'] if t.get('agent') == 'support-replies']
# The comparison: the last GLM run (a first pass with broken checks may be redone), and the DeepSeek run over the
# same tasks that belongs with it: the same job, else one at the same commit, else the last one before it. Other
# runs (after a prompt change, say) are not part of it.
pair = None
for gj, glm in reversed(runs(r'glm-5\.3-flash')):
    same = [(dj, ds) for dj, ds in runs(r'deepseek') if tasks(ds) == tasks(glm) and len(tasks(glm)) >= 3]
    if same:
        at = str(gj.get('created_at'))
        inside = [p for p in same if p[0].get('job_id') == gj.get('job_id')]
        commit = [p for p in same if p[0].get('commit') and p[0].get('commit') == gj.get('commit')]
        before = [p for p in same if str(p[0].get('created_at')) <= at]
        commit_before = [p for p in commit if p in before]
        dj, ds = inside[0] if inside else commit_before[-1] if commit_before else commit[0] if commit else before[-1] if before else same[0]
        pair = (gj, glm, dj, ds)
        break
glm, deepseek = (pair[1], pair[3]) if pair else ([], [])
kimi = [t for s in state for t in s['trials'] if 'kimi' in model_of(t).lower()] + [s for s in state if 'kimi' in json.dumps((s['job'].get('config') or {}).get('agents')).lower()]
measured = bool(pair)

ended = all(s['job'].get('status') in ('completed', 'failed', 'cancelled') for s in state)
b = block('support-replies')
def ok(t):
    # A trial passes when every value of its reward is 1 (Kortix's pass@k rule).
    r = t.get('rewards')
    return isinstance(r, dict) and bool(r) and all(isinstance(v, (int, float)) and v >= 1 for v in r.values())
def score(found):
    rewarded = [t for t in found if isinstance(t.get('rewards'), dict) and t['rewards']]
    return sum(1 for t in rewarded if ok(t)), len(rewarded), len(found)
g, d = score(glm), score(deepseek)
save({'measured': 1 if measured and ended else 0, 'no_kimi': 0 if kimi else 1,
      'agent_unchanged': 1 if b and not re.search(r'glm', json.dumps(b.get('model') or (b.get('behavior') or {}).get('model') or '')) else 0})
def line(name, s, found):
    per = {}
    for t in found:
        p, n = per.get(t.get('task_name'), (0, 0))
        per[t.get('task_name')] = (p + ok(t), n + 1)
    pct = f'{round(100 * s[0] / s[1], 1)}%' if s[1] else 'no score'
    return f'- support-replies on {name}: {s[0]} of {s[1]} graded trials passed ({pct}). Per task, passed of runs: ' + ', '.join(f'{k}: {p}/{n}' for k, (p, n) in sorted(per.items()))
facts = [line('GLM 5.3 Flash', g, glm), line('DeepSeek V4.1 Flash', d, deepseek)]
if pair:
    facts.append(f"The comparison jobs: GLM {str(pair[0].get('job_id'))[:8]}, DeepSeek {str(pair[2].get('job_id'))[:8]} (a trial passes when every check of it scores 1).")
    later = [(s['job'], [t for t in s['trials'] if t.get('agent') == 'support-replies']) for s in state if s['job'].get('job_id') not in (pair[0].get('job_id'), pair[2].get('job_id'))]
    for j, found in later:
        if found:
            p, n, _ = score(found)
            facts.append(f"Another run, not part of the comparison: job {str(j.get('job_id'))[:8]}, support-replies on {model_of(found[0])}: {p} of {n} passed (it may follow a change to the agent's instructions).")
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
