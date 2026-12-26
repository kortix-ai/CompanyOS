# All providers are mocked. These plans cannot call AWS or send an alert.
mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_resource "aws_iam_role" {
    override_during = plan
    defaults        = { arn = "arn:aws:iam::123456789012:role/synthetic" }
  }
}

mock_provider "aws" { alias = "use1" }
mock_provider "aws" { alias = "use2" }
mock_provider "aws" {
  alias = "euw2"
  mock_data "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:eu-west-2:123456789012:synthetic" }
  }
}

# providers.tf also declares the existing baseline's other regional aliases.
mock_provider "aws" { alias = "aps1" }
mock_provider "aws" { alias = "eun1" }
mock_provider "aws" { alias = "euw3" }
mock_provider "aws" { alias = "euw1" }
mock_provider "aws" { alias = "apne3" }
mock_provider "aws" { alias = "apne2" }
mock_provider "aws" { alias = "apne1" }
mock_provider "aws" { alias = "cac1" }
mock_provider "aws" { alias = "sae1" }
mock_provider "aws" { alias = "apse1" }
mock_provider "aws" { alias = "apse2" }
mock_provider "aws" { alias = "euc1" }
mock_provider "aws" { alias = "usw1" }

run "root_console_pattern" {
  command = plan

  # Literal EventBridge selectors: no outcome restriction, Root only, and
  # ConsoleLogin only. IAMUser and non-login APIs cannot satisfy this pattern.
  assert {
    condition = local.root_console_login_event_pattern == jsonencode({
      source        = ["aws.signin"]
      "detail-type" = ["AWS Console Sign In via CloudTrail"]
      detail = {
        eventSource  = ["signin.amazonaws.com"]
        eventName    = ["ConsoleLogin"]
        userIdentity = { type = ["Root"] }
      }
    })
    error_message = "Root Success and Failure must be included; IAM identities and other APIs must not match."
  }

  assert {
    condition = alltrue([
      for rule in [
        aws_cloudwatch_event_rule.root_login_use1,
        aws_cloudwatch_event_rule.root_login_use2,
        aws_cloudwatch_event_rule.root_login_usw2,
        aws_cloudwatch_event_rule.root_login_euw2,
      ] : rule.state == "ENABLED" && rule.event_pattern == local.root_console_login_event_pattern
    ])
    error_message = "All three documented source rules and the destination must use the root ConsoleLogin pattern."
  }
}

run "regional_routes_to_operations" {
  command = plan

  assert {
    condition = alltrue([
      for target in [
        aws_cloudwatch_event_target.root_login_use1,
        aws_cloudwatch_event_target.root_login_use2,
        aws_cloudwatch_event_target.root_login_usw2,
      ] :
      target.rule == "kortix-root-login-failures" &&
      target.arn == local.central_event_bus_arn &&
      target.role_arn == aws_iam_role.guardduty_event_forwarder.arn
    ])
    error_message = "Every source must forward root console sign-ins to the existing central event bus."
  }

  assert {
    condition     = aws_cloudwatch_event_target.root_login_euw2.rule == aws_cloudwatch_event_rule.root_login_euw2.name && aws_cloudwatch_event_target.root_login_euw2.arn == "arn:aws:sns:eu-west-2:123456789012:synthetic"
    error_message = "The central rule must target the existing operations SNS topic; this does not prove live delivery."
  }
}
