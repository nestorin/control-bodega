#!/usr/bin/env python3
"""Scan the tracked source for ACTUAL secret values.

The previous gate grepped for the WORDS "api_key", "secret", "password" or
"token". That flags harmless identifiers (`SecretParam`, `tokens = re.findall(...)`,
`getattr(req.auth, "token", None)`) and therefore fails on correct code, so it
never protected anything.

This scanner looks for the VALUES themselves: private key blocks, service
account material and high-entropy literals assigned to a secret-looking name.
Environment reads, placeholders and test fixtures are not secrets and are
excluded on purpose.

Exit code 0 means clean, 1 means at least one finding.
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

# Files that only carry documentation or generated artifacts.
SKIP_SUFFIXES = {
    ".lock",
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".gif",
    ".ico",
    ".pdf",
    ".zip",
    ".gz",
    ".woff",
    ".woff2",
    ".ttf",
}
SKIP_NAMES = {"package-lock.json", "pnpm-lock.yaml", "SECRETS.md"}
SKIP_DIRS = {"node_modules", "dist", "build", ".git", "venv", "__pycache__", ".next"}

# A literal that is read from the environment is not a secret in the code.
ENV_MARKERS = (
    "process.env",
    "import.meta.env",
    "os.environ",
    "os.getenv",
    "getenv(",
    "SecretParam",
    "Param(",
    "secret.value",
    "value(",
    "secrets.",
    "secret_manager",
    "get_secret",
)

# Names that commonly hold a secret. The VALUE decides, not the name.
SECRET_NAME = re.compile(
    r"(?i)\b(api[_-]?key|apikey|secret|secret[_-]?key|password|passwd|pwd|"
    r"token|auth[_-]?token|access[_-]?token|refresh[_-]?token|private[_-]?key|"
    r"client[_-]?secret|credentials)\b"
)

# A literal secret value: a quoted string with no spaces and enough entropy.
LITERAL = re.compile(
    r"""(?ix)
    (?P<name>[A-Za-z_][A-Za-z0-9_.\-]{0,40})
    \s*[:=]\s*
    (?P<quote>["'])
    (?P<value>[^"'\s]{16,})
    (?P=quote)
    """
)

# Values that are obviously references, not secrets.
PLACEHOLDERS = (
    "example",
    "placeholder",
    "changeme",
    "your-",
    "your_",
    "xxxx",
    "test",
    "dummy",
    "fake",
    "mock",
    "sample",
    "localhost",
    "todo",
    "none",
    "null",
    "undefined",
)

# High-confidence secret shapes, wherever they appear.
SIGNATURES = (
    (re.compile(r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----"), "private key block"),
    (re.compile(r'"private_key"\s*:\s*"[^"]{40,}"'), "service account private key"),
    (re.compile(r'"type"\s*:\s*"service_account"'), "service account json"),
    (re.compile(r"\bAIza[0-9A-Za-z_\-]{30,}\b"), "google api key"),
    (re.compile(r"\bgh[pousr]_[0-9A-Za-z]{30,}\b"), "github token"),
    (re.compile(r"\bsk-[A-Za-z0-9]{20,}\b"), "api secret key"),
    (re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b"), "slack token"),
    (re.compile(r"\bAKIA[0-9A-Z]{16}\b"), "aws access key id"),
    (re.compile(r"\bya29\.[0-9A-Za-z_\-]{20,}\b"), "google oauth token"),
    (re.compile(r"\bglpat-[0-9A-Za-z_\-]{20,}\b"), "gitlab token"),
)

# Shapes that are identifiers, paths or references, never secret material.
SAFE_SHAPE = re.compile(
    r"^(?:"
    r"\$\{[^}]*\}|"                      # template literal
    r"<[^>]*>|"                          # placeholder
    r"\{\{[^}]*\}\}|"                    # template
    r"%[A-Za-z0-9_]+%|"                  # printf placeholder
    r"[A-Z][A-Z0-9_]{3,}|"               # ENV VAR NAME
    r"[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+|"  # kebab-case / snake_case identifier
    r"[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+|"  # dotted identifier
    r"[A-Za-z0-9_]+\([^)]*\)|"           # function call
    r")$"
)


def looks_like_secret(value: str) -> bool:
    """True when a literal carries the mixed shape of generated key material."""
    if len(value) < 16:
        return False
    if value.isalpha() and (value.islower() or value.isupper()):
        return False  # a plain word
    if value.isdigit():
        return False
    classes = sum(
        (
            bool(re.search(r"[a-z]", value)),
            bool(re.search(r"[A-Z]", value)),
            bool(re.search(r"\d", value)),
            bool(re.search(r"[^A-Za-z0-9]", value)),
        )
    )
    return classes >= 2


def tracked_files(root: Path) -> list[Path]:
    result = subprocess.run(
        ["git", "ls-files", "-z"],
        cwd=root,
        capture_output=True,
        text=True,
        check=True,
    )
    paths: list[Path] = []
    for entry in result.stdout.split("\0"):
        if not entry:
            continue
        path = root / entry
        if path.name in SKIP_NAMES:
            continue
        if path.suffix.lower() in SKIP_SUFFIXES:
            continue
        if any(part in SKIP_DIRS for part in path.parts):
            continue
        paths.append(path)
    return paths


def scan_text(path: Path, text: str) -> list[str]:
    findings: list[str] = []
    for pattern, label in SIGNATURES:
        for match in pattern.finditer(text):
            line = text.count("\n", 0, match.start()) + 1
            findings.append(f"{path}:{line}: {label}")
    for match in LITERAL.finditer(text):
        name = match.group("name")
        value = match.group("value")
        if not SECRET_NAME.search(name):
            continue
        if any(marker in value for marker in ENV_MARKERS):
            continue
        if any(marker in match.group(0) for marker in ENV_MARKERS):
            continue
        lowered = value.lower()
        if any(marker in lowered for marker in PLACEHOLDERS):
            continue
        if SAFE_SHAPE.match(value):
            continue
        if not looks_like_secret(value):
            continue
        line = text.count("\n", 0, match.start()) + 1
        findings.append(f"{path}:{line}: literal value assigned to {name!r}")
    return findings


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    findings: list[str] = []
    scanned = 0
    for path in tracked_files(root):
        try:
            text = path.read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue
        scanned += 1
        findings.extend(scan_text(path.relative_to(root), text))

    if findings:
        print("❌ Potential secrets found in code:")
        for finding in findings:
            print(f"  - {finding}")
        return 1
    print(f"✅ No secrets found in {scanned} tracked files")
    return 0


if __name__ == "__main__":
    sys.exit(main())
