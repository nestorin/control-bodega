#!/usr/bin/env python3
"""Codex lifecycle hooks: initialize and report the project-local vault."""

from __future__ import annotations

import json
import sys

from brain import init_vault, status, vault_root


def main() -> int:
    if len(sys.argv) != 2 or sys.argv[1] not in {"SessionStart", "SessionEnd"}:
        print("unsupported lifecycle event", file=sys.stderr)
        return 2
    try:
        root = vault_root()
        result = init_vault(root) if sys.argv[1] == "SessionStart" else status(root)
        print(json.dumps({"mycelium_event": sys.argv[1], **result}, sort_keys=True))
        return 0
    except (OSError, ValueError) as exc:
        print(f"mycelium hook failed closed: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
