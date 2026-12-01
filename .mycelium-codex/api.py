"""Loopback-only Brain Core API with typed, fail-closed command results.

The project deliberately has no web framework dependency yet.  ``serve`` uses
the Python standard library and binds only to 127.0.0.1; the command contract
is framework-neutral so a FastAPI transport can wrap the same ``BrainApi``
without changing the application service.
"""

from __future__ import annotations

import json
import secrets
import uuid
from datetime import date
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Mapping

from brain_core.domain import CycleDetectedError, ValidationError
from brain_core.services import BrainService, RevisionConflictError
from brain_core.storage import RepositoryError


class BrainApi:
    """Transport-neutral command boundary for a single local Brain Core."""

    def __init__(self, vault_root: Path | str, index_path: Path | str):
        self.service = BrainService(vault_root, index_path)
        self._nonces: set[str] = set()

    def create_session(self) -> dict[str, Any]:
        nonce = secrets.token_urlsafe(32)
        self._nonces.add(nonce)
        return self._success({"nonce": nonce})

    def save_record(self, record: Mapping[str, Any], *, nonce: str | None, if_match: str | None) -> dict[str, Any]:
        if nonce not in self._nonces:
            return self._error("VALIDATION_FAILED", "A valid API session nonce is required", {"nonce": "invalid"})
        if not isinstance(if_match, str) or not if_match:
            return self._error("REVISION_CONFLICT", "If-Match revision is required", {"ifMatch": "required"})
        try:
            result = self.service.save_record(record, if_match)
        except RevisionConflictError as exc:
            return self._error("REVISION_CONFLICT", str(exc), {"ifMatch": "conflict"})
        except CycleDetectedError as exc:
            return self._error("CYCLE_DETECTED", str(exc), {})
        except (RepositoryError, ValidationError) as exc:
            return self._error("VALIDATION_FAILED", str(exc), {})
        except OSError as exc:
            return self._error("WRITE_FAILED", str(exc), {})
        return self._success(result["data"], result["revision"])

    def health(self) -> dict[str, Any]:
        stale = self.service.index.is_stale() if self.service.index is not None else True
        return self._success({"index": "stale" if stale else "ready"})

    def dashboard_snapshot(self, current_date: date | None = None) -> dict[str, Any]:
        """Read the source-backed dashboard projection without a session nonce."""
        try:
            result = self.service.dashboard_snapshot(current_date)
        except (RepositoryError, ValueError) as exc:
            return self._error("INDEX_STALE", str(exc), {})
        except OSError as exc:
            return self._error("WRITE_FAILED", str(exc), {})
        return self._success(result["data"], result["revision"])

    @staticmethod
    def _success(data: Any, revision: str | None = None) -> dict[str, Any]:
        result: dict[str, Any] = {"data": data, "correlationId": str(uuid.uuid4())}
        if revision is not None:
            result["revision"] = revision
        return result

    @staticmethod
    def _error(code: str, message: str, field_errors: Mapping[str, str]) -> dict[str, Any]:
        return {
            "code": code,
            "message": message,
            "fieldErrors": dict(field_errors),
            "correlationId": str(uuid.uuid4()),
        }


def serve(vault_root: Path | str, index_path: Path | str, port: int = 8765) -> ThreadingHTTPServer:
    """Create a loopback-only HTTP server; callers own its serving lifecycle."""
    api = BrainApi(vault_root, index_path)

    class Handler(BaseHTTPRequestHandler):
        def _send(self, payload: dict[str, Any], status: HTTPStatus = HTTPStatus.OK) -> None:
            encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

        def do_GET(self) -> None:  # noqa: N802
            if self.path == "/health":
                self._send(api.health())
                return
            if self.path == "/snapshot":
                result = api.dashboard_snapshot()
                self._send(result, HTTPStatus.SERVICE_UNAVAILABLE if result.get("code") == "INDEX_STALE" else HTTPStatus.OK)
                return
            self._send(api._error("VALIDATION_FAILED", "route not found", {}), HTTPStatus.NOT_FOUND)

        def do_POST(self) -> None:  # noqa: N802
            if self.path == "/session":
                self._send(api.create_session())
                return
            if self.path != "/records":
                self._send(api._error("VALIDATION_FAILED", "route not found", {}), HTTPStatus.NOT_FOUND)
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                record = json.loads(self.rfile.read(length))
            except (ValueError, json.JSONDecodeError):
                self._send(api._error("VALIDATION_FAILED", "request body must be JSON", {}), HTTPStatus.BAD_REQUEST)
                return
            result = api.save_record(
                record,
                nonce=self.headers.get("X-Brain-Session"),
                if_match=self.headers.get("If-Match"),
            )
            self._send(result, HTTPStatus.CONFLICT if result.get("code") == "REVISION_CONFLICT" else HTTPStatus.OK)

        def log_message(self, _format: str, *_args: Any) -> None:
            return

    return ThreadingHTTPServer(("127.0.0.1", port), Handler)
