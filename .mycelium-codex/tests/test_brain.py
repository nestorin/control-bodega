import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / ".mycelium-codex" / "tools" / "brain.py"


class BrainRuntimeTest(unittest.TestCase):
    def run_brain(self, vault: Path, *args: str, check: bool = True):
        env = os.environ.copy()
        env["MYCELIUM_BRAIN_ROOT"] = str(vault)
        return subprocess.run(
            ["python3", str(SCRIPT), *args],
            env=env,
            cwd=ROOT,
            text=True,
            capture_output=True,
            check=check,
        )

    def test_init_status_and_writes(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault = Path(tmp) / "vault"
            init = json.loads(self.run_brain(vault, "init").stdout)
            self.assertTrue(init["initialized"])
            journal = json.loads(self.run_brain(vault, "journal", "--title", "Daily note", "--body", "A thought").stdout)
            capture = json.loads(self.run_brain(vault, "capture", "--title", "Idea", "--body", "A capture").stdout)
            self.assertTrue(Path(journal["path"]).is_file())
            self.assertTrue(Path(capture["path"]).is_file())
            state = json.loads(self.run_brain(vault, "status").stdout)
            self.assertEqual(state["journal_entries"], 1)
            self.assertEqual(state["captures"], 1)

    def test_patterns_detects_invalid_frontmatter(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault = Path(tmp)
            self.run_brain(vault, "init")
            (vault / "journal" / "bad.md").write_text("# no frontmatter\n", encoding="utf-8")
            result = json.loads(self.run_brain(vault, "patterns").stdout)
            self.assertIn("journal/bad.md", result["invalid"])

    def test_root_isolation_and_validation(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault = Path(tmp) / "vault"
            result = self.run_brain(vault, "journal", "--title", "", "--body", "body", check=False)
            self.assertNotEqual(result.returncode, 0)
            escaped = Path(tmp) / "outside"
            env = os.environ.copy()
            env["MYCELIUM_BRAIN_ROOT"] = str(vault / ".." / "vault")
            self.assertEqual(self.run_brain(vault, "init").returncode, 0)
            self.assertFalse(escaped.exists())

    def test_relative_override_is_rejected(self):
        env = os.environ.copy()
        env["MYCELIUM_BRAIN_ROOT"] = "relative-vault"
        result = subprocess.run(
            ["python3", str(SCRIPT), "status"],
            env=env,
            cwd=ROOT,
            text=True,
            capture_output=True,
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("must be an absolute path", result.stderr)


if __name__ == "__main__":
    unittest.main()
