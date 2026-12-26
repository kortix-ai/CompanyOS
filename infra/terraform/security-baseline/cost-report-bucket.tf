# The bucket and its contents remain outside this root. Versioning is a
# separate control; changing or removing it never deletes the bucket or data.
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
