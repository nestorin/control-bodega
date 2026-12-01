import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


CORE_ROOT = Path(__file__).resolve().parents[1]
ROOT = CORE_ROOT.parents[0]
sys.path.insert(0, str(CORE_ROOT))

from api import BrainApi  # noqa: E402


def project(outcome="Serve the local UI"):
    return {
        "id": "project-api",
        "type": "project",
        "outcome": outcome,
        "owner": "Ada",
        "status": "active",
        "priority": "high",
        "activities": [],
        "dependencies": [],
        "calendar_items": [],
        "metrics": {},
        "next_review_at": "2026-12-01T00:00:00+00:00",
    }


class BrainApiTest(unittest.TestCase):
    def test_nonce_and_if_match_fail_closed_with_typed_errors(self):
        with tempfile.TemporaryDirectory() as tmp:
            api = BrainApi(Path(tmp) / "vault", Path(tmp) / "index.sqlite3")
            nonce = api.create_session()["data"]["nonce"]

            rejected = api.save_record(project(), nonce="wrong", if_match="*")
            self.assertEqual(rejected["code"], "VALIDATION_FAILED")
            self.assertIn("nonce", rejected["message"])
            self.assertIn("correlationId", rejected)

            created = api.save_record(project(), nonce=nonce, if_match="*")
            self.assertEqual(created["data"]["id"], "project-api")
            self.assertTrue(created["revision"])

            conflict = api.save_record(project("Changed without a revision"), nonce=nonce, if_match="stale")
            self.assertEqual(conflict["code"], "REVISION_CONFLICT")
            self.assertIn("correlationId", conflict)

    def test_cli_and_api_share_record_command_semantics(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault = Path(tmp) / "vault"
            api = BrainApi(vault, Path(tmp) / "index.sqlite3")
            nonce = api.create_session()["data"]["nonce"]
            expected = api.save_record(project(), nonce=nonce, if_match="*")

            env = os.environ.copy()
            env["MYCELIUM_BRAIN_ROOT"] = str(Path(tmp) / "cli-vault")
            result = subprocess.run(
                [
                    "python3",
                    str(CORE_ROOT / "tools" / "brain.py"),
                    "record-save",
                    "--record-json",
                    json.dumps(project()),
                    "--if-match",
                    "*",
                ],
                cwd=ROOT,
                env=env,
                text=True,
                capture_output=True,
                check=True,
            )
            actual = json.loads(result.stdout)
            self.assertEqual(actual["data"], expected["data"])
            self.assertEqual(len(actual["revision"]), 64)
            self.assertIn("correlationId", actual)


if __name__ == "__main__":
    unittest.main()
