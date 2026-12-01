"""Validated domain records and dependency graph rules for Brain Core."""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from copy import deepcopy
from datetime import datetime, timezone
from typing import Any


PROJECT_STATUSES = frozenset({"planned", "active", "paused", "archived", "completed"})
ACTIVITY_STATUSES = frozenset(
    {"planned", "ready", "in_progress", "blocked", "completed", "cancelled"}
)
DEPENDENCY_KINDS = frozenset({"blocks", "related"})


class ValidationError(ValueError):
    """Raised when a local command does not satisfy the Brain Core contract."""


class CycleDetectedError(ValidationError):
    """Raised before a blocking dependency cycle can reach canonical storage."""


def utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def _require_text(record: Mapping[str, Any], field: str) -> str:
    value = record.get(field)
    if not isinstance(value, str) or not value.strip():
        raise ValidationError(f"{field} must be a non-empty string")
    return value.strip()


def _record_base(record: Mapping[str, Any], expected_type: str) -> dict[str, Any]:
    if not isinstance(record, Mapping):
        raise ValidationError("record must be an object")
    result = deepcopy(dict(record))
    if result.get("type") != expected_type:
        raise ValidationError(f"type must be {expected_type}")
    result["id"] = _require_text(result, "id")
    result["updated_at"] = result.get("updated_at") or utc_now()
    if not isinstance(result["updated_at"], str):
        raise ValidationError("updated_at must be a string")
    return result


def _list_of_text(value: Any, field: str) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list) or any(not isinstance(item, str) or not item.strip() for item in value):
        raise ValidationError(f"{field} must be a list of non-empty strings")
    return list(value)


def validate_project(record: Mapping[str, Any]) -> dict[str, Any]:
    """Return a normalized project ficha or reject an unsafe state transition."""
    result = _record_base(record, "project")
    result["outcome"] = _require_text(result, "outcome")
    result["owner"] = _require_text(result, "owner")
    status = _require_text(result, "status")
    if status not in PROJECT_STATUSES:
        raise ValidationError(f"unsupported project status: {status}")
    result["status"] = status
    result["priority"] = _require_text(result, "priority")
    for field in ("activities", "dependencies", "calendar_items"):
        result[field] = _list_of_text(result.get(field), field)
    metrics = result.get("metrics", {})
    if not isinstance(metrics, Mapping):
        raise ValidationError("metrics must be an object")
    result["metrics"] = deepcopy(dict(metrics))
    if not isinstance(result.get("next_review_at"), str) or not result["next_review_at"].strip():
        raise ValidationError("next_review_at must be a non-empty string")
    result["evidence"] = _list_of_text(result.get("evidence"), "evidence")
    confirmed = result.get("completion_confirmation", False)
    if not isinstance(confirmed, bool):
        raise ValidationError("completion_confirmation must be a boolean")
    result["completion_confirmation"] = confirmed
    if status == "completed" and not (result["evidence"] or confirmed):
        raise ValidationError("completed projects require evidence or explicit confirmation")
    return result


def validate_activity(record: Mapping[str, Any]) -> dict[str, Any]:
    """Return a normalized activity, preserving its evidence and project link."""
    result = _record_base(record, "activity")
    result["project_id"] = _require_text(result, "project_id")
    result["title"] = _require_text(result, "title")
    status = _require_text(result, "status")
    if status not in ACTIVITY_STATUSES:
        raise ValidationError(f"unsupported activity status: {status}")
    result["status"] = status
    result["evidence"] = _list_of_text(result.get("evidence"), "evidence")
    return result


def validate_dependency(record: Mapping[str, Any]) -> dict[str, Any]:
    """Return a normalized dependency edge; self-blocking edges are invalid."""
    result = _record_base(record, "dependency")
    result["project_id"] = _require_text(result, "project_id")
    result["source_id"] = _require_text(result, "source_id")
    result["target_id"] = _require_text(result, "target_id")
    kind = _require_text(result, "kind")
    if kind not in DEPENDENCY_KINDS:
        raise ValidationError(f"unsupported dependency kind: {kind}")
    if result["source_id"] == result["target_id"] and kind == "blocks":
        raise CycleDetectedError("an activity cannot block itself")
    result["kind"] = kind
    return result


def validate_dependency_graph(dependencies: Iterable[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """Reject cycles using only blocking edges; related edges never gate execution."""
    normalized = [validate_dependency(edge) if edge.get("type") == "dependency" else _normalize_edge(edge) for edge in dependencies]
    graph: dict[str, set[str]] = {}
    for edge in normalized:
        if edge["kind"] == "blocks":
            graph.setdefault(edge["source_id"], set()).add(edge["target_id"])
            graph.setdefault(edge["target_id"], set())

    visiting: set[str] = set()
    visited: set[str] = set()

    def visit(node: str) -> None:
        if node in visiting:
            raise CycleDetectedError("blocking dependencies must form an acyclic graph")
        if node in visited:
            return
        visiting.add(node)
        for target in graph.get(node, set()):
            visit(target)
        visiting.remove(node)
        visited.add(node)

    for activity_id in graph:
        visit(activity_id)
    return normalized


def _normalize_edge(edge: Mapping[str, Any]) -> dict[str, Any]:
    if not isinstance(edge, Mapping):
        raise ValidationError("dependency must be an object")
    result = deepcopy(dict(edge))
    for field in ("id", "source_id", "target_id", "kind"):
        result[field] = _require_text(result, field)
    if result["kind"] not in DEPENDENCY_KINDS:
        raise ValidationError(f"unsupported dependency kind: {result['kind']}")
    if result["kind"] == "blocks" and result["source_id"] == result["target_id"]:
        raise CycleDetectedError("an activity cannot block itself")
    return result


def activity_is_ready(
    activity_id: str,
    activities: Iterable[Mapping[str, Any]],
    dependencies: Iterable[Mapping[str, Any]],
) -> bool:
    """Return whether a planned/ready activity has no unfinished blocking predecessors."""
    activity_states = {item.get("id"): item.get("status") for item in activities}
    if activity_states.get(activity_id) not in {"planned", "ready", "blocked"}:
        return False
    for edge in validate_dependency_graph(dependencies):
        if edge["kind"] == "blocks" and edge["target_id"] == activity_id:
            if activity_states.get(edge["source_id"]) != "completed":
                return False
    return True
