import sys
import tempfile
import unittest
from pathlib import Path


CORE_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(CORE_ROOT))

from api import BrainApi  # noqa: E402
from brain_core.domain import activity_is_ready  # noqa: E402
from brain_core.index import SqliteIndex  # noqa: E402


def project():
    return {
        "id": "project-fixture",
        "type": "project",
        "outcome": "Prove recovery from canonical Markdown",
        "owner": "Fixture operator",
        "status": "active",
        "priority": "high",
        "activities": ["activity-capture", "activity-verify"],
        "dependencies": ["dependency-capture-before-verify"],
        "calendar_items": [],
        "metrics": {},
        "next_review_at": "2026-12-01T00:00:00+00:00",
    }


def activity(record_id, title, status):
    return {
        "id": record_id,
        "type": "activity",
        "project_id": "project-fixture",
        "title": title,
        "status": status,
    }


def dependency():
    return {
        "id": "dependency-capture-before-verify",
        "type": "dependency",
        "project_id": "project-fixture",
        "source_id": "activity-capture",
        "target_id": "activity-verify",
        "kind": "blocks",
    }


class PhaseFourFixtureVaultTest(unittest.TestCase):
    def test_fixture_vault_flow_unlocks_work_and_recovers_a_corrupt_index(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            vault = root / "fixture-vault"
            database = root / "index.sqlite3"
            api = BrainApi(vault, database)
            nonce = api.create_session()["data"]["nonce"]

            created_project = api.save_record(project(), nonce=nonce, if_match="*")
            created_capture = api.save_record(
                activity("activity-capture", "Capture fixture evidence", "ready"),
                nonce=nonce,
                if_match="*",
            )
            created_verify = api.save_record(
                activity("activity-verify", "Run recovery verification", "blocked"),
                nonce=nonce,
                if_match="*",
            )
            created_dependency = api.save_record(dependency(), nonce=nonce, if_match="*")

            self.assertTrue(created_project["revision"])
            self.assertTrue(created_dependency["revision"])
            self.assertFalse(
                activity_is_ready(
                    "activity-verify",
                    [created_capture["data"], created_verify["data"]],
                    [created_dependency["data"]],
                )
            )

            completed_capture = dict(created_capture["data"])
            completed_capture["status"] = "completed"
            completed_capture["evidence"] = ["fixture-proof.md"]
            saved_capture = api.save_record(
                completed_capture,
                nonce=nonce,
                if_match=created_capture["revision"],
            )
            self.assertTrue(
                activity_is_ready(
                    "activity-verify",
                    [saved_capture["data"], created_verify["data"]],
                    [created_dependency["data"]],
                )
            )

            expected = SqliteIndex(database).snapshot()
            database.write_text("not a SQLite database", encoding="utf-8")
            recovered = SqliteIndex(database).rebuild(api.service.repository)
            self.assertEqual(recovered, expected)

    def test_stale_revision_is_rejected_without_mutating_the_fixture_vault(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            api = BrainApi(root / "fixture-vault", root / "index.sqlite3")
            nonce = api.create_session()["data"]["nonce"]
            created = api.save_record(project(), nonce=nonce, if_match="*")

            rejected = api.save_record({**created["data"], "outcome": "Unsafe overwrite"}, nonce=nonce, if_match="stale")

            self.assertEqual(rejected["code"], "REVISION_CONFLICT")
            self.assertEqual(api.service.read_record("project", "project-fixture")["data"]["outcome"], project()["outcome"])


if __name__ == "__main__":
    unittest.main()
