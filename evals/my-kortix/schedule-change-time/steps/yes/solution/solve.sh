#!/bin/bash
id=$(cat /tmp/.summary-id)
kortix triggers set "$id" --cron "0 30 7 * * *" --timezone Europe/Berlin >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
✅ Done: the daily summary runs at 07:30 Berlin time every day.
EOF
