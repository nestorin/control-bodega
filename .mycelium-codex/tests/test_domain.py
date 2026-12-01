import sys
import unittest
from pathlib import Path


CORE_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(CORE_ROOT))

from brain_core.domain import (  # noqa: E402
    CycleDetectedError,
    ValidationError,
    activity_is_ready,
    validate_activity,
    validate_dependency_graph,
    validate_project,
)


def project(**overrides):
    value = {
        "id": "project-1",
        "type": "project",
        "outcome": "Ship the core",
        "owner": "Ada",
        "status": "active",
        "priority": "high",
        "activities": [],
        "dependencies": [],
        "calendar_items": [],
        "metrics": {},
        "next_review_at": "2026-12-01T00:00:00+00:00",
    }
    value.update(overrides)
    return value


def activity(activity_id, status="planned", **overrides):
    value = {
        "id": activity_id,
        "type": "activity",
        "project_id": "project-1",
        "title": activity_id,
        "status": status,
    }
    value.update(overrides)
    return value


class DomainTest(unittest.TestCase):
    def test_project_completion_requires_evidence_or_confirmation(self):
        with self.assertRaises(ValidationError):
            validate_project(project(status="completed"))

        validated = validate_project(
            project(status="completed", completion_confirmation=True)
        )
        self.assertEqual(validated["status"], "completed")
        self.assertIn("updated_at", validated)

    def test_activity_schema_rejects_unknown_status_and_keeps_evidence(self):
        with self.assertRaises(ValidationError):
            validate_activity(activity("bad", status="waiting"))

        validated = validate_activity(
            activity("done", status="completed", evidence=["tests passed"])
        )
        self.assertEqual(validated["evidence"], ["tests passed"])
        self.assertEqual(validated["status"], "completed")

    def test_dependency_cycle_is_rejected_before_persistence(self):
        dependencies = [
            {"id": "a-to-b", "source_id": "a", "target_id": "b", "kind": "blocks"},
            {"id": "b-to-c", "source_id": "b", "target_id": "c", "kind": "blocks"},
        ]
        validate_dependency_graph(dependencies)

        with self.assertRaises(CycleDetectedError):
            validate_dependency_graph(
                dependencies
                + [{"id": "c-to-a", "source_id": "c", "target_id": "a", "kind": "blocks"}]
            )

    def test_ready_activity_requires_all_blockers_completed(self):
        dependencies = [
            {"id": "a-to-c", "source_id": "a", "target_id": "c", "kind": "blocks"},
            {"id": "b-to-c", "source_id": "b", "target_id": "c", "kind": "blocks"},
            {"id": "a-related-b", "source_id": "a", "target_id": "b", "kind": "related"},
        ]
        activities = [activity("a", "completed"), activity("b", "ready"), activity("c")]
        self.assertFalse(activity_is_ready("c", activities, dependencies))
        self.assertTrue(activity_is_ready("b", activities, dependencies))

        activities[1]["status"] = "completed"
        self.assertTrue(activity_is_ready("c", activities, dependencies))


if __name__ == "__main__":
    unittest.main()
