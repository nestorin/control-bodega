import sys
import tempfile
import unittest
from pathlib import Path


CORE_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(CORE_ROOT))

from brain_core.storage import RepositoryError, VaultRepository  # noqa: E402


def project(record_id="project-1"):
    return {
        "id": record_id,
        "type": "project",
        "outcome": "Persist canonical Markdown",
        "owner": "Ada",
        "status": "active",
        "priority": "high",
        "activities": [],
        "dependencies": [],
        "calendar_items": [],
        "metrics": {},
        "next_review_at": "2026-12-01T00:00:00+00:00",
    }


def activity(record_id="activity-1"):
    return {
        "id": record_id,
        "type": "activity",
        "project_id": "project-1",
        "title": "Write storage tests",
        "status": "planned",
    }


class StorageTest(unittest.TestCase):
    def test_writes_each_entity_to_its_canonical_markdown_path(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            repository = VaultRepository(root)
            project_path = repository.save(project())
            activity_path = repository.save(activity())

            self.assertEqual(project_path.relative_to(root).as_posix(), "projects/project-1.md")
            self.assertEqual(activity_path.relative_to(root).as_posix(), "activities/activity-1.md")
            self.assertIn("id: project-1", project_path.read_text(encoding="utf-8"))
            self.assertEqual(repository.read(project_path)["outcome"], "Persist canonical Markdown")
            self.assertEqual(list(Path(tmp).rglob(".*.tmp")), [])

    def test_rejects_escape_malformed_frontmatter_and_duplicate_ids(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repository = VaultRepository(root)
            with self.assertRaises(RepositoryError):
                repository.path_for("project", "../outside")

            malformed = root / "projects" / "broken.md"
            malformed.parent.mkdir(parents=True)
            malformed.write_text("---\nid project-1\n---\n", encoding="utf-8")
            with self.assertRaises(RepositoryError):
                repository.read(malformed)

            repository.save(project("shared-id"))
            with self.assertRaises(RepositoryError):
                repository.save(activity("shared-id"))


if __name__ == "__main__":
    unittest.main()
