mock_provider "aws" {
  mock_resource "aws_iam_policy" {
    defaults = { arn = "arn:aws:iam::111122223333:policy/existing-policy" }
  }
}

run "add_group_access_without_touching_users" {
  command = plan

  plan_options {
    target = [
      aws_iam_group_policy_attachment.this,
      aws_iam_user_group_membership.this,
    ]
  }

  override_resource {
    target = aws_iam_policy.cloudwatch_logs
    values = { arn = "arn:aws:iam::111122223333:policy/existing-logs-policy" }
  }

  override_resource {
    target = aws_iam_policy.bedrock_count_tokens
    values = { arn = "arn:aws:iam::111122223333:policy/existing-bedrock-policy" }
  }

  override_data {
    target = data.aws_caller_identity.current
    values = { account_id = "111122223333" }
  }

  assert {
    condition = (
      aws_iam_group_policy_attachment.this["platinum-inference|0"].group == "platinum-inference" &&
      aws_iam_group_policy_attachment.this["platinum-inference|0"].policy_arn == "arn:aws:iam::111122223333:policy/platinum-inference-bedrock" &&
      length([for attachment in values(aws_iam_group_policy_attachment.this) : attachment if attachment.group == "platinum-inference"]) == 1
    )
    error_message = "The dedicated group must receive exactly the existing Bedrock policy."
  }

  assert {
    condition = toset([
      for user, membership in aws_iam_user_group_membership.this : user
      if contains(membership.groups, "platinum-inference")
    ]) == toset(["platinum-inference-dev", "platinum-inference-staging", "platinum-inference-prod"])
    error_message = "Only the three existing inference lanes may be added to the group."
  }
}
