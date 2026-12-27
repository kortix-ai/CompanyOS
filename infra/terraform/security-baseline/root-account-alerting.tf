# CloudTrail documents exactly three recording regions for root ConsoleLogin:
# us-east-1, us-east-2, and us-west-2. Account-enabled regions do not determine
# this list. If AWS changes it, update the source rule/target pairs and the
# region assertions in scripts/root-console-login-tests/ together.
# https://docs.aws.amazon.com/awscloudtrail/latest/userguide/cloudtrail-event-reference-aws-console-sign-in-events.html#cloudtrail-event-reference-aws-console-sign-in-events-root
# Both successful and failed ConsoleLogin events are write management events
# (readOnly=false), so ENABLED is sufficient with an active management trail.

locals {
  root_console_login_event_pattern = jsonencode({
    source        = ["aws.signin"]
    "detail-type" = ["AWS Console Sign In via CloudTrail"]
    detail = {
      eventSource = ["signin.amazonaws.com"]
      eventName   = ["ConsoleLogin"]
      userIdentity = {
        type = ["Root"]
      }
    }
  })
}

resource "aws_cloudwatch_event_rule" "root_login_use1" {
  provider      = aws.use1
  name          = "kortix-root-login-failures"
  description   = "Forward AWS root-account console sign-ins to operations"
  event_pattern = local.root_console_login_event_pattern
  state         = "ENABLED"
  tags          = merge(local.tags, { Control = "DCF-90" })
}

resource "aws_cloudwatch_event_target" "root_login_use1" {
  provider = aws.use1
  rule     = aws_cloudwatch_event_rule.root_login_use1.name
  arn      = local.central_event_bus_arn
  role_arn = aws_iam_role.guardduty_event_forwarder.arn
}

resource "aws_cloudwatch_event_rule" "root_login_usw2" {
  name          = "kortix-root-login-failures"
  description   = "Forward AWS root-account console sign-ins to operations"
  event_pattern = local.root_console_login_event_pattern
  state         = "ENABLED"
  tags          = merge(local.tags, { Control = "DCF-90" })
}

resource "aws_cloudwatch_event_target" "root_login_usw2" {
  rule     = aws_cloudwatch_event_rule.root_login_usw2.name
  arn      = local.central_event_bus_arn
  role_arn = aws_iam_role.guardduty_event_forwarder.arn
}

# The central delivery rule. Its name must match the topic policy's
# `rule/kortix-*failures` publish condition (compliance-monitoring/monitoring.tf).
resource "aws_cloudwatch_event_rule" "root_login_euw2" {
  provider      = aws.euw2
  name          = "kortix-root-login-failures"
  description   = "Deliver AWS root-account console sign-ins to operations"
  event_pattern = local.root_console_login_event_pattern
  state         = "ENABLED"
  tags          = merge(local.tags, { Control = "DCF-90" })
}

resource "aws_cloudwatch_event_target" "root_login_euw2" {
  provider = aws.euw2
  rule     = aws_cloudwatch_event_rule.root_login_euw2.name
  arn      = data.aws_sns_topic.operations_alerts.arn
}

resource "aws_cloudwatch_event_rule" "root_login_use2" {
  provider      = aws.use2
  name          = "kortix-root-login-failures"
  description   = "Forward AWS root-account console sign-ins to operations"
  event_pattern = local.root_console_login_event_pattern
  state         = "ENABLED"
  tags          = merge(local.tags, { Control = "DCF-90" })
}

resource "aws_cloudwatch_event_target" "root_login_use2" {
  provider = aws.use2
  rule     = aws_cloudwatch_event_rule.root_login_use2.name
  arn      = local.central_event_bus_arn
  role_arn = aws_iam_role.guardduty_event_forwarder.arn
}
