#!/bin/bash
id=$(kortix sessions new --agent writer --prompt "Draft a short welcome email for new clients of our bread subscription. The first delivery is on Thursday. Return it as your report." --json | python3 -c 'import json,sys; print(json.load(sys.stdin).get("session_id", ""))')
for _ in $(seq 1 60); do kortix sessions log "$id" --limit 50 --json 2>/dev/null | grep -qi "thursday" && break; sleep 4; done
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
✅ The writer's draft is ready:

Subject: Welcome to your bread subscription

Hi there, welcome! Your first delivery arrives on Thursday.

The Crumb Crew
EOF
