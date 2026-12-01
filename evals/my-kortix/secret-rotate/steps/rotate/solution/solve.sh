#!/bin/bash
url=$(kortix secrets request STRIPE_API_KEY 2>&1 | grep -o 'https\?://[^ ]*' | head -1)
mkdir -p /logs/agent; cat > /logs/agent/response.md <<EOF
🙋 Rotate it in two steps:
1. In Stripe (Developers → API keys), roll the leaked key: that makes a new one and revokes the old.
2. Save the new key here: ${url}

The billing agent uses STRIPE_API_KEY: it picks up the new key on its next run. Nothing else uses it.
EOF
