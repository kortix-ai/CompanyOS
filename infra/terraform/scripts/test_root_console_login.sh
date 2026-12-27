#!/usr/bin/env bash
# Offline plan tests: mock every AWS provider; never load AWS credentials or state.
set -euo pipefail
root="$(cd "$(dirname "$0")/../security-baseline" && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
cp "$root/providers.tf" "$root/root-account-alerting.tf" "$root/guardduty-alerting.tf" "$fixture/"
mkdir "$fixture/tests"
test_file=tests/root_console_login.tftest.hcl
cp "$(dirname "$0")/root-console-login-tests/root_console_login.tftest.hcl" "$fixture/$test_file"

# Terraform mocks do not inherit computed region values. Derive each mock's
# region from the production provider block; Terraform still selects the
# provider for each real resource, so a wrong alias fails the region asserts.
awk '
  /^provider "aws" \{/ { provider = 1; alias = ""; region = "" }
  provider && $1 == "alias" && $2 == "=" { alias = $3 }
  provider && $1 == "region" && $2 == "=" { region = $3 }
  provider && /^}/ {
    if (region !~ /^"[a-z0-9-]+"$/) exit 1
    print "mock_provider \"aws\" {"
    if (alias != "") print "  alias = " alias
    print "  override_during = plan"
    print "  mock_resource \"aws_cloudwatch_event_rule\" { defaults = { region = " region " } }"
    print "  mock_resource \"aws_cloudwatch_event_target\" { defaults = { region = " region " } }"
    print "}"
    provider = 0
  }
' "$fixture/providers.tf" >> "$fixture/$test_file"

offline() {
  env -i PATH="$PATH" HOME="$fixture" TF_PLUGIN_CACHE_DIR="${TF_PLUGIN_CACHE_DIR:-}" \
    AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null \
    AWS_EC2_METADATA_DISABLED=true AWS_ENDPOINT_URL=http://127.0.0.1:9 \
    terraform -chdir="$fixture" "$@"
}
offline init -backend=false -input=false -no-color
offline validate -no-color
offline test -filter="$test_file" -no-color
