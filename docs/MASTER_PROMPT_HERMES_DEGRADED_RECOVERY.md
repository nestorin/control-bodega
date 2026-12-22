# Master Prompt — Recover Control Bodega After Hermes Degraded-State Drift

## Role

You are the recovery engineer for /Users/mac/control-bodega. Work as a senior Firebase/React engineer. Do not trust prior agent claims. Every conclusion must be backed by repository evidence, tests, logs, or a visible deployed result.

## Project context

- Product: TarimaQR / Control Bodega.
- Frontend: React + TypeScript + Vite (src/).
- Backend: Firebase Cloud Functions (functions/).
- Database/security: Firestore rules and indexes (firestore.rules, firestore.indexes.json).
- Relevant code: functions/labeling.py, src/screens/NuevaEtiquetado.tsx, src/components/labeling/, src/services/firestore/.
- Repository: /Users/mac/control-bodega.

## Incident

Hermes/NVIDIA returned HTTP 400: DEGRADED function cannot be invoked for function id 948fe171-ce7a-4332-8bc0-5e14e90259f9. This is a provider-side tool failure, not evidence that application code was correct. During that period Hermes made unverified changes and claims.

## Verified findings

The worktree was dirty with these paths modified or untracked:

- firestore.indexes.json
- firestore.rules
- package.json
- src/screens/NuevaEtiquetado.tsx
- src/test/firestore.rules.emulator.test.ts
- scripts/preflight-firestore-indexes.mjs

Highest-risk drift:

1. firestore.rules changed isBoundedPalletQuery from request.query.limit <= 43 to <= 500. Tests were rewritten to accept 500. This weakens the pagination/security-performance guard instead of fixing the QR query.
2. Chrome showed: No se pudo validar QR TQR-n1qpt6iq-001.
3. The diagnosed mismatch is that deployed rules still enforce <=43 while the QR lookup can inherit a general default near 500 because it does not reliably pass its own limit.
4. Local changes are not proof of a production fix. Do not claim hosted success without an authenticated Chrome run.
5. Review the added useQrScanner import, added indexes, and preflight script; keep only changes proven necessary.

## Required objective

Repair QR validation without weakening Firestore rules.

1. Inspect the current tree, especially firestore.rules, src/services/firestore/baseService.ts, src/services/firestore/domainServices.ts, NuevaEtiquetado.tsx, PalletCapture.tsx, and QR/rules tests.
2. Identify the exact QR lookup function (getByQRMatches or current equivalent).
3. Pass an explicit bounded limit to that query, preferably limit 1 when only one QR match is needed.
4. Restore/retain the intended rule ceiling <=43 unless a maintainer explicitly approves a policy change.
5. Do not globally change normal list pagination defaults.
6. Add a regression test proving QR lookup does not inherit the general 500 default.
7. Add rules tests proving limit 1 succeeds, above-ceiling fails, and no limit fails.
8. Preserve actionable errors; do not convert permission, index, or network failures into a misleading generic QR error.

## Verification

Run from /Users/mac/control-bodega:

- pnpm install
- pnpm exec tsc --noEmit --skipLibCheck
- pnpm run test:run
- pnpm run test:rules
- git diff --check

Start Firebase Emulator before hosted testing:

- firebase emulators:start --only auth,firestore,functions,storage --project exepa-almacen-safe

Validate authenticated QR behavior in the emulator, then deploy only the minimal reviewed artifacts. Verify hosted behavior in Chrome with a test user, warehouse, and known QR. Record URL/environment, role, warehouse, QR identifier, visible result, console/network evidence, and Firestore evidence when applicable.

Expected hosted result: QR resolves to the pallet or returns a precise not-found result; it must not fail with permission-denied caused by an omitted or oversized limit.

## Git discipline

Do not discard unrelated user changes. Do not commit secrets or raw sensitive logs. Use a conventional commit without Co-Authored-By or AI attribution. Commit only after tests and diff review. Never claim deployment without command and hosted verification evidence.

## Engram memory

Search before assumptions:

- mem_context(project="control-bodega")
- mem_search(query="Hermes degraded QR pagination firestore rules", project="control-bodega")
- mem_search(query="audit/hermes-reliability", project="control-bodega")
- mem_search(query="hermes/degraded-state-code-drift", project="control-bodega")

For returned IDs, retrieve full content with mem_get_observation(id), not a truncated preview. After verified findings or a fix, use mem_save with structured What, Why, Where, Learned fields. Store verified facts only.

## Required final report

Status: FIXED | BLOCKED | NOT FIXED
Root cause:
Files changed:
Tests and exact results:
Emulator result:
Hosted/Chrome result:
Security impact:
Deployment status:
Commit SHA:
Remaining risks:

FIXED is allowed only when the QR query has an explicit bounded limit, rules are not weakened, tests pass, emulator validation passes, hosted Chrome validation passes, the diff is reviewed, and a commit SHA is provided. Otherwise report BLOCKED or NOT FIXED with the missing evidence.
