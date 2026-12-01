"""Atomic, path-contained Markdown persistence for canonical Brain Core data."""

from __future__ import annotations

import json
import os
import re
import tempfile
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from .domain import (
    ValidationError,
    validate_activity,
    validate_dependency,
    validate_dependency_graph,
    validate_project,
)


ENTITY_DIRECTORIES = {
    "project": "projects",
    "activity": "activities",
    "dependency": "dependencies",
}
SAFE_IDENTIFIER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


class RepositoryError(ValueError):
    """Raised when a vault read or write would be malformed or unsafe."""


def _plain_scalar(value: str) -> str:
    if "\n" in value or "\r" in value:
        raise RepositoryError("frontmatter scalar values must be single-line")
    if value and not value.startswith(("#", "-", "{", "[", "\"", "'")) and ": " not in value:
        return value
    return json.dumps(value, ensure_ascii=False)


def _serialize_value(value: Any) -> str:
    if isinstance(value, str):
        return _plain_scalar(value)
    if isinstance(value, (list, dict, bool, int, float)) or value is None:
        return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    raise RepositoryError(f"unsupported frontmatter value: {type(value).__name__}")


def _parse_value(value: str) -> Any:
    value = value.strip()
    if value.startswith(("{", "[", "\"")) or value in {"true", "false", "null"} or re.fullmatch(r"-?\d+(?:\.\d+)?", value):
        try:
            return json.loads(value)
        except json.JSONDecodeError as exc:
            raise RepositoryError("malformed JSON frontmatter value") from exc
    return value


class VaultRepository:
    """Stores validated records in canonical entity directories under one vault."""

    def __init__(self, root: Path | str):
        self.root = Path(root).expanduser().resolve()

    def initialize(self) -> None:
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        for directory in ENTITY_DIRECTORIES.values():
            (self.root / directory).mkdir(mode=0o700, exist_ok=True)

    def path_for(self, entity_type: str, record_id: str) -> Path:
        directory = ENTITY_DIRECTORIES.get(entity_type)
        if directory is None:
            raise RepositoryError(f"unsupported entity type: {entity_type}")
        if not isinstance(record_id, str) or not SAFE_IDENTIFIER.fullmatch(record_id):
            raise RepositoryError("record id is not safe for a canonical filename")
        return self._inside(self.root / directory / f"{record_id}.md")

    def _inside(self, path: Path) -> Path:
        candidate = path.resolve()
        try:
            candidate.relative_to(self.root)
        except ValueError as exc:
            raise RepositoryError("resolved path escapes the configured vault") from exc
        return candidate

    def save(self, record: Mapping[str, Any]) -> Path:
        normalized = self._validate(record)
        self.initialize()
        destination = self.path_for(normalized["type"], normalized["id"])
        existing = self.find_by_id(normalized["id"])
        if existing and existing[0] != destination:
            raise RepositoryError(f"duplicate record id: {normalized['id']}")
        if normalized["type"] == "dependency":
            all_dependencies = [
                item for item in self.records() if item.get("type") == "dependency" and item.get("id") != normalized["id"]
            ]
            validate_dependency_graph(all_dependencies + [normalized])
        self._atomic_write(destination, self._markdown(normalized))
        return destination

    def _validate(self, record: Mapping[str, Any]) -> dict[str, Any]:
        record_type = record.get("type") if isinstance(record, Mapping) else None
        try:
            if record_type == "project":
                return validate_project(record)
            if record_type == "activity":
                return validate_activity(record)
            if record_type == "dependency":
                return validate_dependency(record)
        except ValidationError as exc:
            raise RepositoryError(str(exc)) from exc
        raise RepositoryError("record type must be project, activity, or dependency")

    def _markdown(self, record: Mapping[str, Any]) -> str:
        ordered = ["id", "type", "updated_at"] + sorted(key for key in record if key not in {"id", "type", "updated_at"})
        lines = ["---"]
        lines.extend(f"{key}: {_serialize_value(record[key])}" for key in ordered)
        lines.extend(["---", "", f"# {record['type'].title()}: {record['id']}", ""])
        return "\n".join(lines)

    def _atomic_write(self, destination: Path, content: str) -> None:
        destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        destination = self._inside(destination)
        descriptor, temporary_name = tempfile.mkstemp(prefix=f".{destination.name}.", suffix=".tmp", dir=destination.parent)
        try:
            os.fchmod(descriptor, 0o600)
            with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
                handle.write(content)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary_name, destination)
            os.chmod(destination, 0o600)
        finally:
            try:
                os.unlink(temporary_name)
            except FileNotFoundError:
                pass

    def read(self, path: Path | str) -> dict[str, Any]:
        candidate = self._inside(Path(path))
        if candidate.suffix != ".md" or not candidate.is_file():
            raise RepositoryError("record path must be an existing Markdown file")
        try:
            text = candidate.read_text(encoding="utf-8")
        except OSError as exc:
            raise RepositoryError(f"unable to read record: {exc}") from exc
        if not text.startswith("---\n"):
            raise RepositoryError("frontmatter must start with ---")
        end = text.find("\n---\n", 4)
        if end < 0:
            raise RepositoryError("frontmatter closing delimiter missing")
        values: dict[str, Any] = {}
        for line in text[4:end].splitlines():
            if ":" not in line:
                raise RepositoryError("malformed frontmatter line")
            key, value = line.split(":", 1)
            key = key.strip()
            if not key or key in values:
                raise RepositoryError("malformed or duplicate frontmatter key")
            values[key] = _parse_value(value)
        return self._validate(values)

    def paths(self) -> list[Path]:
        paths: list[Path] = []
        for directory in ENTITY_DIRECTORIES.values():
            path = self.root / directory
            if path.exists():
                paths.extend(sorted(path.glob("*.md")))
        return paths

    def records(self) -> list[dict[str, Any]]:
        return [self.read(path) for path in self.paths()]

    def scan(self) -> tuple[list[dict[str, Any]], list[tuple[Path, str]]]:
        records: list[dict[str, Any]] = []
        errors: list[tuple[Path, str]] = []
        for path in self.paths():
            try:
                records.append(self.read(path))
            except RepositoryError as exc:
                errors.append((path, str(exc)))
        return records, errors

    def find_by_id(self, record_id: str) -> list[Path]:
        return [path for path in self.paths() if path.stem == record_id]
