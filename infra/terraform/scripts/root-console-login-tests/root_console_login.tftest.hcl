# The runner adds mocks for every provider alias using providers.tf's regions.
# These overrides replace external AWS data while Terraform resolves the real resource bindings.
override_data {
  target = data.aws_caller_identity.current
  values = { account_id = "123456789012" }
}
override_data {
  target = data.aws_sns_topic.operations_alerts
  values = { arn = "arn:aws:sns:eu-west-2:123456789012:synthetic" }
}
override_resource {
  target          = aws_iam_role.guardduty_event_forwarder
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:role/synthetic" }
}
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
      aws_cloudwatch_event_rule.root_login_use1.region == "us-east-1",
      aws_cloudwatch_event_rule.root_login_use2.region == "us-east-2",
      aws_cloudwatch_event_rule.root_login_usw2.region == "us-west-2",
      aws_cloudwatch_event_rule.root_login_euw2.region == "eu-west-2",
    ])
    error_message = "Root sign-in rules must use their documented source regions and the central destination region."
  }

  assert {
    condition = alltrue([
      aws_cloudwatch_event_target.root_login_use1.region == "us-east-1",
      aws_cloudwatch_event_target.root_login_use2.region == "us-east-2",
      aws_cloudwatch_event_target.root_login_usw2.region == "us-west-2",
      aws_cloudwatch_event_target.root_login_euw2.region == "eu-west-2",
    ])
    error_message = "Root sign-in targets must use their rules' source regions and the central destination region."
  }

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
