import sys
import tempfile
import unittest
from pathlib import Path


CORE_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(CORE_ROOT))

from brain_core.capabilities import Capability, CapabilityRegistry, UnsupportedCapability  # noqa: E402
from brain_core.codex import CodexAdapter  # noqa: E402


class CapabilityRegistryTest(unittest.TestCase):
    def test_unavailable_operation_exposes_provenance_without_fabricating_results(self):
        registry = CapabilityRegistry()
        registry.register(
            Capability(
                id="calendar.write",
                provider="calendar",
                source="fixture connector catalog",
                auth_state="missing",
                read_scopes=(),
                write_scopes=("calendar.write",),
                operations=("create_event",),
                health="unavailable",
            )
        )

        with self.assertRaises(UnsupportedCapability) as raised:
            registry.require("calendar.write", "create_event")
        payload = raised.exception.to_payload()
        self.assertEqual(payload["code"], "UNSUPPORTED_CAPABILITY")
        self.assertEqual(payload["provider"], "calendar")
        self.assertEqual(payload["source"], "fixture connector catalog")
        self.assertEqual(registry.audit_records, [])

    def test_rejected_unconfirmed_external_write_creates_an_honest_audit_record(self):
        registry = CapabilityRegistry()
        registry.register(
            Capability(
                id="connector.write",
                provider="fixture",
                source="test registry",
                auth_state="ready",
                read_scopes=(),
                write_scopes=("fixture.write",),
                operations=("write",),
                health="ready",
            )
        )

        with self.assertRaises(UnsupportedCapability):
            registry.request_external_write("connector.write", "write", actor="ada", target="item-1", confirmation_id=None)
        self.assertEqual(len(registry.audit_records), 1)
        audit = registry.audit_records[0]
        self.assertEqual(audit["result"], "rejected_unconfirmed")
        self.assertEqual(audit["actor"], "ada")
        self.assertEqual(audit["provider"], "fixture")
        self.assertTrue(audit["correlationId"])

    def test_codex_adapter_stays_namespaced_and_read_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            adapter = CodexAdapter(Path(tmp) / "vault")
            capabilities = adapter.capabilities()
            self.assertTrue(capabilities)
            self.assertTrue(all(item.id.startswith("codex.") for item in capabilities))
            self.assertTrue(all(not item.write_scopes for item in capabilities))
            status = adapter.read("codex.brain.status")
            self.assertFalse(status["initialized"])
            with self.assertRaises(UnsupportedCapability):
                adapter.request_external_write("codex.brain.status", actor="ada", target="vault", confirmation_id="approved")


if __name__ == "__main__":
    unittest.main()
