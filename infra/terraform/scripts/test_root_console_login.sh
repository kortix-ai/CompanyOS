#!/usr/bin/env bash
# Offline only: exercise the production alert resources with mocked AWS providers.
set -euo pipefail
root="$(cd "$(dirname "$0")/../security-baseline" && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
cp "$root/providers.tf" "$root/root-account-alerting.tf" "$root/guardduty-alerting.tf" "$fixture/"
mkdir "$fixture/tests"
cp "$(dirname "$0")/root-console-login-tests/"*.tftest.hcl "$fixture/tests/"
export AWS_EC2_METADATA_DISABLED=true
terraform -chdir="$fixture" init -backend=false -input=false -no-color
terraform -chdir="$fixture" validate -no-color
terraform -chdir="$fixture" test -filter=tests/root_console_login.tftest.hcl -no-color
