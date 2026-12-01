"""Disposable SQLite projection rebuilt solely from canonical Markdown records."""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import tempfile
from pathlib import Path
from typing import Any

from .storage import VaultRepository


SCHEMA_VERSION = "2"


class SqliteIndex:
    """Builds a deterministic read model without becoming a second source of truth."""

    def __init__(self, database_path: Path | str):
        self.path = Path(database_path).expanduser().resolve()

    def rebuild(self, repository: VaultRepository) -> dict[str, Any]:
        """Atomically replace this index with a complete projection of Markdown source."""
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        descriptor, temporary_name = tempfile.mkstemp(prefix=f".{self.path.name}.", suffix=".tmp", dir=self.path.parent)
        os.close(descriptor)
        temporary = Path(temporary_name)
        try:
            connection = self._connect(temporary)
            try:
                self._create_schema(connection)
                records, errors = repository.scan()
                self._populate(connection, repository, records, errors)
                connection.commit()
            finally:
                connection.close()
            os.chmod(temporary, 0o600)
            os.replace(temporary, self.path)
        finally:
            try:
                temporary.unlink()
            except FileNotFoundError:
                pass
        return self.snapshot()

    def mark_stale(self, reason: str) -> None:
        """Preserve valid Markdown while recording that its disposable projection needs rebuild."""
        if not self.path.exists():
            return
        with self._connect(self.path) as connection:
            connection.execute(
                "INSERT INTO metadata(key, value) VALUES('stale_reason', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (reason,),
            )
            connection.commit()

    def is_stale(self) -> bool:
        if not self.path.exists():
            return True
        with self._connect(self.path) as connection:
            row = connection.execute("SELECT value FROM metadata WHERE key = 'stale_reason'").fetchone()
        return row is not None

    def snapshot(self) -> dict[str, Any]:
        """Return deterministic source-derived data suitable for health and rebuild checks."""
        if not self.path.exists():
            raise FileNotFoundError(f"SQLite index does not exist: {self.path}")
        with self._connect(self.path) as connection:
            metadata = dict(connection.execute("SELECT key, value FROM metadata ORDER BY key"))
            records = {
                row["id"]: {
                    "type": row["type"],
                    "path": row["path"],
                    "checksum": row["checksum"],
                    "updated_at": row["updated_at"],
                    "json": json.loads(row["json"]),
                }
                for row in connection.execute(
                    "SELECT id, type, path, checksum, updated_at, json FROM records ORDER BY id"
                )
            }
            counts = {
                record_type: count
                for record_type, count in connection.execute(
                    "SELECT type, COUNT(*) FROM records GROUP BY type ORDER BY type"
                )
            }
            for record_type in ("project", "activity", "dependency"):
                counts.setdefault(record_type, 0)
            errors = [
                {"path": row["path"], "error_class": row["error_class"], "message": row["message"]}
                for row in connection.execute(
                    "SELECT path, error_class, message FROM index_errors ORDER BY path, message"
                )
            ]
        metadata.pop("last_rebuild_at", None)
        metadata.pop("stale_reason", None)
        return {"metadata": metadata, "counts": counts, "records": records, "index_errors": errors}

    def _connect(self, path: Path) -> sqlite3.Connection:
        connection = sqlite3.connect(path)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        return connection

    def _create_schema(self, connection: sqlite3.Connection) -> None:
        connection.executescript(
            """
            CREATE TABLE metadata (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE records (
                id TEXT PRIMARY KEY,
                type TEXT NOT NULL,
                path TEXT NOT NULL UNIQUE,
                checksum TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                json TEXT NOT NULL
            );
            CREATE TABLE projects (
                id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
                status TEXT NOT NULL,
                priority TEXT NOT NULL,
                deadline TEXT,
                next_review_at TEXT NOT NULL
            );
            CREATE TABLE activities (
                id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
                project_id TEXT NOT NULL REFERENCES projects(id),
                status TEXT NOT NULL,
                completion_signal TEXT
            );
            CREATE TABLE dependencies (
                id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
                project_id TEXT NOT NULL REFERENCES projects(id),
                source_id TEXT NOT NULL,
                target_id TEXT NOT NULL,
                kind TEXT NOT NULL
            );
            CREATE TABLE capabilities (
                id TEXT PRIMARY KEY,
                provider TEXT NOT NULL,
                auth_state TEXT NOT NULL,
                read_scopes TEXT NOT NULL,
                write_scopes TEXT NOT NULL,
                health TEXT NOT NULL
            );
            CREATE TABLE index_errors (
                path TEXT NOT NULL,
                error_class TEXT NOT NULL,
                message TEXT NOT NULL
            );
            """
        )
        connection.executemany(
            "INSERT INTO metadata(key, value) VALUES(?, ?)",
            [("schema_version", SCHEMA_VERSION), ("last_rebuild_at", "source-derived")],
        )

    def _populate(
        self,
        connection: sqlite3.Connection,
        repository: VaultRepository,
        records: list[dict[str, Any]],
        errors: list[tuple[Path, str]],
    ) -> None:
        for record in sorted(records, key=lambda item: (self._insert_order(item["type"]), item["id"])):
            record_path = repository.path_for(record["type"], record["id"])
            relative_path = record_path.relative_to(repository.root).as_posix()
            encoded = json.dumps(record, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
            checksum = hashlib.sha256(encoded.encode("utf-8")).hexdigest()
            connection.execute(
                "INSERT INTO records(id, type, path, checksum, updated_at, json) VALUES(?, ?, ?, ?, ?, ?)",
                (record["id"], record["type"], relative_path, checksum, record["updated_at"], encoded),
            )
            if record["type"] == "project":
                connection.execute(
                    "INSERT INTO projects(id, status, priority, deadline, next_review_at) VALUES(?, ?, ?, ?, ?)",
                    (record["id"], record["status"], record["priority"], record.get("deadline"), record["next_review_at"]),
                )
            elif record["type"] == "activity":
                connection.execute(
                    "INSERT INTO activities(id, project_id, status, completion_signal) VALUES(?, ?, ?, ?)",
                    (record["id"], record["project_id"], record["status"], self._completion_signal(record)),
                )
            elif record["type"] == "dependency":
                connection.execute(
                    "INSERT INTO dependencies(id, project_id, source_id, target_id, kind) VALUES(?, ?, ?, ?, ?)",
                    (record["id"], record["project_id"], record["source_id"], record["target_id"], record["kind"]),
                )
        for path, message in errors:
            connection.execute(
                "INSERT INTO index_errors(path, error_class, message) VALUES(?, ?, ?)",
                (path.relative_to(repository.root).as_posix(), "MALFORMED_MARKDOWN", message),
            )

    @staticmethod
    def _insert_order(record_type: str) -> int:
        return {"project": 0, "activity": 1, "dependency": 2}.get(record_type, 99)

    @staticmethod
    def _completion_signal(record: dict[str, Any]) -> str | None:
        evidence = record.get("evidence", [])
        if evidence:
            return "evidence"
        if record.get("status") == "completed":
            return "confirmed"
        return None
