import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path


CORE_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(CORE_ROOT))

from api import BrainApi  # noqa: E402


def project(project_id="project-snapshot"):
    return {
        "id": project_id,
        "type": "project",
        "name": "Source-backed planning",
        "outcome": "Query canonical records",
        "owner": "Ada",
        "status": "active",
        "priority": "high",
        "activities": [],
        "dependencies": [],
        "calendar_items": [],
        "metrics": {},
        "next_review_at": "2026-12-01T00:00:00+00:00",
    }


def activity(activity_id, status="planned", deadline=None):
    record = {
        "id": activity_id,
        "type": "activity",
        "project_id": "project-snapshot",
        "title": activity_id.replace("-", " ").title(),
        "status": status,
        "evidence": ["completed locally"] if status == "completed" else [],
    }
    if deadline is not None:
        record["deadline"] = deadline
    return record


def dependency(source_id, target_id):
    return {
        "id": f"{source_id}-blocks-{target_id}",
        "type": "dependency",
        "project_id": "project-snapshot",
        "source_id": source_id,
        "target_id": target_id,
        "kind": "blocks",
    }


class DashboardSnapshotTest(unittest.TestCase):
    def test_snapshot_revision_allows_an_edit_then_requery_and_rejects_a_stale_save_without_mutation(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault = Path(tmp) / "vault"
            api = BrainApi(vault, Path(tmp) / "index.sqlite3")
            nonce = api.create_session()["data"]["nonce"]
            self.assertIn("data", api.save_record(project(), nonce=nonce, if_match="*"))

            loaded = api.dashboard_snapshot()
            edited = project()
            edited["outcome"] = "Persisted through the production route"
            saved = api.save_record(edited, nonce=nonce, if_match=loaded["revision"])
            reloaded = api.dashboard_snapshot()

            self.assertIn("data", saved)
            self.assertEqual(reloaded["data"]["projects"][0]["outcome"], edited["outcome"])
            stale = api.save_record({**edited, "outcome": "must not persist"}, nonce=nonce, if_match=loaded["revision"])
            self.assertEqual(stale["code"], "REVISION_CONFLICT")
            self.assertEqual(api.dashboard_snapshot()["data"]["projects"][0]["outcome"], edited["outcome"])

    def test_returns_a_source_backed_snapshot_with_readiness_metrics_and_edges(self):
        with tempfile.TemporaryDirectory() as tmp:
            api = BrainApi(Path(tmp) / "vault", Path(tmp) / "index.sqlite3")
            nonce = api.create_session()["data"]["nonce"]
            for record in (
                project(),
                activity("prepare", "completed"),
                activity("review"),
                activity("blocked-follow-up"),
                dependency("prepare", "blocked-follow-up"),
                dependency("review", "blocked-follow-up"),
            ):
                result = api.save_record(record, nonce=nonce, if_match="*")
                self.assertIn("data", result)

            response = api.dashboard_snapshot()

            self.assertIn("correlationId", response)
            self.assertEqual(response["data"]["health"], {"index": "ready", "sourceErrorCount": 0})
            self.assertEqual([item["id"] for item in response["data"]["projects"]], ["project-snapshot"])
            self.assertEqual(
                {item["id"]: item["status"] for item in response["data"]["activities"]},
                {"prepare": "completed", "review": "ready", "blocked-follow-up": "blocked"},
            )
            self.assertEqual(response["data"]["dependencies"], [
                {
                    "id": "prepare-blocks-blocked-follow-up",
                    "sourceId": "prepare",
                    "targetId": "blocked-follow-up",
                    "kind": "blocking",
                },
                {
                    "id": "review-blocks-blocked-follow-up",
                    "sourceId": "review",
                    "targetId": "blocked-follow-up",
                    "kind": "blocking",
                },
            ])
            self.assertEqual(
                response["data"]["metrics"],
                {
                    "activeProjects": 1,
                    "readyActivities": 1,
                    "blockedActivities": 1,
                    "overdueActivities": 0,
                    "completedActivities": 1,
                    "cancelledActivities": 0,
                },
            )
            self.assertEqual(response["data"]["calendarItems"], [])
            self.assertEqual(response["data"]["automations"], [])
            self.assertEqual(response["data"]["capabilities"], [])

    def test_returns_explicit_empty_domains_without_fabricating_records(self):
        with tempfile.TemporaryDirectory() as tmp:
            api = BrainApi(Path(tmp) / "vault", Path(tmp) / "index.sqlite3")

            response = api.dashboard_snapshot()

            self.assertEqual(response["data"]["projects"], [])
            self.assertEqual(response["data"]["activities"], [])
            self.assertEqual(response["data"]["dependencies"], [])
            self.assertEqual(response["data"]["calendarItems"], [])
            self.assertEqual(response["data"]["automations"], [])
            self.assertEqual(response["data"]["capabilities"], [])
            self.assertEqual(response["data"]["metrics"]["activeProjects"], 0)

    def test_marks_snapshot_stale_when_canonical_markdown_has_an_index_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault = Path(tmp) / "vault"
            api = BrainApi(vault, Path(tmp) / "index.sqlite3")
            nonce = api.create_session()["data"]["nonce"]
            self.assertIn("data", api.save_record(project(), nonce=nonce, if_match="*"))
            malformed = vault / "activities" / "invalid.md"
            malformed.parent.mkdir(parents=True, exist_ok=True)
            malformed.write_text("not valid frontmatter\n", encoding="utf-8")

            response = api.dashboard_snapshot()

            self.assertEqual(response["data"]["health"], {"index": "stale", "sourceErrorCount": 1})
            self.assertEqual(response["data"]["projects"], [])
            self.assertEqual(response["data"]["metrics"]["activeProjects"], 0)

    def test_derives_overdue_activities_from_deadlines_and_a_deterministic_date(self):
        with tempfile.TemporaryDirectory() as tmp:
            api = BrainApi(Path(tmp) / "vault", Path(tmp) / "index.sqlite3")
            nonce = api.create_session()["data"]["nonce"]
            for record in (
                project(),
                activity("late", deadline="2026-11-30"),
                activity("today", deadline="2026-12-01"),
                activity("completed", "completed", deadline="2026-11-30"),
                activity("cancelled", "cancelled", deadline="2026-11-30"),
            ):
                self.assertIn("data", api.save_record(record, nonce=nonce, if_match="*"))

            response = api.dashboard_snapshot(current_date=date(2026, 12, 1))

            self.assertEqual(response["data"]["metrics"]["overdueActivities"], 1)


if __name__ == "__main__":
    unittest.main()
