locals {
  cost_report_bucket     = "reserved-ai-cur-1258ae51-cd77-4578-8dbe-bb077cb927c3.9350648982"
  cost_report_bucket_arn = "arn:aws:s3:::${local.cost_report_bucket}"
  cost_report_https_sid  = "DenyInsecureCostReportTransport"
  cost_report_policy     = jsondecode(data.aws_s3_bucket_policy.cost_report.policy)
}

# This stack manages these controls, not the bucket or report delivery. Read the
# existing policy on every plan so vendor and AWS billing grants stay intact.
data "aws_s3_bucket_policy" "cost_report" {
  provider = aws.use1
  bucket   = local.cost_report_bucket
}

import {
  to = aws_s3_bucket_policy.cost_report
  id = local.cost_report_bucket
}

resource "aws_s3_bucket_policy" "cost_report" {
  provider = aws.use1
  bucket   = local.cost_report_bucket
  policy = jsonencode(merge(local.cost_report_policy, {
    Statement = concat(
      [for statement in local.cost_report_policy.Statement : statement if try(statement.Sid, "") != local.cost_report_https_sid],
      [{
        Sid       = local.cost_report_https_sid
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [local.cost_report_bucket_arn, "${local.cost_report_bucket_arn}/*"]
        # AWS service-to-service requests can redact network context. Keep the
        # exception to AWS service principals, not the vendor's IAM role.
        Condition = { Bool = { "aws:SecureTransport" = "false", "aws:PrincipalIsAWSService" = "false" } }
      }],
    )
  }))
}

import {
  to = aws_s3_bucket_versioning.cost_report
  id = local.cost_report_bucket
}

resource "aws_s3_bucket_versioning" "cost_report" {
  provider = aws.use1
  bucket   = local.cost_report_bucket

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "cost_report" {
  provider = aws.use1
  bucket   = aws_s3_bucket_versioning.cost_report.bucket

  rule {
    id     = "expire-noncurrent-report-versions"
    status = "Enabled"
    filter {}

    noncurrent_version_expiration {
      noncurrent_days = 90
    }
  }

  depends_on = [aws_s3_bucket_versioning.cost_report]
}
