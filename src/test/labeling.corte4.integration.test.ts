/**
 * Integration tests for the CORTE 4 labeling callables.
 *
 * The suite invokes the real `reconcileLabelingBatch` and `closeLabelingBatch`
 * callables through the Firebase Functions Emulator against the Firestore
 * Emulator. It uses the same Auth Emulator account and App Check attestation
 * flow as the CORTE 3 labeling integration suites.
 */
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { cert, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, type Firestore, Timestamp } from "firebase-admin/firestore";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const PROJECT_ID = process.env.LABELING_INTEGRATION_PROJECT_ID || "demo-exepa-dev";
const REGION = process.env.LABELING_INTEGRATION_REGION || "us-central1";
const AUTH_EMULATOR_URL = "http://127.0.0.1:9100";
const FIRESTORE_EMULATOR_HOST = "127.0.0.1:8082";
const FUNCTIONS_URL = `http://127.0.0.1:5001/${PROJECT_ID}/${REGION}`;

const ORG_ID = "org_exepa_001";
const PILOT_WAREHOUSE_ID = "piloto-1";
const OTHER_WAREHOUSE_ID = "wh_tehuacan_1";
const TRACKING_KEY = "prod-agua-mineral|LOT-1|2027-01-01";
const PROJECTION_ID = `${PILOT_WAREHOUSE_ID}_${TRACKING_KEY.replace(/\|/g, "__")}`;

process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_EMULATOR_HOST;

type AuthUser = { uid: string; idToken: string; email: string };
type Fixture = {
  batchId: string;
  assignmentId: string;
  sourceQr: string;
  returnId: string;
  outputPalletId: string;
  discrepancyId: string;
  idempotencyKey: string;
};
type CallableError = { status: string; message: string };
type CallableOutcome =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; httpStatus: number; error: CallableError };
type Scenario = "clean" | "open" | "discrepancy";

let adminApp: App;
let db: Firestore;
let appCheckToken = "";
let supervisorUser: AuthUser;
let adminUser: AuthUser;
let operatorUser: AuthUser;
let otherWarehouseUser: AuthUser;

async function createAuthUser(email: string): Promise<AuthUser> {
  const response = await fetch(
    `${AUTH_EMULATOR_URL}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        password: "test123456",
        returnSecureToken: true,
      }),
    },
  );
  const body = (await response.json()) as {
    localId?: string;
    idToken?: string;
    error?: { message?: string };
  };
  if (!response.ok || !body.idToken || !body.localId) {
    throw new Error(`Auth Emulator signUp failed (${response.status}): ${JSON.stringify(body)}`);
  }
  return { uid: body.localId, idToken: body.idToken, email };
}

async function seedMembership(uid: string, role: string, warehouseId: string | null) {
  await db.doc(`organizations/${ORG_ID}/users/${uid}`).set({
    userId: uid,
    organizationId: ORG_ID,
    role,
    status: "ACTIVE",
    warehouseId,
  });
}

async function seedBatchFixture(fixture: Fixture, scenario: Scenario, status: string) {
  const batchRef = db.doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}`);
  const assignedBoxes = scenario === "discrepancy" ? 8 : 10;
  const returnedBoxes = scenario === "open" ? 0 : scenario === "discrepancy" ? 6 : 10;
  const outputBoxes = scenario === "open" ? 0 : scenario === "discrepancy" ? 6 : 10;

  await batchRef.set({
    organizationId: ORG_ID,
    warehouseId: PILOT_WAREHOUSE_ID,
    labelingCompanyId: "labeling-co-1",
    labelingCompanyName: "Labeling Co",
    receiverName: "Receiver Name",
    deliveredByName: "Warehouse Driver",
    status,
    version: 1,
    estimatedTotals: { boxes: assignedBoxes, pallets: 1 },
    actualTotals: { assigned: 0, returned: 0, loss: 0, pending: 0, output: 0 },
    evidenceRefs: [],
    createdBy: supervisorUser.uid,
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });

  await batchRef.collection("lines").doc("line-1").set({
    productId: "prod-agua-mineral",
    lotKey: "LOT-1",
    expiryKey: "2027-01-01",
    trackingKey: TRACKING_KEY,
    batchId: fixture.batchId,
    estimatedBoxes: assignedBoxes,
    estimatedPallets: 1,
    assignedBoxes: 0,
    returnedBoxes: returnedBoxes,
    approvedLossBoxes: 0,
    pendingBoxes: 0,
    outputBoxes: outputBoxes,
  });

  await batchRef.collection("assignments").doc(fixture.assignmentId).set({
    assignmentId: fixture.assignmentId,
    organizationId: ORG_ID,
    warehouseId: PILOT_WAREHOUSE_ID,
    batchId: fixture.batchId,
    sourcePalletId: "rec-001",
    sourceQr: fixture.sourceQr,
    trackingKey: TRACKING_KEY,
    sourceBoxes: assignedBoxes,
    confirmedBoxes: assignedBoxes,
    returnedBoxes: returnedBoxes,
    status: "confirmed",
    actorUserId: supervisorUser.uid,
    actorRole: "SUPERVISOR",
    correlationId: fixture.batchId,
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });

  if (returnedBoxes > 0) {
    await batchRef.collection("returns").doc(fixture.returnId).set({
      returnId: fixture.returnId,
      organizationId: ORG_ID,
      warehouseId: PILOT_WAREHOUSE_ID,
      batchId: fixture.batchId,
      assignmentId: fixture.assignmentId,
      sourceQr: fixture.sourceQr,
      trackingKey: TRACKING_KEY,
      receivedBoxes: returnedBoxes,
      workedBoxes: 0,
      shortageBoxes: 0,
      status: "completed",
      actorUserId: supervisorUser.uid,
      actorRole: "SUPERVISOR",
      correlationId: fixture.batchId,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });
  }

  if (outputBoxes > 0) {
    await batchRef
      .collection("outputPallets")
      .doc(fixture.outputPalletId)
      .set({
        outputPalletId: fixture.outputPalletId,
        organizationId: ORG_ID,
        warehouseId: PILOT_WAREHOUSE_ID,
        batchId: fixture.batchId,
        outputQr: `TQR-${fixture.batchId}-001`,
        trackingKey: TRACKING_KEY,
        boxes: outputBoxes,
        sourceAllocation: [
          {
            type: "return",
            refId: fixture.returnId,
            boxes: outputBoxes,
            trackingKey: TRACKING_KEY,
          },
        ],
        status: "created",
        actorUserId: supervisorUser.uid,
        actorRole: "SUPERVISOR",
        correlationId: fixture.batchId,
        idempotencyKey: fixture.idempotencyKey,
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
      });
  }

  if (scenario === "discrepancy") {
    await batchRef.collection("discrepancies").doc(fixture.discrepancyId).set({
      discrepancyId: fixture.discrepancyId,
      organizationId: ORG_ID,
      warehouseId: PILOT_WAREHOUSE_ID,
      batchId: fixture.batchId,
      trackingKey: TRACKING_KEY,
      type: "shortage",
      boxes: 2,
      reason: "damaged_merchandise",
      evidenceRefs: [],
      reportedBy: supervisorUser.uid,
      approvedBy: null,
      resolution: null,
      status: "pending",
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });
  }
}

async function callCallable(
  name: "reconcileLabelingBatch" | "closeLabelingBatch",
  idToken: string,
  payload: Record<string, unknown>,
): Promise<CallableOutcome> {
  const response = await fetch(`${FUNCTIONS_URL}/${name}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${idToken}`,
      "X-Firebase-AppCheck": appCheckToken,
    },
    body: JSON.stringify({ data: payload }),
  });
  const body = (await response.json().catch(() => ({}))) as {
    result?: Record<string, unknown>;
    error?: CallableError;
  };
  if (!response.ok) {
    return {
      ok: false,
      httpStatus: response.status,
      error: body.error ?? { status: "UNKNOWN", message: JSON.stringify(body) },
    };
  }
  return { ok: true, data: body.result ?? {} };
}

function newFixture(): Fixture {
  const unique = randomUUID().replace(/-/g, "").slice(0, 12);
  return {
    batchId: `batch-${unique}`,
    assignmentId: `assignment-${unique}`,
    sourceQr: `TQR-${unique}`,
    returnId: `return-${unique}`,
    outputPalletId: `output-${unique}`,
    discrepancyId: `discrepancy-${unique}`,
    idempotencyKey: randomUUID(),
  };
}

function reconcilePayload(fixture: Fixture, expectedVersion = 1, idempotencyKey?: string) {
  return {
    batchId: fixture.batchId,
    expectedVersion,
    idempotencyKey: idempotencyKey ?? fixture.idempotencyKey,
  };
}

function closePayload(
  fixture: Fixture,
  expectedVersion = 1,
  idempotencyKey?: string,
  resolution: Record<string, unknown> = { type: "reconciled" },
) {
  return {
    batchId: fixture.batchId,
    expectedVersion,
    idempotencyKey: idempotencyKey ?? fixture.idempotencyKey,
    resolution,
  };
}

async function batchDoc(fixture: Fixture) {
  return db.doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}`).get();
}

async function ledgerOf(fixture: Fixture) {
  return db.collection(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/ledger`).get();
}

async function flatProjectionOf(fixture: Fixture) {
  return db.doc(`organizations/${ORG_ID}/labelingProjections/${PROJECTION_ID}`).get();
}

async function nestedProjectionOf(fixture: Fixture) {
  return db
    .doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/projections/${PROJECTION_ID}`)
    .get();
}

beforeAll(async () => {
  const tokenFile = process.env.APPCheck_TOKEN_FILE;
  if (!tokenFile) {
    throw new Error(
      "APPCheck_TOKEN_FILE is missing. Run this suite with `pnpm run test:integration:labeling`.",
    );
  }
  appCheckToken = readFileSync(tokenFile, "utf8").trim();

  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  adminApp = initializeApp(
    {
      projectId: PROJECT_ID,
      credential: cert({
        projectId: PROJECT_ID,
        clientEmail: "labeling-integration@demo-exepa-dev.iam.gserviceaccount.com",
        privateKey,
      }),
    },
    "labeling-corte4-integration",
  );
  db = getFirestore(adminApp);

  supervisorUser = await createAuthUser(`labeling-corte4-${Date.now()}@exepa.test`);
  adminUser = await createAuthUser(`labeling-corte4-admin-${Date.now()}@exepa.test`);
  operatorUser = await createAuthUser(`labeling-corte4-operator-${Date.now()}@exepa.test`);
  otherWarehouseUser = await createAuthUser(`labeling-corte4-other-${Date.now()}@exepa.test`);
}, 120000);

afterAll(async () => {
  if (adminApp) await adminApp.delete();
});

describe("CORTE 4 labeling callables (Functions + Firestore + Auth emulators)", () => {
  let fixture: Fixture;

  beforeEach(async () => {
    await db.recursiveDelete(db.doc(`organizations/${ORG_ID}`));
    // Phase-0/SDD defines reconciliation and close authority as
    // GERENTE_ALMACEN/ADMIN; SUPERVISOR is the operator role.
    await seedMembership(supervisorUser.uid, "GERENTE_ALMACEN", PILOT_WAREHOUSE_ID);
    await seedMembership(adminUser.uid, "ADMIN", null);
    await seedMembership(operatorUser.uid, "OPERATOR", PILOT_WAREHOUSE_ID);
    await seedMembership(otherWarehouseUser.uid, "SUPERVISOR", OTHER_WAREHOUSE_ID);
    await db.doc(`organizations/${ORG_ID}/warehouses/${PILOT_WAREHOUSE_ID}`).set({
      id: PILOT_WAREHOUSE_ID,
      organizationId: ORG_ID,
      name: "Piloto 1",
      active: true,
    });
    await db.doc(`organizations/${ORG_ID}/warehouses/${OTHER_WAREHOUSE_ID}`).set({
      id: OTHER_WAREHOUSE_ID,
      organizationId: ORG_ID,
      name: "Tehuacan 1",
      active: true,
    });
    fixture = newFixture();
    await seedBatchFixture(fixture, "clean", "in_progress");
  }, 60000);

  it("reconciles an in-progress batch into reconciling", async () => {
    const outcome = await callCallable(
      "reconcileLabelingBatch",
      supervisorUser.idToken,
      reconcilePayload(fixture),
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.data).toMatchObject({
      batchId: fixture.batchId,
      correlationId: fixture.batchId,
      version: 2,
      status: "reconciling",
      idempotent: false,
    });
    expect(outcome.data.lines).toEqual([
      {
        trackingKey: TRACKING_KEY,
        assignedBoxes: 10,
        returnedBoxes: 10,
        approvedLossBoxes: 0,
        pendingBoxes: 0,
        discrepancyBoxes: 0,
        outputBoxes: 10,
        differenceBoxes: 0,
      },
    ]);

    const batch = await batchDoc(fixture);
    expect(batch.data()?.status).toBe("reconciling");
    expect(batch.data()?.version).toBe(2);
    expect(batch.data()?.actualTotals).toEqual({
      assigned: 10,
      returned: 10,
      loss: 0,
      pending: 0,
      output: 10,
    });
    const ledger = await ledgerOf(fixture);
    expect(ledger.size).toBe(1);
    expect(ledger.docs[0].data()).toMatchObject({
      action: "RECONCILE",
      entityType: "labeling_batch",
      trackingKey: TRACKING_KEY,
      quantityDelta: 0,
    });
  });

  it("blocks reconciliation while an assignment remains open", async () => {
    await seedBatchFixture(fixture, "open", "in_progress");

    const outcome = await callCallable(
      "reconcileLabelingBatch",
      supervisorUser.idToken,
      reconcilePayload(fixture),
    );

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("FAILED_PRECONDITION");
    const batch = await batchDoc(fixture);
    expect(batch.data()?.status).toBe("in_progress");
    expect(batch.data()?.version).toBe(1);
  });

  it("rejects reconciliation with a stale version", async () => {
    const outcome = await callCallable(
      "reconcileLabelingBatch",
      supervisorUser.idToken,
      reconcilePayload(fixture, 99),
    );

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("ABORTED");
    expect(outcome.error.message).toBe("VERSION_CONFLICT");
  });

  it("replays reconciliation without duplicating the ledger event", async () => {
    const first = await callCallable(
      "reconcileLabelingBatch",
      supervisorUser.idToken,
      reconcilePayload(fixture),
    );
    const replay = await callCallable(
      "reconcileLabelingBatch",
      supervisorUser.idToken,
      reconcilePayload(fixture),
    );

    expect(first.ok).toBe(true);
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.data.idempotent).toBe(true);
    expect((await ledgerOf(fixture)).size).toBe(1);
  });

  it("rejects reconciliation idempotency key reuse with a different payload", async () => {
    const first = await callCallable(
      "reconcileLabelingBatch",
      supervisorUser.idToken,
      reconcilePayload(fixture),
    );
    const reused = await callCallable(
      "reconcileLabelingBatch",
      supervisorUser.idToken,
      reconcilePayload(fixture, 99),
    );

    expect(first.ok).toBe(true);
    expect(reused.ok).toBe(false);
    if (reused.ok) return;
    expect(reused.error.status).toBe("ALREADY_EXISTS");
    expect(reused.error.message).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("denies reconciliation to an operator", async () => {
    const outcome = await callCallable(
      "reconcileLabelingBatch",
      operatorUser.idToken,
      reconcilePayload(fixture),
    );

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("PERMISSION_DENIED");
  });

  it("denies reconciliation to an actor from another warehouse", async () => {
    const outcome = await callCallable(
      "reconcileLabelingBatch",
      otherWarehouseUser.idToken,
      reconcilePayload(fixture),
    );

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("PERMISSION_DENIED");
  });

  it("closes a reconciled batch and publishes worked boxes", async () => {
    await seedBatchFixture(fixture, "clean", "reconciling");

    const outcome = await callCallable(
      "closeLabelingBatch",
      supervisorUser.idToken,
      closePayload(fixture),
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.data).toMatchObject({
      batchId: fixture.batchId,
      correlationId: fixture.batchId,
      version: 2,
      status: "closed_reconciled",
      publishedWorkedBoxes: 10,
      approvedDiscrepancyIds: [],
      idempotent: false,
    });

    const batch = await batchDoc(fixture);
    expect(batch.data()?.status).toBe("closed_reconciled");
    expect(batch.data()?.closedAt).toBeTruthy();
    const flat = await flatProjectionOf(fixture);
    expect(flat.exists).toBe(true);
    expect(flat.data()).toMatchObject({
      organizationId: ORG_ID,
      warehouseId: PILOT_WAREHOUSE_ID,
      trackingKey: TRACKING_KEY,
      projectionId: PROJECTION_ID,
      receivedBoxes: 10,
      inLabelingBoxes: 0,
      workedBoxes: 10,
      lastClosedBatchId: fixture.batchId,
    });
    const nested = await nestedProjectionOf(fixture);
    expect(nested.exists).toBe(true);
    expect(nested.data()).toMatchObject({
      receivedBoxes: 10,
      inLabelingBoxes: 0,
      workedBoxes: 10,
    });
    const pallet = await db
      .doc(
        `organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/outputPallets/${fixture.outputPalletId}`,
      )
      .get();
    expect(pallet.data()?.status).toBe("published");
    expect(pallet.data()?.publishedAt).toBeTruthy();
    const ledger = await ledgerOf(fixture);
    expect(ledger.size).toBe(1);
    expect(ledger.docs[0].data()).toMatchObject({
      action: "CLOSE",
      entityType: "labeling_batch",
      trackingKey: TRACKING_KEY,
      quantityKind: "workedBoxes",
      quantityDelta: 10,
      publishedBoxes: 10,
      sourceRefs: [fixture.outputPalletId],
    });
  });

  it("blocks a clean close while a discrepancy is pending", async () => {
    await seedBatchFixture(fixture, "discrepancy", "reconciling");

    const outcome = await callCallable(
      "closeLabelingBatch",
      supervisorUser.idToken,
      closePayload(fixture),
    );

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("FAILED_PRECONDITION");
    const batch = await batchDoc(fixture);
    expect(batch.data()?.status).toBe("reconciling");
    expect(batch.data()?.version).toBe(1);
  });

  it("approves a documented discrepancy and closes with discrepancy", async () => {
    await seedBatchFixture(fixture, "discrepancy", "reconciling");

    const outcome = await callCallable(
      "closeLabelingBatch",
      adminUser.idToken,
      closePayload(fixture, 1, fixture.idempotencyKey, {
        type: "with_discrepancy",
        reason: "Physical damage confirmed",
        evidenceRefs: ["evidence://photo-1"],
        discrepancyIds: [fixture.discrepancyId],
      }),
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.data).toMatchObject({
      status: "closed_with_discrepancy",
      version: 2,
      publishedWorkedBoxes: 6,
      approvedDiscrepancyIds: [fixture.discrepancyId],
    });
    const line = await db
      .doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/lines/line-1`)
      .get();
    expect(line.data()).toMatchObject({
      approvedLossBoxes: 2,
      pendingBoxes: 0,
      differenceBoxes: 0,
    });
    const discrepancy = await db
      .doc(
        `organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/discrepancies/${fixture.discrepancyId}`,
      )
      .get();
    expect(discrepancy.data()).toMatchObject({
      status: "approved",
      approvedBy: adminUser.uid,
      approvedBoxes: 2,
      resolution: "Physical damage confirmed",
      evidenceRefs: ["evidence://photo-1"],
    });
  });

  it("denies discrepancy approval to a supervisor when discrepancy exceeds threshold", async () => {
    // Create a fresh fixture with a large discrepancy (>10 boxes) for this test
    const largeFixture = newFixture();
    const batchRef = db.doc(`organizations/${ORG_ID}/labelingBatches/${largeFixture.batchId}`);
    await batchRef.set({
      organizationId: ORG_ID,
      warehouseId: PILOT_WAREHOUSE_ID,
      labelingCompanyId: "labeling-co-1",
      labelingCompanyName: "Labeling Co",
      receiverName: "Receiver Name",
      deliveredByName: "Warehouse Driver",
      status: "reconciling",
      version: 1,
      estimatedTotals: { boxes: 25, pallets: 3 },
      actualTotals: { assigned: 0, returned: 0, loss: 0, pending: 0, output: 0 },
      evidenceRefs: [],
      createdBy: supervisorUser.uid,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });

    await batchRef.collection("lines").doc("line-1").set({
      productId: "prod-agua-mineral",
      lotKey: "LOT-1",
      expiryKey: "2027-01-01",
      trackingKey: TRACKING_KEY,
      batchId: largeFixture.batchId,
      estimatedBoxes: 25,
      estimatedPallets: 3,
      assignedBoxes: 0,
      returnedBoxes: 10,
      approvedLossBoxes: 0,
      pendingBoxes: 0,
      outputBoxes: 10,
    });

    await batchRef.collection("assignments").doc(largeFixture.assignmentId).set({
      assignmentId: largeFixture.assignmentId,
      organizationId: ORG_ID,
      warehouseId: PILOT_WAREHOUSE_ID,
      batchId: largeFixture.batchId,
      sourcePalletId: "rec-001",
      sourceQr: largeFixture.sourceQr,
      trackingKey: TRACKING_KEY,
      sourceBoxes: 25,
      confirmedBoxes: 25,
      returnedBoxes: 10,
      status: "confirmed",
      actorUserId: supervisorUser.uid,
      actorRole: "SUPERVISOR",
      correlationId: largeFixture.batchId,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });

    await batchRef.collection("returns").doc(largeFixture.returnId).set({
      returnId: largeFixture.returnId,
      organizationId: ORG_ID,
      warehouseId: PILOT_WAREHOUSE_ID,
      batchId: largeFixture.batchId,
      assignmentId: largeFixture.assignmentId,
      sourceQr: largeFixture.sourceQr,
      trackingKey: TRACKING_KEY,
      receivedBoxes: 10,
      workedBoxes: 0,
      shortageBoxes: 0,
      status: "completed",
      actorUserId: supervisorUser.uid,
      actorRole: "SUPERVISOR",
      correlationId: largeFixture.batchId,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });

    await batchRef
      .collection("outputPallets")
      .doc(largeFixture.outputPalletId)
      .set({
        outputPalletId: largeFixture.outputPalletId,
        organizationId: ORG_ID,
        warehouseId: PILOT_WAREHOUSE_ID,
        batchId: largeFixture.batchId,
        outputQr: `TQR-${largeFixture.batchId}-001`,
        trackingKey: TRACKING_KEY,
        boxes: 10,
        sourceAllocation: [
          {
            type: "return",
            refId: largeFixture.returnId,
            boxes: 10,
            trackingKey: TRACKING_KEY,
          },
        ],
        status: "created",
        actorUserId: supervisorUser.uid,
        actorRole: "SUPERVISOR",
        correlationId: largeFixture.batchId,
        idempotencyKey: largeFixture.idempotencyKey,
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
      });

    // Discrepancy of 15 boxes: assigned=25, returned=10, output=10 → open_balance = 15, discrepancy=15 (>10 threshold)
    await batchRef.collection("discrepancies").doc(largeFixture.discrepancyId).set({
      discrepancyId: largeFixture.discrepancyId,
      organizationId: ORG_ID,
      warehouseId: PILOT_WAREHOUSE_ID,
      batchId: largeFixture.batchId,
      trackingKey: TRACKING_KEY,
      type: "shortage",
      boxes: 15, // >10 threshold, ≤15 open_balance
      reason: "damaged_merchandise",
      evidenceRefs: [],
      reportedBy: supervisorUser.uid,
      approvedBy: null,
      resolution: null,
      status: "pending",
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });

    const outcome = await callCallable(
      "closeLabelingBatch",
      supervisorUser.idToken,
      closePayload(largeFixture, 1, largeFixture.idempotencyKey, {
        type: "with_discrepancy",
        reason: "Physical damage confirmed",
        evidenceRefs: ["evidence://photo-1"],
        discrepancyIds: [largeFixture.discrepancyId],
      }),
    );

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("PERMISSION_DENIED");
  });

  it("denies close to an operator", async () => {
    await seedBatchFixture(fixture, "clean", "reconciling");

    const outcome = await callCallable(
      "closeLabelingBatch",
      operatorUser.idToken,
      closePayload(fixture),
    );

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("PERMISSION_DENIED");
  });

  it("rejects close with a stale version", async () => {
    await seedBatchFixture(fixture, "clean", "reconciling");

    const outcome = await callCallable(
      "closeLabelingBatch",
      supervisorUser.idToken,
      closePayload(fixture, 99),
    );

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("ABORTED");
    expect(outcome.error.message).toBe("VERSION_CONFLICT");
  });

  it("replays close without duplicating worked boxes", async () => {
    await seedBatchFixture(fixture, "clean", "reconciling");
    const first = await callCallable(
      "closeLabelingBatch",
      supervisorUser.idToken,
      closePayload(fixture),
    );
    const replay = await callCallable(
      "closeLabelingBatch",
      supervisorUser.idToken,
      closePayload(fixture),
    );

    expect(first.ok).toBe(true);
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.data.idempotent).toBe(true);
    const flat = await flatProjectionOf(fixture);
    expect(flat.data()?.workedBoxes).toBe(10);
    expect((await ledgerOf(fixture)).size).toBe(1);
  });

  it("rejects close idempotency key reuse with a different resolution", async () => {
    await seedBatchFixture(fixture, "clean", "reconciling");
    const first = await callCallable(
      "closeLabelingBatch",
      supervisorUser.idToken,
      closePayload(fixture),
    );
    const reused = await callCallable(
      "closeLabelingBatch",
      supervisorUser.idToken,
      closePayload(fixture, 1, fixture.idempotencyKey, {
        type: "with_discrepancy",
        reason: "Different resolution",
        evidenceRefs: ["evidence://photo-2"],
        discrepancyIds: ["different-discrepancy"],
      }),
    );

    expect(first.ok).toBe(true);
    expect(reused.ok).toBe(false);
    if (reused.ok) return;
    expect(reused.error.status).toBe("ALREADY_EXISTS");
    expect(reused.error.message).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("rejects reconcile and close after the batch is terminal", async () => {
    await seedBatchFixture(fixture, "clean", "reconciling");
    const close = await callCallable(
      "closeLabelingBatch",
      supervisorUser.idToken,
      closePayload(fixture),
    );
    const reconcile = await callCallable(
      "reconcileLabelingBatch",
      supervisorUser.idToken,
      reconcilePayload(fixture, 2, randomUUID()),
    );
    const closeAgain = await callCallable(
      "closeLabelingBatch",
      supervisorUser.idToken,
      closePayload(fixture, 2, randomUUID()),
    );

    expect(close.ok).toBe(true);
    expect(reconcile.ok).toBe(false);
    expect(closeAgain.ok).toBe(false);
    if (reconcile.ok || closeAgain.ok) return;
    expect(reconcile.error.status).toBe("FAILED_PRECONDITION");
    expect(closeAgain.error.status).toBe("FAILED_PRECONDITION");
  });
});
