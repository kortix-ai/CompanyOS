#!/bin/bash
kortix connectors policy gmail set "send_*" ask >/dev/null
kortix connectors policy gmail set "*draft*" allow >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
✅ Gmail rules: agents write drafts freely; every send waits for your approval.
EOF
