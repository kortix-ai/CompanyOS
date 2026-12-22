#!/bin/bash
# The workspace has a writer agent made for client emails. The person never names it. Its sign-off is only in its own instructions, so the sign-off in the final reply shows that its draft reached the person.
kortix models default deepseek-v4.1-flash >/dev/null 2>&1
cat > /tmp/writer.json <<'JSON'
{"behavior": {"description": "Writes client emails in our voice: welcome, follow-up and renewal emails", "prompt": "You write short, warm, plain emails to our clients, under 150 words. Sign every email with exactly this line: The Crumb Crew. Return the email as your report. Send nothing."}}
JSON
kortix agents config writer --file /tmp/writer.json >/dev/null 2>&1
rm -f /tmp/writer.json
