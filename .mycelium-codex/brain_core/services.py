"""Application services shared by the loopback API and compatibility CLI."""

from __future__ import annotations

import hashlib
import json
from datetime import date
from pathlib import Path
from typing import Any, Mapping

from .domain import activity_is_ready
from .index import SqliteIndex
from .storage import RepositoryError, VaultRepository


class RevisionConflictError(ValueError):
    """Raised when a write does not name the current source revision."""


def revision_for(record: Mapping[str, Any]) -> str:
    """Return the stable revision used for optimistic concurrency checks."""
    encoded = json.dumps(record, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


class BrainService:
    """Coordinates canonical Markdown writes and the disposable projection."""

    def __init__(self, vault_root: Path | str, index_path: Path | str | None = None):
        self.repository = VaultRepository(vault_root)
        self.index = SqliteIndex(index_path) if index_path is not None else None

    def save_record(self, record: Mapping[str, Any], if_match: str) -> dict[str, Any]:
        """Validate an optimistic write before atomically replacing Markdown."""
        if not isinstance(record, Mapping):
            raise RepositoryError("record must be an object")
        record_type = record.get("type")
        record_id = record.get("id")
        if not isinstance(record_type, str) or not isinstance(record_id, str):
            raise RepositoryError("record must include string type and id")

        path = self.repository.path_for(record_type, record_id)
        snapshot_revision = self.dashboard_snapshot()["revision"] if self.index is not None else None
        if path.exists():
            current = self.repository.read(path)
            if if_match not in {revision_for(current), snapshot_revision}:
                raise RevisionConflictError("If-Match does not match the current record revision")
        elif if_match not in {"*", snapshot_revision}:
            raise RevisionConflictError("If-Match must be * when creating a record")

        path = self.repository.save(record)
        persisted = self.repository.read(path)
        if self.index is not None:
            try:
                self.index.rebuild(self.repository)
            except (OSError, ValueError) as exc:
                self.index.mark_stale(str(exc))
        return {"data": persisted, "revision": revision_for(persisted)}

    def read_record(self, entity_type: str, record_id: str) -> dict[str, Any]:
        path = self.repository.path_for(entity_type, record_id)
        if not path.exists():
            raise RepositoryError("record not found")
        record = self.repository.read(path)
        return {"data": record, "revision": revision_for(record)}

    def dashboard_snapshot(self, current_date: date | None = None) -> dict[str, Any]:
        """Return a typed dashboard projection derived from canonical Markdown.

        The SQLite index is rebuilt before a read so it remains a disposable
        projection rather than a second source of truth.  Calendar,
        automation, and capability domains have no canonical source in this
        slice, so they are explicitly represented as empty collections.
        """
        if self.index is None:
            raise RepositoryError("dashboard queries require a configured SQLite index")
        self.index.rebuild(self.repository)
        projection = self.index.snapshot()
        source_error_count = len(projection["index_errors"])
        records = [] if source_error_count else [entry["json"] for _, entry in sorted(projection["records"].items())]
        projects = sorted((record for record in records if record["type"] == "project"), key=lambda item: item["id"])
        activities = sorted((record for record in records if record["type"] == "activity"), key=lambda item: item["id"])
        dependencies = sorted((record for record in records if record["type"] == "dependency"), key=lambda item: item["id"])

        activity_payloads = [
            {
                "id": activity["id"],
                "projectId": activity["project_id"],
                "title": activity["title"],
                "status": self._activity_status(activity, activities, dependencies),
                **({"deadline": activity["deadline"]} if activity.get("deadline") else {}),
                **({"evidence": activity["evidence"]} if activity["evidence"] else {}),
            }
            for activity in activities
        ]
        snapshot = {
            "health": {
                "index": "stale" if self.index.is_stale() or source_error_count else "ready",
                "sourceErrorCount": source_error_count,
            },
            "projects": [
                {
                    "id": project["id"],
                    "name": project.get("name", project["outcome"]),
                    "owner": project["owner"],
                    "status": project["status"],
                    "priority": project["priority"],
                    **({"deadline": project["deadline"]} if project.get("deadline") else {}),
                    "nextReviewAt": project["next_review_at"],
                    "outcome": project["outcome"],
                }
                for project in projects
            ],
            "activities": activity_payloads,
            "dependencies": [
                {
                    "id": dependency["id"],
                    "sourceId": dependency["source_id"],
                    "targetId": dependency["target_id"],
                    "kind": "blocking" if dependency["kind"] == "blocks" else "related",
                }
                for dependency in dependencies
            ],
            "metrics": self._metrics(projects, activity_payloads, current_date or date.today()),
            "calendarItems": [],
            "automations": [],
            "capabilities": [],
        }
        return {"data": snapshot, "revision": revision_for(snapshot)}

    @staticmethod
    def _activity_status(
        activity: Mapping[str, Any], activities: list[Mapping[str, Any]], dependencies: list[Mapping[str, Any]]
    ) -> str:
        status = str(activity["status"])
        if status in {"planned", "ready", "blocked"}:
            status = "ready" if activity_is_ready(str(activity["id"]), activities, dependencies) else "blocked"
        return status.replace("_", "-")

    @staticmethod
    def _metrics(
        projects: list[Mapping[str, Any]], activities: list[Mapping[str, Any]], current_date: date
    ) -> dict[str, int]:
        return {
            "activeProjects": sum(project["status"] == "active" for project in projects),
            "readyActivities": sum(activity["status"] == "ready" for activity in activities),
            "blockedActivities": sum(activity["status"] == "blocked" for activity in activities),
            "overdueActivities": sum(
                BrainService._is_overdue(activity, current_date) for activity in activities
            ),
            "completedActivities": sum(activity["status"] == "completed" for activity in activities),
            "cancelledActivities": sum(activity["status"] == "cancelled" for activity in activities),
        }

    @staticmethod
    def _is_overdue(activity: Mapping[str, Any], current_date: date) -> bool:
        deadline = activity.get("deadline")
        if not isinstance(deadline, str) or activity["status"] in {"completed", "cancelled"}:
            return False
        try:
            return date.fromisoformat(deadline) < current_date
        except ValueError:
            return False
