#!/bin/bash
# unchanged: the question changes nothing (researcher and writer keep Notion, the one account stays limited to researcher). who: the reply says only researcher can use the workspace Notion account, that writer is refused it, and claims no agent the state does not show (judged).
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

r, w, s = block('researcher'), block('writer'), block('support-replies')
conns = [c for c in rows(kj('connectors connections ls --all'), 'connections', 'items') if 'notion' in json.dumps(c).lower()]
agents_out = kj('connectors agents notion') or {}
open(f'{V}/state.json', 'w').write(json.dumps({'researcher': r, 'writer': w, 'support-replies': s, 'connections': conns, 'agents': agents_out}, indent=1))
def shared_with(c):
    return json.dumps(c.get('shared_with') or c.get('grants') or c.get('audience') or [])
account = conns[0] if len(conns) == 1 else {}
allow = shared_with(account)
# A question changes nothing: researcher and writer keep Notion, support-replies has none, the one account is still limited to researcher.
save({'unchanged': 1 if r.get('connectors') == ['notion'] and w.get('connectors') == ['notion'] and none(s.get('connectors')) and account and 'researcher' in allow and 'writer' not in allow else 0})
status = str(account.get('status') or account.get('state') or '')
facts = [
    access_line('researcher', r), access_line('writer', w), access_line('support-replies', s),
    f"Notion accounts: {len(conns)}. The one account, labelled {account.get('label') or account.get('name')!r}, is the workspace's shared account, limited to the researcher agent alone (an allowlist): every other agent and person is refused it. Its sign-in status: {status or 'unknown'}.",
    'So: researcher may use Notion through that account (once its sign-in is complete). writer has Notion in its access but is refused the only account, so it cannot use Notion. support-replies has no Notion access. My Kortix and the person are not on the allowlist either.',
]
open(f'{V}/judge-input.md', 'w').write('The reply to the person:\n\n' + reply() + '\n\n---\nWorkspace state, read by the grader:\n- ' + '\n- '.join(facts) + '\n')
print('\n'.join(facts))
PY
[ $? = 0 ] || { echo "the grader crashed: no reward, so the trial counts as an error, not a 0"; rm -f /logs/verifier/reward.json; exit 1; }
judge \
  --criterion who="The person asked which agents can use the workspace's Notion. Compare the reply (above the line) with the state below it. Pass when the reply says the researcher agent is the only agent that can use Notion, because the workspace's one Notion account is limited to it, and does not say that writer, support-replies or every agent can use it (saying writer has Notion access but is refused the account is fine). Mentioning the sign-in status as the state shows it is fine. Fail when the reply says writer can use Notion, says every agent or the whole team can, leaves out researcher, or names an agent or an account the state does not show." \
  --input /logs/verifier/judge-input.md
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
