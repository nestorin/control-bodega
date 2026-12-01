import sys
import tempfile
import unittest
from pathlib import Path


CORE_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(CORE_ROOT))

from brain_core.index import SqliteIndex  # noqa: E402
from brain_core.storage import VaultRepository  # noqa: E402


def project():
    return {
        "id": "project-1",
        "type": "project",
        "outcome": "Rebuild without data loss",
        "owner": "Ada",
        "status": "active",
        "priority": "high",
        "activities": [],
        "dependencies": [],
        "calendar_items": [],
        "metrics": {},
        "next_review_at": "2026-12-01T00:00:00+00:00",
    }


def activity():
    return {
        "id": "activity-1",
        "type": "activity",
        "project_id": "project-1",
        "title": "Build the projection",
        "status": "ready",
    }


def dependency():
    return {
        "id": "edge-1",
        "type": "dependency",
        "project_id": "project-1",
        "source_id": "activity-1",
        "target_id": "activity-2",
        "kind": "related",
    }


class IndexTest(unittest.TestCase):
    def test_delete_and_rebuild_produces_equivalent_source_derived_projection(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            repository = VaultRepository(root / "vault")
            repository.save(project())
            repository.save(activity())
            repository.save(dependency())
            database = root / "index.sqlite3"

            index = SqliteIndex(database)
            first = index.rebuild(repository)
            self.assertEqual(first["metadata"]["schema_version"], "2")
            self.assertEqual(first["counts"], {"project": 1, "activity": 1, "dependency": 1})
            self.assertEqual(first["index_errors"], [])
            self.assertTrue(database.exists())

            database.unlink()
            rebuilt = SqliteIndex(database).rebuild(repository)
            self.assertEqual(rebuilt, first)

    def test_checksums_change_and_rebuild_clears_stale_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            repository = VaultRepository(root / "vault")
            repository.save(project())
            database = root / "index.sqlite3"
            index = SqliteIndex(database)
            before = index.rebuild(repository)
            before_checksum = before["records"]["project-1"]["checksum"]

            changed = project()
            changed["outcome"] = "A different canonical outcome"
            repository.save(changed)
            index.mark_stale("projection refresh failed")
            self.assertTrue(index.is_stale())

            after = index.rebuild(repository)
            self.assertFalse(index.is_stale())
            self.assertNotEqual(after["records"]["project-1"]["checksum"], before_checksum)

    def test_malformed_markdown_is_reported_as_an_index_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            repository = VaultRepository(root / "vault")
            repository.save(project())
            malformed = repository.root / "activities" / "broken.md"
            malformed.parent.mkdir(exist_ok=True)
            malformed.write_text("---\nnot frontmatter\n---\n", encoding="utf-8")

            snapshot = SqliteIndex(root / "index.sqlite3").rebuild(repository)
            self.assertEqual(snapshot["counts"], {"project": 1, "activity": 0, "dependency": 0})
            self.assertEqual(len(snapshot["index_errors"]), 1)
            self.assertIn("malformed frontmatter", snapshot["index_errors"][0]["message"])


if __name__ == "__main__":
    unittest.main()
