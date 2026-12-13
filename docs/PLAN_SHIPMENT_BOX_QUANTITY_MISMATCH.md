# Plan: Block shipment completion when scanned boxes differ from the order

## Objective

Prevent an outbound shipment from being recorded as fully completed when the total number of boxes scanned for a product does not match the quantity ordered for that product. Keep the stock ledger tied to the boxes physically carried by the scanned pallets.

## Confirmed production case

On 2026-12-13 in **Tehuacan-2**:

- Shipment `QA-EMB-CREMA-50-4812` requested **50 boxes** of `CREMA DE MESA 225 GRS C/24 PZS S` (`CL0301`) on one pallet.
- Scanned pallet `TQR-kkgj9j8o-001` held **48 boxes**.
- The shipment nevertheless reached `COMPLETED`.
- The production inventory ledger records a **48-box RECEIPT IN** to lot `QA-CREMA-4812` and a **48-box SHIPMENT OUT**. The ending lot balance of zero is consistent with those movements.

The inventory deduction is correct for the scanned pallet. The defect is that the app represented a **48-box fulfillment as a completed 50-box order**, with no blocking mismatch or explicit partial-shipment record.

## Current contract and gap

- The system's basic quantity is **boxes**. A pallet is a grouping whose actual box count can vary.
- `ShipmentLine.quantity` is the declared **pallet count**; the backend correctly checks that `palletsScanned.length === quantity`.
- `ShipmentLine.cantidad` is currently the operator-entered commercial quantity. `unit` supplies its unit, and legacy records may omit `cantidad`.
- `confirm_shipment` resolves each scanned pallet and sums its actual `quantity` in boxes. It uses that actual sum for stock sufficiency, lot projection decrement, and the `SHIPMENT / OUT` inventory movement.
- It does **not** compare those scanned boxes with the line's requested commercial box quantity. Thus one declared/scanned pallet passes even if its box count is short or excessive.
- Existing tests cover box-based stock checks and movement quantity, but not requested-versus-scanned box equality.

Relevant implementation areas:

- `functions/shipments.py` — authoritative `confirm_shipment` transaction and movement writes.
- `functions/test_shipments.py` — backend transaction and ledger regression tests.
- `src/screens/Embarques.tsx` — scan feedback and close-shipment UX.
- `src/services/domain/shipmentLineSerialization.ts` — conversion of UI line values into Firestore fields.
- `src/services/firestore/types.ts` — shipment line contract and types.
- `src/test/components/Embarques.shipmentQuantity.test.tsx` and `src/services/domain/shipmentLineSerialization.test.ts` — frontend line serialization and UI behavior.

## Recommended policy

For an ordinary **full shipment**, require exact equality **per product line/product**:

`requested boxes == sum(actual boxes on scanned pallets)`

Do not provide a silent “continue anyway” override. On a mismatch, keep the shipment `IN_PROGRESS`, do not claim pallets, mutate lot projections, write a movement, or write a completion confirmation. Show the operator the product, requested boxes, scanned boxes, and shortage/excess, and let them correct the shipment plan or scan the physically correct pallets before retrying.

If the business needs partial fulfillment, implement it as a separate explicit workflow/state with the shipped quantity, remaining quantity, reason, and audit trail. Do not treat a partial quantity as a completed full shipment or weaken the equality rule implicitly.

## Implementation sequence

1. **Confirm the canonical requested-box field.** Trace the creation form and stored payload before coding. Keep `quantity` as the pallet count for compatibility. Use an unambiguous canonical `requestedBoxes` value (or a rigorously typed existing field) for the commercial box total. Do not compare against a value whose unit might be pieces/kg, and do not derive requested boxes from pallet count or catalog conversion.
2. **Handle legacy records explicitly.** If a shipment lacks a trustworthy requested-box total or has a non-box unit, do not infer a quantity. Fail completion with a clear recoverable message directing the operator to update the shipment through a supported path, or document and test a deliberate compatibility/migration rule before implementation.
3. **Add the backend invariant.** In `confirm_shipment`, after pallet documents are resolved and product/warehouse ownership is validated, sum actual pallet boxes per product and compare with the canonical requested boxes. Perform this check inside the existing transaction and before any write. Aggregate consistently if the same product appears on multiple lines; do not compare only the global shipment total, since one product's excess must not offset another product's shortage.
4. **Preserve stock semantics.** Continue checking availability against actual scanned boxes. On a valid completion, decrement lot projections and write `SHIPMENT / OUT` for the actual scanned box total. Never deduct the requested total when it differs from the physical scan.
5. **Add scan/close preflight UX.** Show requested and verified boxes by product as pallets are scanned. Disable or block the close action when they differ, with a concise actionable explanation. The backend remains the final authority because client state can be stale or bypassed.
6. **Keep existing protections intact.** Preserve status/idempotency, evidence, duplicate QR, already-claimed pallet, product match, warehouse scope, transaction lock, and insufficient-stock checks. No mismatch path may partially apply writes.

## Regression tests (write failing-first)

### Backend transaction tests (`functions/test_shipments.py`)

- **50 requested / 48 scanned:** reject with `failed-precondition`; shipment remains `IN_PROGRESS`; no pallet claim, lot update, inventory movement, or confirmation write.
- **48 requested / 48 scanned:** complete and write exactly one `SHIPMENT / OUT` movement of 48 boxes; decrement the lot projection by 48.
- **50 requested / 50 scanned:** complete and write 50 boxes out.
- **Multiple pallets for one product:** compare the sum of pallet box counts with the requested line total.
- **Multiple products:** validate independently per product; a surplus on one line cannot mask a shortage on another.
- **Insufficient stock:** still reject even when requested and scanned totals match; no transaction writes.
- **Too many boxes scanned:** reject full completion just as for a shortage.
- **Legacy/missing or ambiguous box quantity:** assert the chosen explicit compatibility behavior; never silently fall back to declared pallet count.
- Retain coverage for duplicate scans, missing/wrong-product/wrong-warehouse pallets, and idempotent confirmation.

### Frontend tests

- Serialization persists the canonical requested box quantity separately from declared pallet count.
- Scan totals update by product using actual pallet box counts.
- A 50-versus-48 mismatch is visible and cannot be submitted as a full shipment; the operator sees both totals and the difference.
- Correcting the plan/scans to exact equality enables completion; backend rejection remains presented as an actionable error.
- Legacy records without a trustworthy box total show the documented recovery message rather than an invented value.

## Acceptance criteria

- The production reproduction (50 requested, pallet holds 48) cannot become `COMPLETED` as a full shipment.
- A mismatch causes zero writes to shipment status, pallet claims, lot projections, inventory movements, and confirmation/audit completion records.
- Exact matches complete and inventory movement quantities equal the actual scanned pallet box totals.
- Inventory availability is evaluated in boxes for the selected warehouse only.
- The UI communicates requested, scanned, and difference values per product before the operator attempts completion.
- Existing idempotency, access, evidence, and stock protections remain covered and pass.
- No production documents are mutated or deleted to implement or test this fix.

## Verification and rollout

1. Implement failing-first backend and frontend regression tests, then make them pass.
2. Run the repository's canonical checks from `package.json` and the Functions test command documented by project setup; do not report checks as passed unless actually run. Include a transaction-level test proving no writes on mismatch.
3. Exercise the 50/48 case and an exact-match case in the Firestore emulator or another approved non-production environment.
4. Review the changed payload contract and legacy behavior before deployment. Deploy the backend callable and frontend together if the new field/UI contract requires both; run CI and the project's normal release gates first.
5. After deployment, perform a fresh QA cycle with a new test shipment, then read the exact inventory movement and lot balance. Verify mismatch rejection creates no `OUT` movement and exact-match completion deducts the scanned boxes.

## Out of scope

- Correcting or deleting the already-completed production QA shipment or its records.
- Changing how the existing 48-box inventory movement is calculated; that movement matches the scanned pallet.
- Implementing partial shipments in this fix. If required, design that as its own audited workflow.

## Handoff

Start with the backend invariant and regression test. Do not fix only the button/UI: `confirm_shipment` is the authoritative state transition and must reject mismatched full shipments atomically.
