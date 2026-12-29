#!/usr/bin/env bash
# Lambda can return HTTP 200 with Environment.Error and omit its variables.
# Do not let Terraform interpret an unreadable environment as real drift.
set -euo pipefail

for target in \
  eu-central-1:kortix-alb-alarm-reconciler \
  eu-central-1:kortix-ec2-cpu-alarm-reconciler \
  eu-west-2:kortix-alb-alarm-reconciler \
  eu-west-2:kortix-ec2-cpu-alarm-reconciler \
  us-east-2:kortix-alb-alarm-reconciler; do
  region="${target%%:*}"
  function="${target#*:}"
  # Query only error metadata: never emit environment values or AWS's message.
  code="$(aws lambda get-function-configuration --region "$region" \
    --function-name "$function" --query 'Environment.Error' --output json \
    | jq -r 'if . == null then empty else "unreadable" end')"
  if [[ -n "$code" ]]; then
    echo "::error::Lambda environment unreadable: $region/$function. Inspect Environment.Error with an authorized identity. Drift was not evaluated; do not apply this plan or ignore environment changes."
    exit 1
  fi
done

echo '5 reconciler environments are readable; Terraform can evaluate their drift.'
