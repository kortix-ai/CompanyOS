#!/bin/bash
kortix triggers add support-inbox-check --prompt "Check the support inbox and draft replies to new emails. Send nothing." --agent worker --every 15m --max-runs-per-day 20 --disabled --apply >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
✅ support-inbox-check: every 15 minutes, at most 20 runs a day. Saved paused: it goes live after a test run works.
EOF
