#!/usr/bin/env python3
"""Run the emulator-backed confirm_shipment concurrency stress test.

This is a thin wrapper around the canonical JavaScript emulator harness. The
integration fixture, Auth/App Check setup, Firestore assertions, and teardown
all live in the Vitest test; this wrapper must not call the callable directly.
"""

from __future__ import annotations

import os
import shlex
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_ITERATIONS = 20
TEST_NAME = "serializes distinct confirmation operations without duplicate inventory effects"


def read_iterations() -> int:
    raw = os.environ.get("LABELING_STRESS_ITERATIONS", str(DEFAULT_ITERATIONS))
    try:
        iterations = int(raw)
    except ValueError as exc:
        raise SystemExit(f"LABELING_STRESS_ITERATIONS must be an integer, got {raw!r}") from exc
    if iterations < 1:
        raise SystemExit("LABELING_STRESS_ITERATIONS must be greater than zero")
    return iterations


def main() -> int:
    iterations = read_iterations()
    command = [
        "pnpm",
        "vitest",
        "run",
        "--config",
        "vitest.shipment.integration.config.ts",
        "-t",
        TEST_NAME,
        "--repeats",
        str(iterations),
    ]
    env = os.environ.copy()
    env["LABELING_INTEGRATION_VITEST_COMMAND"] = shlex.join(command)
    env.setdefault("LABELING_INTEGRATION_PROJECT_ID", "demo-exepa-dev")
    env.setdefault("LABELING_INTEGRATION_REGION", "us-central1")

    timestamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    log_path = Path(
        env.get("LABELING_STRESS_LOG_FILE", f"/tmp/stress_confirm_shipment_{timestamp}.log")
    )
    log_path.parent.mkdir(parents=True, exist_ok=True)

    print(f"Running {iterations} repetitions of confirm_shipment concurrency stress")
    print(f"Command: {shlex.join(command)}")
    print(f"Raw log: {log_path}")

    with log_path.open("w", encoding="utf-8") as log:
        process = subprocess.Popen(
            ["node", "scripts/labeling-integration-emulator.mjs"],
            cwd=REPO_ROOT,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
        )
        assert process.stdout is not None
        for line in process.stdout:
            print(line, end="")
            log.write(line)
        exit_code = process.wait()

    if exit_code != 0:
        print(f"NO-GO: emulator stress exited with code {exit_code}", file=sys.stderr)
        return exit_code or 1

    print("PASS: emulator stress completed; inspect the raw log for the target test result.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
