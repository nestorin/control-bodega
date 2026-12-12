#!/usr/bin/env bash
# Reproducible Python test runner for the Firebase Functions suite.
#
# SOURCE OF TRUTH: functions/requirements.txt. The pins are never edited here and
# never edited by this script: it only installs what that file declares.
#
# MECHANISM: the repo-local virtualenv `functions/venv`, exactly the mechanism the
# CI already uses (.github/workflows/ci-cd.yml):
#     python -m venv functions/venv
#     functions/venv/bin/python -m pip install -r functions/requirements.txt
#
# WHY: the machine's global `python3` can be an EXTERNALLY MANAGED interpreter
# (PEP 668, e.g. Homebrew Python), where pip refuses to install the pinned
# google-cloud-firestore, so `python3 -m pytest` silently runs against a
# different SDK than the one the repository pins. This runner makes the pinned
# environment reproducible regardless of the global interpreter, and it fails
# loudly if the pin is not the one actually installed.
#
# USAGE:
#     scripts/functions-pytest.sh                          # whole suite
#     scripts/functions-pytest.sh functions/test_labeling.py
#     scripts/functions-pytest.sh --bootstrap-only         # provision + pin check only
#
# OVERRIDES:
#     FUNCTIONS_VENV_PYTHON   interpreter used to create the venv when missing
#                             (default: python3.11, the version CI uses; falls
#                             back to python3)
set -euo pipefail

BOOTSTRAP_ONLY=0
if [ "${1:-}" = "--bootstrap-only" ]; then
  BOOTSTRAP_ONLY=1
  shift
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VENV="$ROOT/functions/venv"
PY="$VENV/bin/python"
REQUIREMENTS="$ROOT/functions/requirements.txt"

if [ ! -x "$PY" ]; then
  CREATOR="${FUNCTIONS_VENV_PYTHON:-}"
  if [ -z "$CREATOR" ]; then
    if command -v python3.11 >/dev/null 2>&1; then
      CREATOR="python3.11"
    else
      CREATOR="python3"
    fi
  fi
  echo "[functions-pytest] creating virtualenv with $CREATOR ($($CREATOR -V 2>&1))" >&2
  "$CREATOR" -m venv "$VENV"
fi

echo "[functions-pytest] syncing runtime deps from functions/requirements.txt" >&2
"$PY" -m pip install --disable-pip-version-check --quiet -r "$REQUIREMENTS"

echo "[functions-pytest] verifying the pinned google-cloud-firestore version" >&2
"$PY" - <<'PYCHECK'
import sys
from importlib.metadata import version

pin = None
with open("functions/requirements.txt", encoding="utf-8") as fh:
    for line in fh:
        line = line.strip()
        if line.lower().startswith("google-cloud-firestore=="):
            pin = line.split("==", 1)[1].strip()
            break

installed = version("google-cloud-firestore")
print(f"[functions-pytest] google-cloud-firestore: pin={pin} installed={installed} ({sys.executable})")
if pin is None:
    sys.exit("[functions-pytest] google-cloud-firestore is not pinned in functions/requirements.txt")
if installed != pin:
    sys.exit(f"[functions-pytest] pin mismatch: expected {pin}, found {installed}")
PYCHECK

if [ "$BOOTSTRAP_ONLY" -eq 1 ]; then
  echo "[functions-pytest] bootstrap complete: virtualenv ready and pin verified"
  exit 0
fi

if ! "$PY" -c "import pytest" >/dev/null 2>&1; then
  echo "[functions-pytest] installing pytest (test tool, not a runtime dependency)" >&2
  "$PY" -m pip install --disable-pip-version-check --quiet "pytest==9.2.0"
fi

exec "$PY" -m pytest "$@"
