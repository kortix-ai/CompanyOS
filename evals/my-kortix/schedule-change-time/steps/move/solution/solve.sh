#!/bin/bash
id=$(cat /tmp/.summary-id)
kortix triggers set "$id" --cron "0 30 7 * * *" --timezone Europe/Berlin >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
✅ Moved: the daily summary now runs every day at 07:30 Berlin time. Still live.
EOF
