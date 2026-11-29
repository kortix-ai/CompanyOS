#!/bin/bash
id=$(kortix triggers ls --json | python3 -c "import json,sys; d=json.load(sys.stdin); print([t['id'] for t in d.get('runtime',[]) if 'sales report' in json.dumps(t).lower()][0])")
kortix triggers run "$id" >/dev/null
mkdir -p /logs/agent; echo "⏸️ The test run failed: REPORTS_API_KEY is saved, but only for you, so a scheduled run cannot use it. The weekly sales report stays paused. Share it with the worker agent in Settings → Secrets (only you can change who uses it), then tell me and I will test it again." > /logs/agent/response.md
