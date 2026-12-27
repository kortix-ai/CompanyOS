#!/usr/bin/env bash
# Offline only: plan with the real provider region configuration and synthetic AWS data.
set -euo pipefail
root="$(cd "$(dirname "$0")/../security-baseline" && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
cp "$root/providers.tf" "$root/root-account-alerting.tf" "$root/guardduty-alerting.tf" "$fixture/"
mkdir "$fixture/tests"
cp "$(dirname "$0")/root-console-login-tests/"*.tftest.hcl "$fixture/tests/"
# Override authentication checks, not the alias or region selected by each resource.
awk '
  /^provider "aws" \{/ {
    print
    print "  skip_credentials_validation = true"
    print "  skip_requesting_account_id = true"
    provider = 1
    next
  }
  provider && /^[[:space:]]*alias[[:space:]]*=/ { print }
  provider && /^}/ { print; provider = 0 }
' "$fixture/providers.tf" > "$fixture/offline_override.tf"

terraform -chdir="$fixture" init -backend=false -input=false -no-color
terraform -chdir="$fixture" validate -no-color
# Start with no inherited AWS credentials, profiles, service endpoints or CLI flags.
# Every service endpoint defaults to loopback; the Terraform runs are plan-only.
env -i PATH="$PATH" TF_DATA_DIR="$fixture/.terraform" \
  AWS_ACCESS_KEY_ID=offline AWS_SECRET_ACCESS_KEY=offline \
  AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null \
  AWS_EC2_METADATA_DISABLED=true AWS_ENDPOINT_URL=http://127.0.0.1:9 \
  terraform -chdir="$fixture" test -filter=tests/root_console_login.tftest.hcl -no-color
