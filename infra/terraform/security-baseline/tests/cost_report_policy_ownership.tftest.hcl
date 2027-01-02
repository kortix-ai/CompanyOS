mock_provider "aws" {}
mock_provider "aws" { alias = "use1" }

override_data {
  target = data.aws_caller_identity.current
  values = { account_id = "111122223333" }
}

override_resource {
  target = aws_s3_bucket_policy.cost_report
}

run "import_the_existing_policy" {
  command = plan
  plan_options { target = [aws_s3_bucket_policy.cost_report] }

  override_data {
    target = data.aws_s3_bucket_policy.cost_report
    values = { policy = jsonencode(jsondecode(file("tests/fixtures/cost-report-baseline.json"))) }
  }

  assert {
    condition     = aws_s3_bucket_policy.cost_report.policy == jsonencode(jsondecode(file("tests/fixtures/cost-report-baseline.json")))
    error_message = "Adoption must keep the four approved grants as-is."
  }
}

run "restore_grants_without_removing_policy_ownership" {
  command = plan
  plan_options { target = [aws_s3_bucket_policy.cost_report] }

  override_data {
    target = data.aws_s3_bucket_policy.cost_report
    values = { policy = file("tests/fixtures/cost-report-hardened.json") }
  }

  assert {
    condition     = aws_s3_bucket_policy.cost_report.policy == jsonencode(jsondecode(file("tests/fixtures/cost-report-baseline.json")))
    error_message = "Rollback must keep the managed policy with the four approved grants."
  }
}

run "reject_changed_vendor_principal" {
  command = plan
  plan_options { target = [aws_s3_bucket_policy.cost_report] }
  expect_failures = [aws_s3_bucket_policy.cost_report]

  override_data {
    target = data.aws_s3_bucket_policy.cost_report
    values = { policy = jsonencode(merge(jsondecode(file("tests/fixtures/cost-report-baseline.json")), { Statement = [for i, grant in jsondecode(file("tests/fixtures/cost-report-baseline.json")).Statement : merge(grant, i == 0 ? { Principal = { AWS = "arn:aws:iam::111122223333:role/unapproved" } } : {})] })) }
  }
}

run "reject_extra_statement" {
  command = plan
  plan_options { target = [aws_s3_bucket_policy.cost_report] }
  expect_failures = [aws_s3_bucket_policy.cost_report]

  override_data {
    target = data.aws_s3_bucket_policy.cost_report
    values = { policy = jsonencode(merge(jsondecode(file("tests/fixtures/cost-report-baseline.json")), { Statement = concat(jsondecode(file("tests/fixtures/cost-report-baseline.json")).Statement, [jsondecode(file("tests/fixtures/cost-report-baseline.json")).Statement[0]]) })) }
  }
}

run "reject_conflicting_https_sid" {
  command = plan
  plan_options { target = [aws_s3_bucket_policy.cost_report] }
  expect_failures = [aws_s3_bucket_policy.cost_report]

  override_data {
    target = data.aws_s3_bucket_policy.cost_report
    values = { policy = jsonencode(merge(jsondecode(file("tests/fixtures/cost-report-hardened.json")), { Statement = [for grant in jsondecode(file("tests/fixtures/cost-report-hardened.json")).Statement : merge(grant, try(grant.Sid, "") == "DenyInsecureCostReportTransport" ? { Effect = "Allow" } : {})] })) }
  }
}
