"""Truthful capability discovery and audit records for optional connectors."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Iterable
from uuid import uuid4


@dataclass(frozen=True)
class Capability:
    """A declared provider operation, including provenance and scope."""

    id: str
    provider: str
    source: str
    auth_state: str
    read_scopes: tuple[str, ...]
    write_scopes: tuple[str, ...]
    operations: tuple[str, ...]
    health: str


class UnsupportedCapability(ValueError):
    """Raised when a capability cannot honestly perform a requested operation."""

    def __init__(self, message: str, capability: Capability | None = None):
        super().__init__(message)
        self.capability = capability

    def to_payload(self) -> dict[str, str]:
        capability = self.capability
        return {
            "code": "UNSUPPORTED_CAPABILITY",
            "message": str(self),
            "provider": capability.provider if capability else "unknown",
            "source": capability.source if capability else "capability registry",
        }


class CapabilityRegistry:
    """Registry that reports absence and records intent without simulating writes."""

    def __init__(self, capabilities: Iterable[Capability] = ()):
        self._capabilities: dict[str, Capability] = {}
        self.audit_records: list[dict[str, str]] = []
        for capability in capabilities:
            self.register(capability)

    def register(self, capability: Capability) -> None:
        if capability.id in self._capabilities:
            raise ValueError(f"capability already registered: {capability.id}")
        self._capabilities[capability.id] = capability

    def capabilities(self) -> list[Capability]:
        return [self._capabilities[key] for key in sorted(self._capabilities)]

    def require(self, capability_id: str, operation: str) -> Capability:
        capability = self._capabilities.get(capability_id)
        if capability is None:
            raise UnsupportedCapability(f"capability is unavailable: {capability_id}")
        if capability.health != "ready" or capability.auth_state not in {"ready", "not_required"}:
            raise UnsupportedCapability(f"capability is unavailable: {capability_id}", capability)
        if operation not in capability.operations:
            raise UnsupportedCapability(f"operation is unsupported: {operation}", capability)
        return capability

    def request_external_write(
        self,
        capability_id: str,
        operation: str,
        *,
        actor: str,
        target: str,
        confirmation_id: str | None,
    ) -> None:
        """Audit rejected write intent; this slice never invokes external providers."""
        capability = self.require(capability_id, operation)
        if not capability.write_scopes:
            raise UnsupportedCapability("capability has no write scope", capability)
        result = "rejected_unconfirmed" if not confirmation_id else "rejected_read_only_slice"
        self.audit_records.append(
            {
                "actor": actor,
                "target": target,
                "provider": capability.provider,
                "scope": ",".join(capability.write_scopes),
                "operation": operation,
                "result": result,
                "correlationId": str(uuid4()),
            }
        )
        if not confirmation_id:
            raise UnsupportedCapability("external writes require explicit confirmation", capability)
        raise UnsupportedCapability("external writes are unavailable in this read-only slice", capability)
