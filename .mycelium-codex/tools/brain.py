#!/usr/bin/env python3
"""Small deterministic project-local brain runtime for Codex skills."""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

CORE_ROOT = Path(__file__).resolve().parents[1]
if str(CORE_ROOT) not in sys.path:
    sys.path.insert(0, str(CORE_ROOT))

from brain_core.services import BrainService

NAME_RE = re.compile(r"[^a-z0-9]+")
REQUIRED = ("type", "created_at", "source", "status")


def repo_root() -> Path:
    return Path(__file__).resolve().parents[2]


def vault_root() -> Path:
    raw = os.environ.get("MYCELIUM_BRAIN_ROOT")
    if raw:
        configured = Path(raw).expanduser()
        if not configured.is_absolute():
            raise ValueError("MYCELIUM_BRAIN_ROOT must be an absolute path")
        root = configured
    else:
        root = repo_root() / ".mycelium"
    root = root.resolve()
    return root


def slug(value: str) -> str:
    result = NAME_RE.sub("-", value.strip().lower()).strip("-")
    if not result:
        raise ValueError("title must contain at least one alphanumeric character")
    return result[:80]


def now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def atomic_write(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, path)
    finally:
        try:
            os.unlink(tmp_name)
        except FileNotFoundError:
            pass


def ensure_inside(root: Path, path: Path) -> Path:
    candidate = path.resolve()
    try:
        candidate.relative_to(root)
    except ValueError as exc:
        raise ValueError("resolved path escapes the configured vault") from exc
    return candidate


def init_vault(root: Path) -> dict[str, object]:
    for name in ("journal", "captures", "patterns", "meta"):
        (root / name).mkdir(parents=True, exist_ok=True)
    state = root / "meta" / "state.json"
    if not state.exists():
        atomic_write(state, json.dumps({"schema": 1, "created_at": now()}, indent=2) + "\n")
    return status(root)


def status(root: Path) -> dict[str, object]:
    files = [path for path in root.rglob("*.md") if path.name != "AGENTS.md"] if root.exists() else []
    return {
        "vault": str(root),
        "initialized": (root / "meta" / "state.json").is_file(),
        "markdown_files": len(files),
        "journal_entries": len(list((root / "journal").glob("*.md"))) if root.exists() else 0,
        "captures": len(list((root / "captures").glob("*.md"))) if root.exists() else 0,
        "patterns": len(list((root / "patterns").glob("*.md"))) if root.exists() else 0,
    }


def frontmatter(meta: dict[str, str], body: str) -> str:
    missing = [key for key in REQUIRED if not meta.get(key)]
    if missing:
        raise ValueError(f"missing required frontmatter: {', '.join(missing)}")
    lines = ["---"] + [f"{key}: {meta[key]}" for key in REQUIRED] + ["---", "", body.rstrip(), ""]
    return "\n".join(lines)


def write_entry(root: Path, kind: str, title: str, body: str, source: str) -> Path:
    if not body.strip():
        raise ValueError("body must not be empty")
    root = root.resolve()
    init_vault(root)
    filename = f"{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-{slug(title)}.md"
    directory = "captures" if kind == "capture" else kind
    destination = ensure_inside(root, root / directory / filename)
    meta = {"type": kind, "created_at": now(), "source": source, "status": "active"}
    atomic_write(destination, frontmatter(meta, f"# {title.strip()}\n\n{body}"))
    return destination


def parse_frontmatter(path: Path) -> dict[str, str]:
    text = path.read_text(encoding="utf-8")
    if not text.startswith("---\n"):
        raise ValueError(f"{path}: frontmatter must start with ---")
    try:
        end = text.index("\n---\n", 4)
    except ValueError as exc:
        raise ValueError(f"{path}: frontmatter closing delimiter missing") from exc
    values: dict[str, str] = {}
    for line in text[4:end].splitlines():
        if ":" not in line:
            raise ValueError(f"{path}: malformed frontmatter line")
        key, value = line.split(":", 1)
        values[key.strip()] = value.strip()
    missing = [key for key in REQUIRED if not values.get(key)]
    if missing:
        raise ValueError(f"{path}: missing required frontmatter: {', '.join(missing)}")
    return values


def patterns(root: Path) -> dict[str, object]:
    counts: dict[str, int] = {}
    invalid: list[str] = []
    for path in sorted(root.rglob("*.md")) if root.exists() else []:
        if path.name == "AGENTS.md":
            continue
        try:
            kind = parse_frontmatter(path).get("type", "unknown")
            counts[kind] = counts.get(kind, 0) + 1
        except ValueError:
            invalid.append(str(path.relative_to(root)))
    return {"vault": str(root), "by_type": counts, "invalid": invalid}


def parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="mycelium-brain")
    sub = p.add_subparsers(dest="command", required=True)
    sub.add_parser("init")
    sub.add_parser("status")
    sub.add_parser("patterns")
    for name in ("journal", "capture"):
        command = sub.add_parser(name)
        command.add_argument("--title", required=True)
        command.add_argument("--body", required=True)
        command.add_argument("--source", default="codex")
    record_save = sub.add_parser("record-save")
    record_save.add_argument("--record-json", required=True)
    record_save.add_argument("--if-match", default="*")
    return p


def main(argv: list[str] | None = None) -> int:
    args = parser().parse_args(argv)
    try:
        root = vault_root()
        if args.command == "init":
            result = init_vault(root)
        elif args.command == "status":
            result = status(root)
        elif args.command == "patterns":
            result = patterns(root)
        elif args.command == "record-save":
            record = json.loads(args.record_json)
            saved = BrainService(root, root / "meta" / "brain-index.sqlite3").save_record(record, args.if_match)
            result = {**saved, "correlationId": "cli-local"}
        else:
            result = {"path": str(write_entry(root, args.command, args.title, args.body, args.source))}
        print(json.dumps(result, ensure_ascii=False, sort_keys=True))
        return 0
    except (OSError, ValueError) as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
