#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
python3 -m unittest discover -s .mycelium-codex/tests -v
python3 .mycelium-codex/tools/brain.py status
python3 .mycelium-codex/tools/hooks.py SessionStart >/dev/null
python3 .mycelium-codex/tools/hooks.py SessionEnd >/dev/null
codex --cd "$ROOT" --strict-config --help >/dev/null
git diff --check
