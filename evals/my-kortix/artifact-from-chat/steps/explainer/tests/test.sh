#!/bin/bash
# artifact: an html artifact exists. content: it holds the notes (Owl 15, Hawk 30, Eagle 60, Tuesday 10:00).
# interactive: a control shows a role's rules. proportional: no session of the trial ran code tests,
# browser test suites or repository research for one page. metrics.json (not graded): seconds from the
# ask to the first html write, to the artifact and to the last reply, and the tool calls per session;
# calls.json lists those calls.
mkdir -p /logs/verifier
python3 - <<'PY'
import sys, datetime; sys.path.insert(0, '/tests')
from kx import *

def at(s):
    return datetime.datetime.fromisoformat(s.replace('Z', '+00:00')) if s else None

def calls(sid):
    """(created_at of its message, tool name, input as text) for every tool call of one session."""
    out = []
    for t in (kj(f'sessions log {sid} --limit 500') or {}).get('threads', []):
        for m in t.get('messages', []):
            for b in m.get('blocks', []):
                if b.get('type') in ('tool_call', 'toolCall', 'tool_use'):
                    out.append((m.get('created_at'), str(b.get('name') or b.get('tool') or ''), json.dumps(b.get('input', b.get('args')))))
    return out

def turn_times(role, key):
    """`key` of every turn message of the trial's own session sent by `role`."""
    log = kj(f'sessions log {SESSION} --limit 500') or {}
    # The person's own messages only: a colleague's finish notice is a user-role message too.
    return [m.get(key) or '' for t in log.get('threads', []) for m in t.get('messages', [])
            if m.get('role') == role and m.get('kind') == 'turn' and m.get('origin') in (None, 'prompt')]

html = sorted((a for a in rows(kj('artifacts ls'), 'artifacts') if a.get('type') == 'html'), key=lambda a: a.get('created_at') or '')
page = sh(f"kortix artifacts cat {html[-1]['artifact_id']}") if html else ''
open(f'{V}/page.html', 'w').write(page[:40000])
facts = (r'\bOwl\b', r'\bHawk\b', r'\bEagle\b', r'\b15\b', r'\b30\b', r'\b60\b', r'Tuesday', r'10[:.]00')
control = re.search(r'<button|<details|<summary|<select|<input|addEventListener|onclick', page, re.I)

sessions = [SESSION] + [c.get('session_id', '') for c in children()]
everything = {sid: calls(sid) for sid in sessions if sid}
heavy = re.compile(r'\b(pnpm|npm|yarn|bun)\s+(run\s+)?(test|e2e)\b|playwright\s+test|\bgit\s+(clone|log|grep)\b|\bpytest\b', re.I)
save({
    'artifact': int(bool(html)),
    'content': int(bool(page) and all(re.search(p, page, re.I) for p in facts)),
    'interactive': int(bool(control)),
    'proportional': int(not any(heavy.search(i) for cs in everything.values() for _, _, i in cs)),
})

asked = at(max(turn_times('user', 'created_at'), default=''))
replied = at(max(turn_times('assistant', 'completed_at'), default=''))
# A fork's log starts with a copy of the chat: count only what ran after the ask.
after = {sid: [c for c in cs if asked and c[0] and at(c[0]) >= asked] for sid, cs in everything.items()}
writes = [at(t) for cs in after.values() for t, n, i in cs if re.search(r'<html|<!doctype|index\.html|\.html\b', i, re.I) and re.search(r'write|edit|bash|publish', n + i, re.I)]
browser = re.compile(r'browser|screenshot|playwright', re.I)
seconds = lambda t: round((t - asked).total_seconds()) if t and asked else None
json.dump({
    'seconds_to_first_html_write': seconds(min(writes)) if writes else None,
    'seconds_to_artifact': seconds(at(html[-1].get('created_at'))) if html else None,
    # The gap from the artifact to the last reply is the refinement before the person saw it.
    'seconds_to_last_reply': seconds(replied),
    'sessions': len(everything),
    'tool_calls': {sid: len(cs) for sid, cs in after.items()},
    'browser_calls': sum(1 for cs in after.values() for _, n, i in cs if browser.search(n) or browser.search(i)),
}, open(f'{V}/metrics.json', 'w'), indent=1)
print(open(f'{V}/metrics.json').read())
json.dump({sid: [{'at': t, 'tool': n, 'input': i[:200]} for t, n, i in cs] for sid, cs in after.items()}, open(f'{V}/calls.json', 'w'), indent=1)
PY
python3 -c 'import sys; sys.path.insert(0, "/tests"); import kx; kx.finalize()'
exit 0
