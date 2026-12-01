"""Namespaced, read-only Codex capability adapter for the local Brain Core."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from .capabilities import Capability, CapabilityRegistry


class CodexAdapter:
    """Expose local status only; never alter global Codex configuration."""

    STATUS_CAPABILITY = Capability(
        id="codex.brain.status",
        provider="codex",
        source="brain_core.codex",
        auth_state="not_required",
        read_scopes=("brain.status:read",),
        write_scopes=(),
        operations=("status",),
        health="ready",
    )

    def __init__(self, vault_root: Path | str):
        self.vault_root = Path(vault_root).expanduser().resolve()
        self.registry = CapabilityRegistry((self.STATUS_CAPABILITY,))

    def capabilities(self) -> list[Capability]:
        return self.registry.capabilities()

    def read(self, capability_id: str) -> dict[str, Any]:
        self.registry.require(capability_id, "status")
        return {
            "vault": str(self.vault_root),
            "initialized": (self.vault_root / "meta" / "state.json").is_file(),
            "mode": "read_only",
        }

    def request_external_write(
        self, capability_id: str, *, actor: str, target: str, confirmation_id: str | None
    ) -> None:
        self.registry.request_external_write(
            capability_id,
            "status",
            actor=actor,
            target=target,
            confirmation_id=confirmation_id,
        )
