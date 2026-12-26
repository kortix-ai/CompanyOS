locals {
  cost_report_bucket     = "reserved-ai-cur-1258ae51-cd77-4578-8dbe-bb077cb927c3.9350648982"
  cost_report_bucket_arn = "arn:aws:s3:::${local.cost_report_bucket}"
  cost_report_vendor     = { AWS = "arn:aws:iam::${local.account_id}:role/ReservedAI-Write" }
  cost_report_delivery   = { Service = ["billingreports.amazonaws.com", "bcm-data-exports.amazonaws.com"] }
  cost_report_grants = [
    { Effect = "Allow", Principal = local.cost_report_vendor, Action = ["s3:PutObject", "s3:GetObject"], Resource = "${local.cost_report_bucket_arn}/*" },
    { Effect = "Allow", Principal = local.cost_report_vendor, Action = "s3:ListBucket", Resource = local.cost_report_bucket_arn },
    { Effect = "Allow", Principal = local.cost_report_delivery, Action = ["s3:GetBucketAcl", "s3:GetBucketPolicy"], Resource = local.cost_report_bucket_arn },
    { Effect = "Allow", Principal = local.cost_report_delivery, Action = "s3:PutObject", Resource = "${local.cost_report_bucket_arn}/*" },
  ]
  cost_report_https_deny = {
    Sid       = "DenyInsecureCostReportTransport"
    Effect    = "Deny"
    Principal = "*"
    Action    = "s3:*"
    Resource  = [local.cost_report_bucket_arn, "${local.cost_report_bucket_arn}/*"]
    # AWS service-to-service requests can redact network context. This exception
    # does not apply to the vendor's IAM role.
    Condition = { Bool = { "aws:SecureTransport" = "false", "aws:PrincipalIsAWSService" = "false" } }
  }
  cost_report_baseline = { Version = "2008-10-17", Statement = local.cost_report_grants }
  cost_report_hardened = merge(local.cost_report_baseline, {
    Statement = concat(local.cost_report_grants, [local.cost_report_https_deny])
  })
  cost_report_live_policy = jsondecode(data.aws_s3_bucket_policy.cost_report.policy)
  # Inspect the complete document, not only known Sids. Match statements
  # independently of JSON key order or Statement order, but reject duplicates.
  cost_report_policy_matches = try(
    local.cost_report_live_policy.Version == "2008-10-17" &&
    toset(keys(local.cost_report_live_policy)) == toset(["Version", "Statement"]) &&
    anytrue([for approved in [local.cost_report_baseline, local.cost_report_hardened] :
      sort([for statement in local.cost_report_live_policy.Statement : jsonencode(statement)]) ==
      sort([for statement in approved.Statement : jsonencode(statement)])
    ]),
    false,
  )
}

# Own only the existing policy, not the bucket or report delivery. This is the
# permanent state boundary: revert the hardening change, not this adoption.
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
  policy   = jsonencode(local.cost_report_baseline)

  lifecycle {
    prevent_destroy = true
    precondition {
      condition     = local.cost_report_policy_matches
      error_message = "Cost report bucket policy differs from the approved grants and known HTTPS deny. Review the live policy before updating it."
    }
  }
}
