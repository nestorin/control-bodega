#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

test -f .mycelium-codex/tools/brain.py
test -d .agents/skills
python3 .mycelium-codex/tools/brain.py init
python3 .mycelium-codex/tools/brain.py status
echo "Mycelium Codex slice is ready in this repository."
echo 'Use /skills, then invoke $mycelium-journal, $mycelium-capture, $mycelium-patterns, or $mycelium-status.'
echo 'No global ~/.claude, ~/.codex, MCP, or plugin configuration was modified.'
