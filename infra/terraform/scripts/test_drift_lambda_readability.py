"""Exercise the drift preflight as a process without AWS credentials."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("check-drift-lambda-readability.sh")


class DriftLambdaReadabilityTest(unittest.TestCase):
    def run_check(self, response, status=0):
        with tempfile.TemporaryDirectory() as directory:
            aws = Path(directory) / "aws"
            aws.write_text('#!/bin/sh\nprintf "%s" "$AWS_RESPONSE"\nexit "$AWS_STATUS"\n')
            aws.chmod(0o755)
            return subprocess.run(
                ["bash", str(SCRIPT)], text=True, capture_output=True,
                env={**os.environ, "PATH": directory + ":" + os.environ["PATH"],
                     "AWS_RESPONSE": json.dumps(response.get("Environment", {}).get("Error")), "AWS_STATUS": str(status)},
            )

    def test_readable_environment(self):
        result = self.run_check({"Environment": {"Variables": {"ALERT_TOPIC_ARN": "topic"}}})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("5 reconciler environments are readable", result.stdout)

    def test_malformed_response_fails(self):
        result = self.run_check({"Environment": {"Error": {}}})
        self.assertNotEqual(result.returncode, 0)

    def test_error_fails_without_exposing_values(self):
        result = self.run_check({"Environment": {"Error": {"ErrorCode": "AccessDeniedException", "Message": "private"}, "Variables": {"SECRET": "private"}}})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("unreadable", result.stdout)
        self.assertNotIn("private", result.stdout + result.stderr)

    def test_empty_environment_is_real_drift_not_a_read_failure(self):
        for response in ({}, {"Environment": {}}, {"Environment": {"Variables": {}}}):
            with self.subTest(response=response):
                result = self.run_check(response)
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_aws_failure(self):
        result = self.run_check({}, status=254)
        self.assertNotEqual(result.returncode, 0)


if __name__ == "__main__":
    unittest.main()
