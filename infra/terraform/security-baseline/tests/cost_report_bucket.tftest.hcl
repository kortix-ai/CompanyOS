mock_provider "aws" {
  alias = "use1"
}

run "adopt_cost_report_controls" {
  command = plan

  plan_options {
    target = [
      aws_s3_bucket_policy.cost_report,
      aws_s3_bucket_lifecycle_configuration.cost_report,
    ]
  }

  override_resource {
    target = aws_s3_bucket_policy.cost_report
  }

  override_resource {
    target = aws_s3_bucket_versioning.cost_report
    values = { versioning_configuration = { status = "Disabled" } }
  }

  override_data {
    target = data.aws_s3_bucket_policy.cost_report
    values = {
      policy = jsonencode({
        Version = "2008-10-17"
        Statement = [
          {
            Effect    = "Allow"
            Principal = { Service = ["billingreports.amazonaws.com", "bcm-data-exports.amazonaws.com"] }
            Action    = "s3:PutObject"
            Resource  = "arn:aws:s3:::example-bucket/*"
          },
          {
            Effect    = "Allow"
            Principal = { AWS = "arn:aws:iam::111122223333:role/example-reader" }
            Action    = ["s3:GetObject", "s3:PutObject"]
            Resource  = "arn:aws:s3:::example-bucket/*"
            Condition = { StringEquals = { "s3:x-amz-acl" = "bucket-owner-full-control" } }
          },
        ]
      })
    }
  }

  assert {
    condition = (
      length(jsondecode(aws_s3_bucket_policy.cost_report.policy).Statement) == 3 &&
      alltrue([for statement in jsondecode(data.aws_s3_bucket_policy.cost_report.policy).Statement : contains(
        [for candidate in jsondecode(aws_s3_bucket_policy.cost_report.policy).Statement : jsonencode(candidate)], jsonencode(statement)
      )])
    )
    error_message = "The complete existing bucket policy statements must survive the HTTPS change."
  }

  assert {
    condition = one([
      for statement in jsondecode(aws_s3_bucket_policy.cost_report.policy).Statement : statement
      if try(statement.Sid, "") == "DenyInsecureCostReportTransport"
      ]) == jsondecode(jsonencode({
        Sid       = "DenyInsecureCostReportTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [local.cost_report_bucket_arn, "${local.cost_report_bucket_arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false", "aws:PrincipalIsAWSService" = "false" } }
    }))
    error_message = "Deny insecure requests to both bucket and object ARNs without blocking AWS service delivery on redacted network context."
  }

  assert {
    condition = (
      aws_s3_bucket_versioning.cost_report.versioning_configuration[0].status == "Enabled" &&
      one(aws_s3_bucket_lifecycle_configuration.cost_report.rule).noncurrent_version_expiration[0].noncurrent_days == 90 &&
      length(one(aws_s3_bucket_lifecycle_configuration.cost_report.rule).expiration) == 0
    )
    error_message = "Enable versioning, and only expire noncurrent versions."
  }
}
