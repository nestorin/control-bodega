#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DESTINATION="$(mktemp -d "${TMPDIR:-/tmp}/mycelium-bootstrap-test.XXXXXX")"
cleanup() { rm -rf "$DESTINATION"; }
trap cleanup EXIT

bash "$ROOT/.mycelium-codex/scripts/bootstrap-vault.sh" "$DESTINATION/vault" >/tmp/mycelium-bootstrap-test.out
bash "$ROOT/.mycelium-codex/scripts/bootstrap-vault.sh" "$DESTINATION/vault" >/tmp/mycelium-bootstrap-test-second.out
for directory in 00-inbox 01-journal 02-projects 03-knowledge 04-content; do
  test -d "$DESTINATION/vault/$directory"
done
test -f "$DESTINATION/vault/.mycelium/AGENTS.md"
test -f "$DESTINATION/vault/.mycelium-codex/tools/brain.py"
test -f "$DESTINATION/vault/.agents/skills/mycelium-journal/SKILL.md"
git -C "$DESTINATION/vault" rev-parse --show-toplevel >/dev/null
test ! -e "$DESTINATION/vault/CLAUDE.md"
test ! -d "$DESTINATION/vault/.mycelium-codex/vendor"
python3 "$DESTINATION/vault/.mycelium-codex/tools/brain.py" status >/dev/null
grep -q 'No global Codex/Claude config' /tmp/mycelium-bootstrap-test.out
test "$(grep -c '^# mycelium managed ignore rules$' "$DESTINATION/vault/.gitignore")" -eq 1
echo 'bootstrap contract test: ok'
