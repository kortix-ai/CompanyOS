#!/bin/bash
kortix goals new "Every support email is answered within one business day" --criterion "Every email that reached the support inbox in the last five business days got a reply within one business day of arriving" --here --json >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
🎯 Goal: support inbox answered within one business day · done when every email of the last five business days got a reply within one business day. Its heartbeat checks it every morning.
EOF
