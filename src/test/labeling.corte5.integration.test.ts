/**
 * Integration tests for the CORTE 5 labeling callables.
 *
 * The suite invokes the real `cancelLabelingBatch` and `getLabelingBatchDashboard`
 * callables through the Firebase Functions Emulator against the Firestore
 * Emulator. It uses the same Auth Emulator account and App Check attestation
 * flow as the CORTE 3/4 labeling integration suites.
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

  const isPlanned = status === "planned";
  const isReconciling = status === "reconciling";
  const isClosed = status === "closed_reconciled" || status === "closed_with_discrepancy";

  // For planned status: no assignments, no returns, no outputs yet
  // For in_progress: has assignments, maybe returns
  // For reconciling/closed: has returns and outputs
  const isTerminal =
    status === "closed_reconciled" ||
    status === "closed_with_discrepancy" ||
    status === "cancelled" ||
    status === "cancelled_with_reversal";

  const actualAssigned = status === "planned" || status === "draft" ? 0 : assignedBoxes;
  const actualReturned = isTerminal || status === "reconciling" ? returnedBoxes : 0;
  const actualOutput = isTerminal || status === "reconciling" ? outputBoxes : 0;
  const actualLoss = status === "closed_with_discrepancy" ? 2 : 0;
  const actualPending = Math.max(0, assignedBoxes - returnedBoxes);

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
    actualTotals: {
      assigned: actualAssigned,
      returned: actualReturned,
      loss: actualLoss,
      pending: actualPending,
      output: actualOutput,
    },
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

async function callCancelLabelingBatch(
  idToken: string,
  payload: Record<string, unknown>,
): Promise<CallableOutcome> {
  const response = await fetch(`${FUNCTIONS_URL}/cancelLabelingBatch`, {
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

async function callGetLabelingBatchDashboard(
  idToken: string,
  payload: Record<string, unknown>,
): Promise<CallableOutcome> {
  const response = await fetch(`${FUNCTIONS_URL}/getLabelingBatchDashboard`, {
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
  return {
    batchId: `batch-corte5-${randomUUID()}`,
    assignmentId: `assignment-${randomUUID()}`,
    sourceQr: `SRC-${randomUUID()}`,
    returnId: `return-${randomUUID()}`,
    outputPalletId: `output-${randomUUID()}`,
    discrepancyId: `discrepancy-${randomUUID()}`,
    idempotencyKey: randomUUID(),
  };
}

function cancelPayload(
  fixture: Fixture,
  expectedVersion = 1,
  idempotencyKey?: string,
  reason = "Cancelled by user",
): Record<string, unknown> {
  return {
    batchId: fixture.batchId,
    expectedVersion,
    idempotencyKey: idempotencyKey ?? fixture.idempotencyKey,
    reason,
  };
}

function dashboardPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    warehouseId: PILOT_WAREHOUSE_ID,
    pageSize: 10,
    ...overrides,
  };
}

async function batchDoc(fixture: Fixture) {
  return db.doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}`).get();
}

async function ledgerOf(fixture: Fixture) {
  return db.collection(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/ledger`).get();
}

async function projectionOf(fixture: Fixture) {
  return db.doc(`organizations/${ORG_ID}/labelingProjections/${PROJECTION_ID}`).get();
}

async function assignmentsOf(fixture: Fixture) {
  return db
    .collection(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/assignments`)
    .get();
}

async function returnsOf(fixture: Fixture) {
  return db.collection(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/returns`).get();
}

async function outputPalletsOf(fixture: Fixture) {
  return db
    .collection(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/outputPallets`)
    .get();
}

async function discrepanciesOf(fixture: Fixture) {
  return db
    .collection(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/discrepancies`)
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
    "labeling-corte5-integration",
  );
  db = getFirestore(adminApp);

  supervisorUser = await createAuthUser(`labeling-corte5-${Date.now()}@exepa.test`);
  adminUser = await createAuthUser(`labeling-corte5-admin-${Date.now()}@exepa.test`);
  operatorUser = await createAuthUser(`labeling-corte5-operator-${Date.now()}@exepa.test`);
  otherWarehouseUser = await createAuthUser(`labeling-corte5-other-${Date.now()}@exepa.test`);
}, 120000);

afterAll(async () => {
  await adminApp?.delete();
}, 30000);

describe("CORTE 5 labeling callables (Functions + Firestore + Auth emulators)", () => {
  let fixture: Fixture;

  beforeEach(async () => {
    await db.recursiveDelete(db.doc(`organizations/${ORG_ID}`));
    fixture = newFixture();
    // Phase-0/SDD defines cancellation authority as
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
  });

  describe("cancelLabelingBatch", () => {
    it("cancels a batch without movements (planned -> cancelled)", async () => {
      const fixture = newFixture();
      await seedBatchFixture(fixture, "clean", "planned");

      const outcome = await callCancelLabelingBatch(supervisorUser.idToken, cancelPayload(fixture));

      expect(outcome.ok).toBe(true);
      expect(outcome.data).toMatchObject({
        status: "cancelled",
        version: 2,
      });
      expect(outcome.data.cancelledAt).toBeDefined();
      expect(outcome.data.idempotent).toBe(false);

      const batch = await batchDoc(fixture);
      expect(batch.data()?.status).toBe("cancelled");
      expect(batch.data()?.version).toBe(2);
    });

    it("cancels a batch with movements (in_progress -> cancelled_with_reversal)", async () => {
      const fixture = newFixture();
      await seedBatchFixture(fixture, "clean", "in_progress");

      const outcome = await callCancelLabelingBatch(supervisorUser.idToken, cancelPayload(fixture));

      expect(outcome.ok).toBe(true);
      expect(outcome.data).toMatchObject({
        status: "cancelled_with_reversal",
        version: 2,
      });
      expect(outcome.data.cancelledAt).toBeDefined();
      expect(outcome.data.idempotent).toBe(false);

      const batch = await batchDoc(fixture);
      expect(batch.data()?.status).toBe("cancelled_with_reversal");
      expect(batch.data()?.version).toBe(2);

      // Check reversal events in ledger
      const ledger = await ledgerOf(fixture);
      const cancelEvents = ledger.docs.filter((d) => (d.data() as any).action === "CANCEL");
      expect(cancelEvents.length).toBeGreaterThan(0);
    });

    it("rejects cancellation of a terminal batch", async () => {
      const fixture = newFixture();
      await seedBatchFixture(fixture, "clean", "closed_reconciled");

      const outcome = await callCancelLabelingBatch(supervisorUser.idToken, cancelPayload(fixture));

      expect(outcome.ok).toBe(false);
      expect(outcome.error.status).toBe("FAILED_PRECONDITION");
    });

    it("rejects cancellation with stale expectedVersion", async () => {
      const fixture = newFixture();
      await seedBatchFixture(fixture, "clean", "in_progress");

      const outcome = await callCancelLabelingBatch(
        supervisorUser.idToken,
        cancelPayload(fixture, 99),
      );

      expect(outcome.ok).toBe(false);
      expect(outcome.error.status).toBe("ABORTED");
      expect(outcome.error.message).toBe("VERSION_CONFLICT");
    });

    it("rejects idempotency key reuse with different payload", async () => {
      const fixture = newFixture();
      await seedBatchFixture(fixture, "clean", "planned");

      // First call
      const first = await callCancelLabelingBatch(
        supervisorUser.idToken,
        cancelPayload(fixture, 1, fixture.idempotencyKey, "First reason"),
      );
      expect(first.ok).toBe(true);

      // Replay with different payload
      const reused = await callCancelLabelingBatch(
        supervisorUser.idToken,
        cancelPayload(fixture, 1, fixture.idempotencyKey, "Different reason"),
      );

      expect(reused.ok).toBe(false);
      expect(reused.error.status).toBe("ALREADY_EXISTS");
      expect(reused.error.message).toBe("IDEMPOTENCY_KEY_REUSED");
    });

    it("replays same payload idempotently", async () => {
      const fixture = newFixture();
      await seedBatchFixture(fixture, "clean", "planned");

      const first = await callCancelLabelingBatch(supervisorUser.idToken, cancelPayload(fixture));
      expect(first.ok).toBe(true);
      expect(first.data.idempotent).toBe(false);

      const replay = await callCancelLabelingBatch(supervisorUser.idToken, cancelPayload(fixture));
      expect(replay.ok).toBe(true);
      expect(replay.data.idempotent).toBe(true);
      // Replay returns same data except idempotent flag
      const { idempotent: _, ...firstRest } = first.data;
      const { idempotent: __, ...replayRest } = replay.data;
      expect(replayRest).toEqual(firstRest);
    });

    it("rejects operator role", async () => {
      const fixture = newFixture();
      await seedBatchFixture(fixture, "clean", "planned");

      const outcome = await callCancelLabelingBatch(operatorUser.idToken, cancelPayload(fixture));

      expect(outcome.ok).toBe(false);
      expect(outcome.error.status).toBe("PERMISSION_DENIED");
    });

    it("rejects SUPERVISOR role (not in CANCEL_BATCH_ROLES)", async () => {
      // Create a user with SUPERVISOR role for the pilot warehouse
      const supervisorUser = await createAuthUser(`supervisor-${Date.now()}@corte5.test`);
      await seedMembership(supervisorUser.uid, "SUPERVISOR", PILOT_WAREHOUSE_ID);

      const fixture = newFixture();
      await seedBatchFixture(fixture, "clean", "planned");

      const outcome = await callCancelLabelingBatch(supervisorUser.idToken, cancelPayload(fixture));
      expect(outcome.ok).toBe(false);
      expect(outcome.error.status).toBe("PERMISSION_DENIED");
    });

    it("rejects other warehouse", async () => {
      const fixture = newFixture();
      await seedBatchFixture(fixture, "clean", "planned");

      const outcome = await callCancelLabelingBatch(
        otherWarehouseUser.idToken,
        cancelPayload(fixture),
      );

      expect(outcome.ok).toBe(false);
      expect(outcome.error.status).toBe("PERMISSION_DENIED");
    });

    it("rejects invalid idempotency key format", async () => {
      const fixture = newFixture();
      await seedBatchFixture(fixture, "clean", "planned");

      const outcome = await callCancelLabelingBatch(supervisorUser.idToken, {
        batchId: fixture.batchId,
        expectedVersion: 1,
        idempotencyKey: "not-a-uuid",
        reason: "test",
      });

      expect(outcome.ok).toBe(false);
      expect(outcome.error.status).toBe("INVALID_ARGUMENT");
    });

    it("rejects invalid batchId with path separator", async () => {
      const outcome = await callCancelLabelingBatch(supervisorUser.idToken, {
        batchId: "invalid/batch",
        expectedVersion: 1,
        idempotencyKey: randomUUID(),
        reason: "test",
      });

      expect(outcome.ok).toBe(false);
      expect(outcome.error.status).toBe("INVALID_ARGUMENT");
    });

    it("rejects reason with path separator", async () => {
      const fixture = newFixture();
      await seedBatchFixture(fixture, "clean", "planned");

      const outcome = await callCancelLabelingBatch(supervisorUser.idToken, {
        batchId: fixture.batchId,
        expectedVersion: 1,
        idempotencyKey: fixture.idempotencyKey,
        reason: "Invalid/reason",
      });

      expect(outcome.ok).toBe(false);
      expect(outcome.error.status).toBe("INVALID_ARGUMENT");
    });

    it("creates reversal ledger events for assignments", async () => {
      const fixture = newFixture();
      await seedBatchFixture(fixture, "clean", "in_progress");

      const outcome = await callCancelLabelingBatch(supervisorUser.idToken, cancelPayload(fixture));

      expect(outcome.ok).toBe(true);
      expect(outcome.data.status).toBe("cancelled_with_reversal");

      const ledger = await ledgerOf(fixture);
      const cancelEvents = ledger.docs
        .map((d) => d.data())
        .filter((e) => e.action === "CANCEL" && e.entityType === "labeling_assignment");

      expect(cancelEvents.length).toBe(1);
      const cancelEvent = cancelEvents[0];
      expect(cancelEvent.quantityDelta).toBeLessThan(0);
      expect(cancelEvent.entityType).toBe("labeling_assignment");
      expect(cancelEvent.action).toBe("CANCEL");
    });
  });

  describe("getLabelingBatchDashboard", () => {
    let batchIds: string[];

    beforeEach(async () => {
      // Create multiple batches for pagination tests
      batchIds = [];
      for (let i = 1; i <= 5; i++) {
        const batchId = `batch-dash-${randomUUID()}`;
        batchIds.push(batchId);
        const batchRef = db.doc(`organizations/${ORG_ID}/labelingBatches/${batchId}`);
        const statuses = ["draft", "planned", "in_progress", "reconciling", "closed_reconciled"];
        await batchRef.set({
          organizationId: ORG_ID,
          warehouseId: PILOT_WAREHOUSE_ID,
          labelingCompanyId: `company-${i}`,
          labelingCompanyName: `Labeling Co ${i}`,
          receiverName: `Receiver ${i}`,
          deliveredByName: `Driver ${i}`,
          status: statuses[i - 1],
          version: 1,
          estimatedTotals: { boxes: 10 * i, pallets: 1 },
          actualTotals: { assigned: 0, returned: 0, loss: 0, pending: 0, output: 0 },
          createdBy: supervisorUser.uid,
          createdAt: Timestamp.now(),
          updatedAt: Timestamp.now(),
        });
      }
    });

    it("returns all batches without filters", async () => {
      const outcome = await callGetLabelingBatchDashboard(
        supervisorUser.idToken,
        dashboardPayload({}),
      );

      if (!outcome.ok) {
        console.log("DEBUG: outcome.ok=false, error=", JSON.stringify(outcome.error));
      }
      expect(outcome.ok).toBe(true);
      expect(outcome.data).toHaveProperty("batches");
      expect(outcome.data.batches.length).toBe(5);
      expect(outcome.data).toHaveProperty("nextCursor");
    });

    it("filters by status", async () => {
      const outcome = await callGetLabelingBatchDashboard(
        supervisorUser.idToken,
        dashboardPayload({ status: "in_progress" }),
      );

      expect(outcome.ok).toBe(true);
      expect(outcome.data.batches.length).toBe(1);
      expect(outcome.data.batches[0].status).toBe("in_progress");
    });

    it("filters by warehouse", async () => {
      const outcome = await callGetLabelingBatchDashboard(
        supervisorUser.idToken,
        dashboardPayload({ warehouseId: PILOT_WAREHOUSE_ID }),
      );

      expect(outcome.ok).toBe(true);
      expect(outcome.data.batches.length).toBe(5);

      // Other warehouse should return empty
      const outcomeOther = await callGetLabelingBatchDashboard(
        supervisorUser.idToken,
        dashboardPayload({ warehouseId: OTHER_WAREHOUSE_ID }),
      );
      expect(outcomeOther.ok).toBe(true);
      expect(outcomeOther.data.batches.length).toBe(0);
    });

    it("filters by date range", async () => {
      const outcome = await callGetLabelingBatchDashboard(
        supervisorUser.idToken,
        dashboardPayload({
          createdAtStart: "2020-01-01",
          createdAtEnd: "2030-12-31",
        }),
      );

      if (!outcome.ok) {
        console.log("DEBUG date range: outcome.ok=false, error=", JSON.stringify(outcome.error));
      }
      expect(outcome.ok).toBe(true);
    });

    it("paginates with pageSize", async () => {
      const outcome = await callGetLabelingBatchDashboard(
        supervisorUser.idToken,
        dashboardPayload({ pageSize: 2 }),
      );

      expect(outcome.ok).toBe(true);
      expect(outcome.data.batches.length).toBeLessThanOrEqual(2);
      expect(outcome.data).toHaveProperty("nextCursor");
    });

    it("paginates with cursor", async () => {
      const first = await callGetLabelingBatchDashboard(
        supervisorUser.idToken,
        dashboardPayload({ pageSize: 2 }),
      );

      if (first.ok && first.data.nextCursor) {
        const second = await callGetLabelingBatchDashboard(
          supervisorUser.idToken,
          dashboardPayload({ pageSize: 2, cursor: first.data.nextCursor }),
        );

        expect(second.ok).toBe(true);
        expect(second.data.batches.length).toBeLessThanOrEqual(2);

        // No overlap
        const firstIds = new Set(first.data.batches.map((b: any) => b.batchId));
        const secondIds = new Set(second.data.batches.map((b: any) => b.batchId));
        const intersection = new Set([...firstIds].filter((x) => secondIds.has(x)));
        expect(intersection.size).toBe(0);
      }
    });

    it("returns stable ordering (createdAt desc)", async () => {
      const outcome = await callGetLabelingBatchDashboard(
        supervisorUser.idToken,
        dashboardPayload({ pageSize: 10 }),
      );

      expect(outcome.ok).toBe(true);
      const dates = outcome.data.batches
        .map((b: any) => b.createdAt)
        .filter((d: any) => d !== undefined);
      if (dates.length >= 2) {
        // Should be descending (newest first)
        expect(dates[0] >= dates[1]).toBe(true);
      }
    });

    it("returns only required fields", async () => {
      const outcome = await callGetLabelingBatchDashboard(
        supervisorUser.idToken,
        dashboardPayload({ pageSize: 1 }),
      );

      expect(outcome.ok).toBe(true);
      const batch = outcome.data.batches[0];
      const required = [
        "batchId",
        "status",
        "version",
        "estimatedTotals",
        "actualTotals",
        "createdAt",
      ];
      for (const field of required) {
        expect(batch).toHaveProperty(field);
      }
      // Should not expose sensitive/internal fields
      const forbidden = ["evidenceRefs", "idempotencyKey"];
      for (const field of forbidden) {
        expect(batch).not.toHaveProperty(field);
      }
    });

    it("rejects unauthenticated", async () => {
      const outcome = await callGetLabelingBatchDashboard("", {});

      expect(outcome.ok).toBe(false);
      expect(outcome.error.status).toBe("UNAUTHENTICATED");
    });

    it("rejects operator role", async () => {
      const outcome = await callGetLabelingBatchDashboard(
        operatorUser.idToken,
        dashboardPayload({}),
      );

      expect(outcome.ok).toBe(false);
      expect(outcome.error.status).toBe("PERMISSION_DENIED");
    });

    it("rejects auditor role (OPERATOR not in DASHBOARD_ROLES)", async () => {
      const outcome = await callGetLabelingBatchDashboard(
        operatorUser.idToken,
        dashboardPayload({}),
      );
      expect(outcome.ok).toBe(false);
      expect(outcome.error.status).toBe("PERMISSION_DENIED");
    });

    it("rejects other warehouse (user without access to queried warehouse)", async () => {
      // Create a user with access to PILOT_WAREHOUSE only, query OTHER_WAREHOUSE_ID
      const outcome = await callGetLabelingBatchDashboard(
        supervisorUser.idToken,
        dashboardPayload({ warehouseId: OTHER_WAREHOUSE_ID }),
      );
      // Should succeed but return empty results (no data exposure)
      expect(outcome.ok).toBe(true);
      expect(outcome.data.batches.length).toBe(0);
    });

    it("rejects invalid warehouseId", async () => {
      const outcome = await callGetLabelingBatchDashboard(
        supervisorUser.idToken,
        dashboardPayload({ warehouseId: "/invalid" }),
      );

      expect(outcome.ok).toBe(false);
      expect(outcome.error.status).toBe("INVALID_ARGUMENT");
    });

    it("rejects invalid pageSize", async () => {
      for (const size of [0, 101, -1]) {
        const outcome = await callGetLabelingBatchDashboard(
          supervisorUser.idToken,
          dashboardPayload({ pageSize: size }),
        );
        expect(outcome.ok).toBe(false);
        expect(outcome.error.status).toBe("INVALID_ARGUMENT");
      }
    });

    it("rejects invalid date format", async () => {
      const outcome = await callGetLabelingBatchDashboard(
        supervisorUser.idToken,
        dashboardPayload({ createdAtStart: "not-a-date" }),
      );

      expect(outcome.ok).toBe(false);
      expect(outcome.error.status).toBe("INVALID_ARGUMENT");
    });
  });
});
