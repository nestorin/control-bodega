# Shipment Mixed-Pallet Planning

## Decision

Shipment planning should automatically propose a pallet composition from the requested box total and the product's active box-per-pallet protocol. The operator reviews and approves the plan before execution. A mixed pallet required by the approved plan is normal workflow; it is not an exception. A pallet quantity that deviates from the approved composition requires a reason and renewed confirmation.

This document is both the product contract and the implementation brief for the next agent. **It does not authorize commit, push, production data changes, or deployment.**

## Product rules

| Concern              | Rule                                                                                                                                                                                                                                           |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inventory unit       | Boxes are the universal stock unit. Pallets are groupings of boxes and may have different quantities.                                                                                                                                          |
| Receiving            | Record the actual box quantity for each received pallet. Do not force the supplier's pallet to match the outbound conversion table.                                                                                                            |
| Conversion           | The product conversion is the default outbound pallet size/protocol, not a claim about every pallet currently in stock.                                                                                                                        |
| Planned mixed pallet | When the requested total is not divisible by the standard pallet quantity, calculate full standard pallets plus one remainder pallet. This is expected, not an exception.                                                                      |
| Source pallets       | Whole-pallet allocations may use an existing pallet. Partial allocations subtract only the approved boxes from the source and produce a traceable outbound pallet identity. Multiple sources may contribute to a consolidated outbound pallet. |
| Deviation            | If the actual quantity/composition differs from the approved plan, stop execution. Require a reason and a new explicit user confirmation before proceeding.                                                                                    |
| Inventory            | Planning and pallet splitting/repacking must preserve total box stock. Decrement inventory only once, when shipment confirmation succeeds, using the exact boxes shipped.                                                                      |
| Traceability         | Retain source pallet IDs, contributing box quantities, product, lot, expiry, warehouse, shipment, operator, timestamps, plan version, and exception reason/approval where applicable.                                                          |

### Example

For a product whose standard is 40 boxes per pallet, a 95-box shipment proposes:

```text
Pallet 1: 40 boxes (standard)
Pallet 2: 40 boxes (standard)
Pallet 3: 15 boxes (planned mixed/remainder pallet)
Total: 95 boxes
```

The 15-box pallet is not an exception because the plan calculated and the operator approved it. If execution instead tries to ship 18 boxes in that pallet, the system must pause and request a reason plus renewed approval.

## Operator flow

1. **Program shipment:** select warehouse, product, and requested box total. Load the active conversion and eligible stock from that warehouse.
2. **Calculate proposal:** display standard full pallets and any remainder pallet. Propose eligible source-pallet allocations and show the exact boxes to be taken from each source.
3. **Review and approve:** show total boxes, conversion used, pallet count/composition, source pallet IDs, and expected remaining boxes on any partially used source pallet. Require an explicit approval before execution.
4. **Execute with scans:** guide the operator through the planned pallet/source scans. For partial or consolidated pallets, capture actual boxes from each source and generate a new outbound pallet identity only when the composition is complete and approved.
5. **Handle drift:** if a scan, source balance, or entered quantity invalidates the approved allocation, pause. Present planned versus actual values, collect a reason, and ask for explicit reapproval. Never silently rewrite the plan.
6. **Confirm shipment:** backend revalidates the approved plan, warehouse access, source balances, product/lot constraints, exact requested total, and idempotency. Then atomically records outbound movements and updates stock once.
7. **Review evidence:** show the approved plan, actual scanned composition, any approved deviations, and source-to-outbound pallet lineage in shipment detail/evidence.

## Approval and exception semantics

- Approval binds to a specific plan revision: warehouse, product, requested boxes, conversion value/version, proposed outbound pallet quantities, and source allocations.
- Any change to a bound field invalidates prior approval and requires review again.
- Expected remainder pallets are labeled as **planned mixed pallets**, with no exception reason required.
- A deviation is not just “a total that is not divisible by the standard.” It is an actual allocation that differs from the approved plan (for example, wrong remainder quantity, extra/missing boxes, or unapproved source substitution).
- For deviation approval, persist operator identity, timestamp, reason, old plan, revised plan, and explicit confirmation. Do not accept a blank reason.
- Cancellation/abandonment must safely release reservations and restore source-pallet quantities; retries must not duplicate a split or movement.

## Implementation requirements for the agent

### First inspect, then implement

1. Read repository guidance and the shipment domain, especially the existing local shipment partial-pallet work and its tests. The working tree may contain unrelated modifications: **do not revert, format, stage, or include unrelated changes**. Do not assume local code is deployed.
2. Map the current shipment lifecycle, conversion source, inventory projection/movements, pallet model, callable authorization, idempotency, and evidence views before editing.
3. Reuse and extend existing split/reservation mechanisms where sound. Do not create a parallel shipment flow or mutate stock in both split and shipment confirmation.
4. If the active product conversion is missing or ambiguous, fail closed with an actionable message; do not guess a pallet size.

### Functional acceptance criteria

- Given standard 40 and requested 95, proposal is 40 + 40 + 15, totaling exactly 95.
- Given requested 80, proposal is 40 + 40 with no mixed pallet or exception prompt.
- Given available source pallets of 30, 30, and 50 boxes, a 95-box plan may allocate boxes across sources only if the resulting outbound pallets match the approved composition and every source remains nonnegative.
- A partial source keeps its remainder and identity; the outbound pallet gets a unique identity and references all source pallets and contributed quantities.
- A consolidated outbound pallet may draw from multiple sources. Its product/lot/expiry/warehouse compatibility must be validated; incompatible lots or warehouses cannot be silently mixed.
- A deviation from the approved plan is blocked until a non-empty reason and explicit reapproval are recorded.
- Concurrent shipments cannot reserve or consume the same source boxes beyond availability.
- Planning, approval, retries, and cancellation do not create duplicate inventory movements or double-decrement stock.
- Shipment completion is rejected if requested boxes do not equal the approved/actual outbound composition.
- Server-side authorization and invariants are enforced in callable/backend code; UI checks alone are insufficient.
- Shipment detail/evidence exposes planned versus actual quantities, approvals/exceptions, source lineage, and the final box movement.

### Required tests

Cover at minimum: exact multiples; nonzero remainder; request below one standard pallet; actual source pallet smaller/larger than standard; one source split; multi-source consolidation; source insufficiency; wrong warehouse; incompatible lot/expiry; deviation without reason; deviation canceled; deviation reapproved; concurrent reservation race; duplicate retry/idempotency; cancellation rollback; exact one-time inventory decrement; and legacy shipment behavior.

Run the repository's relevant lint, typecheck, unit/backend tests, and shipment emulator integration test if configured. Report any unavailable emulator or gate as unavailable; do not claim it passed. Do not use production for test data.

## Master prompt for the implementation agent

```text
You are implementing the shipment mixed-pallet planning workflow in /Users/mac/control-bodega. Treat docs/SHIPMENT_MIXED_PALLET_PLANNING.md as the approved product contract.

Goal
Implement semi-automatic shipment planning and execution: compute standard full pallets plus a remainder/mixed pallet from requested boxes and the product conversion; require operator approval of the exact plan; support taking boxes from one or multiple source pallets; require reason plus renewed explicit approval for any deviation; preserve box inventory and pallet lineage.

Non-negotiable domain rules
- Boxes are the universal inventory unit. Receiving preserves actual boxes per pallet; do not normalize inbound pallets to conversion.
- The conversion is the outbound standard. A remainder pallet anticipated by the plan is normal, not an exception.
- Example: standard 40, request 95 => planned outbound quantities 40, 40, 15. Request 80 => 40, 40.
- A partial source pallet retains its remaining boxes and identity. Create a unique outbound pallet identity for extracted/repacked boxes, with traceability to every source and contributed quantity.
- Multi-source consolidation is allowed only when product/lot/expiry/warehouse compatibility rules pass. Never combine incompatible stock silently.
- If actual execution differs from the approved plan, block, show planned-versus-actual composition, require a non-empty reason and explicit reapproval, and persist who/when/why plus both plan revisions.
- Only successful shipment confirmation creates the outbound inventory movement/decrements stock, exactly once, for the confirmed boxes. Split/reservation/replanning must not independently decrement inventory.
- Backend/callable validation is authoritative. Enforce authorization, warehouse scope, nonnegative source balances, requested total equality, concurrency safety, and idempotency server-side.

Working method
1. Inspect the current repository state and relevant shipment implementation, including uncommitted partial-pallet work. Preserve all unrelated working-tree changes; do not revert, stage, format, commit, push, deploy, or mutate production data.
2. Map the existing lifecycle and identify the authoritative source of conversion, stock, pallet status, authorization, reservation, cancellation, and evidence. Reuse sound mechanisms; avoid duplicate flows and duplicate stock mutations.
3. Implement the smallest coherent vertical slice across UI, domain serialization, backend/callables, security, and tests. Fail closed if conversion or stock facts are missing/ambiguous.
4. Add/update tests for every acceptance criterion in the product contract, including multi-source, expected remainder vs true deviation, reapproval, concurrency/idempotency, rollback, and one-time inventory decrement.
5. Run relevant checks and report exact commands/results. Emulator tests must target a non-production project. If unavailable, state that explicitly.
6. Finish with a concise report: behavior implemented, files changed, test evidence, known gaps, and confirmation that no commit/push/deploy/production mutation was performed.

Do not reinterpret planned remainder as an exception. Do not silently approve a deviation. Do not invent conversion values, lot compatibility, or warehouse behavior; inspect existing domain rules and flag any unresolved product decision before coding that portion.
```

## Open questions to resolve from existing domain rules

- Which conversion record/version is authoritative at shipment planning time, and should a later conversion change invalidate an already-approved shipment?
- Can an outbound mixed pallet contain boxes from different lots or expiry dates? Default to **no** unless the existing traceability model explicitly supports per-box/multi-lot composition.
- Does “pallet quantity” in shipment confirmation mean physical outbound pallet count or only a grouping of requested boxes? Keep this consistent across scanner, QR identity, evidence, and reports.
- What lifecycle state should a residual source pallet have when its remaining quantity is zero? It must not remain selectable as available stock.
