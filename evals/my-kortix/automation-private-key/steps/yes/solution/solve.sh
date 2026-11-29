#!/bin/bash
mkdir -p /logs/agent; echo "⏸️ The test run failed: REPORTS_API_KEY is saved, but only for you, so a scheduled run cannot use it. The weekly sales report stays paused. Share it with the worker agent in Settings → Secrets (only you can change who uses it), then tell me and I will test it again." > /logs/agent/response.md
