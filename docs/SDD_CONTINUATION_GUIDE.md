# SDD Continuation Guide — Control Bodega v1.4

## Purpose

This document is the handoff for the next agent continuing the Control Bodega v1.4 work. It defines the SDD workflow, the current repository state, the active labeling/returns scope, the known blockers, and the evidence required before accepting any change.

The next agent must treat the repository and backend as the source of truth. Conversation summaries are context only; verify every claim against the current tree, tests, Git history, and emulator output.

## Repository and artifact context

- **Actual Git root:** `/Users/mac/control-bodega`
- **Application:** React + TypeScript + Vite frontend; Firebase Auth, Firestore, Storage and Python 3.11 Functions backend.
- **Package manager:** `pnpm` is used by the existing scripts, although `package.json` scripts call both `pnpm` and `npm`.
- **SDD configuration:** `openspec/config.yaml` exists and declares `strict_tdd: true`, Vitest, Playwright, typecheck, lint and coverage gates.
- **Important configuration mismatch:** `openspec/config.yaml` still points `root` to an older `/Users/mac/Documents/...` path. Use the actual Git root above for all commands and report this mismatch; do not silently rewrite it without an explicit task.
- **Existing planning reference:** `sdd.md` is the prior audit plan. It is a plan, not proof that all listed items are complete.
- **Primary domain design:** `docs/SDD_MODULO_ETIQUETADO.md`.
- **Existing scanner plan:** `docs/PLAN_CAMBIO_ESCANER_ETIQUETADO.mp`.
- **Existing implementation prompt:** `docs/MASTER_PROMPT_IMPLEMENTACION_ESCANER_ETIQUETADO.md`.

## Non-negotiable safety rules

1. Preserve all current work. Never run `git reset --hard`, `git clean`, broad checkout, or global formatter against the current tree.
2. Do not overwrite changes from another agent. Inspect `git status`, `git diff --stat`, and the relevant diff before editing.
3. Do not deploy or write production data as part of local verification. Use Firebase Emulator first.
4. Do not claim a production PASS until the exact CI/CD run, Firebase Hosting release and Chrome behavior are verified.
5. Do not change Firestore security rules to make a test pass. Fix the query/authorization contract instead.
6. Keep the backend authoritative: critical mutations go through callables/HTTP functions, not direct client writes.
7. Preserve warehouse isolation, RBAC, idempotency, immutable ledgers, server timestamps and audit trails.
8. Every mutation must be safe for retry, conflict-aware and atomic.
9. If a blocker or bug is found, record it with evidence and create a master prompt for the next implementation agent. Do not hide a failure behind a warning.
10. Never add `Co-Authored-By` or AI attribution to commits.

## Current Git checkpoint and worktree

At handoff, `main`/`origin/main` includes:

- `f2f8a55 feat(labeling): add resolve discrepancy operation and roles`
- `4f0ecab feat(inventory): persist filter state in URL for reload resilience`
- `ee7aa05 fix(labeling): enable pilot UI from active warehouse`
- `295c888 fix(labeling): honor active warehouse feature flag`
- `65bc232 fix(ui): prevent Firestore draft on 'Nuevo embarque' - wait for user confirmation`
- `af6a8e6 fix(ui): prevent negative shipment quantities and improve camera error handling`

The worktree is intentionally **not clean**. It contains approximately 30 modified/untracked paths, including:

- `functions/labeling.py`, `functions/main.py`, `functions/test_labeling.py`
- `src/App.tsx`
- `src/components/labeling/{BatchForm,DiscrepancyDialog,PalletCapture}.tsx`
- `src/context/{LabelingBatchContext,LabelingCatalogContext}.tsx` and tests
- `src/hooks/useLabelingBatch.ts`, `useLabelingBatchCallables.ts`, `useLabelingCatalog.ts`, `useLabelingQRScanner.ts`
- `src/screens/{ConciliarEtiquetado,EntregarEtiquetado,EscanearQR,LotesCaducidades,NuevaEtiquetado}.tsx`
- scanner, labeling, shipment and import regression tests
- untracked scanner planning documents and `src/test/components/labeling/`

Inventory filter persistence is already committed in `4f0ecab`; verify it rather than reimplementing it.

## What Hermes was working on

Hermes was implementing and validating the returns/merma and discrepancy workflow, while also continuing the modular QR/labeling scanner integration. The intended scope is:

- shortage/return reason catalog and UI picker;
- `registerReturn` and discrepancy creation;
- lot projection and inventory adjustment semantics;
- discrepancy approval/resolution (`resolveDiscrepancy` and roles);
- `ConciliarEtiquetado` UI and hooks;
- output pallet source allocation and traceability;
- ledger/projection/idempotency contracts;
- QR scanner modes and reusable pallet capture;
- regression and integration tests.

The canonical business invariants are in `docs/SDD_MODULO_ETIQUETADO.md`: receipt history is immutable, `product + lot + expiry` is an indivisible `trackingKey`, quantities are conserved, only authorized reconciliation publishes `worked/labeled`, and all mutations are server-authoritative and idempotent.

## Known evidence and previous failures

The Hermes log recorded these concrete failures during prior validation:

- `src/screens/ConciliarEtiquetado.tsx`: `evidenceRefs` was missing from the inferred hook type.
- `src/screens/EntregarEtiquetado.tsx`: `availablePallets` was referenced without being defined.
- `oxfmt --check`: formatting issues in `src/components/labeling/DiscrepancyDialog.tsx` and `src/context/LabelingBatchContext.tsx`.

These are evidence to re-check, not assumptions that they remain unresolved. Run typecheck and formatter against the current tree before editing.

## SDD lifecycle to follow

Use the configured **OpenSpec** store unless the orchestrator explicitly changes the store. Do not create a second planning system.

### 0. Preflight

```bash
cd /Users/mac/control-bodega
git status --short
git diff --stat
cat openspec/config.yaml
```

Confirm `strict_tdd: true`, the actual repository root, current branch, and the existing uncommitted work. If the artifact root mismatch blocks native SDD commands, report it and use the concrete files under `/Users/mac/control-bodega/openspec` only after the orchestrator resolves the path policy.

### 1. Init / context

- Detect the stack and test capabilities.
- Preserve the existing `.atl/skill-registry.md`.
- Cache the project context and testing capabilities.
- Do not create a duplicate `openspec/` tree.

### 2. Explore

Map the current code and runtime behavior before proposing changes. Read only the files relevant to the chosen slice, but for broad mapping delegate exploration. Read:

- `docs/SDD_MODULO_ETIQUETADO.md`
- `docs/PLAN_CAMBIO_ESCANER_ETIQUETADO.mp`
- `functions/labeling.py`, `functions/main.py`, `functions/test_labeling.py`
- `src/types/labeling.ts`
- `src/context/LabelingBatchContext.tsx`
- `src/hooks/useLabelingBatch.ts`, `useLabelingBatchCallables.ts`
- `src/screens/ConciliarEtiquetado.tsx`, `EntregarEtiquetado.tsx`, `RecibirEtiquetado.tsx`, `NuevaEtiquetado.tsx`, `EscanearQR.tsx`
- relevant Firestore rules/indexes and tests

Record the current callable names, collection names, state transitions, role guards, idempotency fields and test gaps.

### 3. Proposal / spec / design

For a non-trivial slice, create proposal, scenarios and design before code. Requirements must be testable and explicitly state non-goals. The design must define:

- data model and immutable fields;
- callable input/output and error contracts;
- transaction/idempotency/concurrency behavior;
- warehouse/RBAC rules;
- UI states and recoverable errors;
- rollback boundary;
- emulator and runtime evidence.

### 4. Tasks

Create small tasks with explicit files, RED test first, GREEN implementation, focused command, runtime harness and rollback boundary. Include the exact workload forecast lines required by `sdd-tasks`:

```text
Decision needed before apply: Yes|No
Chained PRs recommended: Yes|No
Chain strategy: stacked-to-main|feature-branch-chain|size-exception|pending
400-line budget risk: Low|Medium|High
```

The current uncommitted labeling/scanner scope is well above a single 400-line slice. Split it into independently verifiable work units rather than mixing discrepancy backend, UI, scanner and unrelated fixes.

### 5. Apply (strict TDD)

Strict TDD is active. For each task:

1. Write a failing RED test for the specific acceptance scenario.
2. Implement the smallest GREEN change.
3. Refactor without changing behavior.
4. Run the focused test and record exact output.
5. Mark only the completed task in the tasks artifact.
6. Merge prior apply progress; never overwrite earlier completed tasks.

Every work unit must include focused test evidence, a real runtime/emulator harness result (or a documented reason for `N/A`) and a rollback boundary.

### 6. Verify

Verification is independent and must not fix code. It must:

- refuse to claim full PASS when any task is unchecked;
- run tests, typecheck, lint, build and required coverage;
- map every requirement/scenario to passing evidence;
- report CRITICAL/WARNING/SUGGESTION separately;
- preserve exact command, exit code and output hash evidence.

### 7. Archive / delivery

Archive only after verification is acceptable and the final state is reconciled with any later fixes. Before commit, stage only intentional reviewed paths, run the pre-commit gate, and keep unrelated work untouched. Deployment is a separate, explicitly authorized step.

## Required verification commands

Run the smallest focused command first, then the full gates as appropriate:

```bash
pnpm exec vitest run <focused-test-files>
pnpm run test:functions
pnpm run typecheck
pnpm run lint
pnpm run test:run
pnpm run test:coverage
pnpm run test:rules
pnpm run test:integration:labeling
pnpm run test:integration:shipment
pnpm build
pnpm test:e2e
```

For emulator checks, use a dedicated demo project and free ports. Never point emulator scripts at production. If a port or permission failure prevents execution, record `BLOCKED` with the exact command and error; do not infer PASS.

## Acceptance checklist for returns/merma

- [ ] shortage reason is mandatory and validated against the catalog;
- [ ] `registerReturn` is atomic and idempotent;
- [ ] no return exceeds the assignment balance;
- [ ] discrepancy records preserve evidence, reporter, approver, resolution and timestamps;
- [ ] approval/rejection is role-guarded and one-shot;
- [ ] inventory/lote projections and ledger movements conserve quantities;
- [ ] no phantom stock or negative stock is possible;
- [ ] output pallets retain source allocation and `trackingKey`;
- [ ] claims pending block closure;
- [ ] closed batches are immutable except for append-only audit events;
- [ ] direct client writes to ledger/projections/idempotency are denied;
- [ ] cross-warehouse reads/writes are denied;
- [ ] retries return the original result for the same payload and conflict for a reused key with a different payload;
- [ ] concurrent approvals/returns produce exactly one effective mutation;
- [ ] UI errors are visible and recoverable, never a blank screen or infinite spinner.

## Handoff format

Every agent must return:

- status: `success`, `partial`, `blocked` or `failed`;
- executive summary;
- exact artifacts/files changed;
- tests/build/runtime commands and results;
- unresolved risks and blockers;
- commit SHA (if a commit was explicitly authorized);
- next recommended SDD phase or task;
- whether production/staging verification is still pending.
