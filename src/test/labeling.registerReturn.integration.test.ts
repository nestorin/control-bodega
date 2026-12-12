/**
 * Integration tests for the `registerReturn` callable.
 *
 * These tests invoke the REAL callable over HTTP through the Firebase Functions
 * Emulator, against the Firestore Emulator, using:
 *   - a real Auth Emulator account (ID token issued by the emulator, verified by
 *     firebase-admin in emulator mode) so `req.auth` is never anonymous;
 *   - a real App Check token verified by firebase-admin against the local
 *     attestation lab (see scripts/labeling-appcheck-lab.mjs), because the
 *     callable is declared with `enforce_app_check=True`;
 *   - the Admin SDK for seeding and for reading the server-authoritative writes.
 *
 * Run through the reproducible pipeline:
 *   pnpm run test:integration:labeling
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
const FUNCTIONS_URL = `http://127.0.0.1:5001/${PROJECT_ID}/${REGION}/registerReturn`;

const ORG_ID = "org_exepa_001";
const PILOT_WAREHOUSE_ID = "piloto-1";
const OTHER_WAREHOUSE_ID = "wh_tehuacan_1";
const TRACKING_KEY = "prod-agua-mineral|LOT-1|2027-01-01";

process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_EMULATOR_HOST;

type AuthUser = { uid: string; idToken: string; email: string };
type Fixture = {
  batchId: string;
  assignmentId: string;
  sourceQr: string;
  idempotencyKey: string;
};
type CallableError = { status: string; message: string };
type CallableOutcome =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; httpStatus: number; error: CallableError };

let adminApp: App;
let db: Firestore;
let appCheckToken = "";
let pilotUser: AuthUser;
let otherWarehouseUser: AuthUser;

/** Create a real account in the Auth Emulator and keep its ID token. */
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

/** Server-authoritative membership consumed by the RBAC gate. */
async function seedMembership(uid: string, role: string, warehouseId: string | null) {
  await db.doc(`organizations/${ORG_ID}/users/${uid}`).set({
    userId: uid,
    organizationId: ORG_ID,
    role,
    status: "ACTIVE",
    warehouseId,
  });
}

/** Batch + line + assignment fixtures nested exactly like the production shape. */
async function seedBatchFixture(fixture: Fixture) {
  const batchRef = db.doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}`);
  await batchRef.set({
    organizationId: ORG_ID,
    warehouseId: PILOT_WAREHOUSE_ID,
    labelingCompanyId: "labeling-co-1",
    labelingCompanyName: "Labeling Co",
    receiverName: "Receiver Name",
    deliveredByName: "Warehouse Driver",
    status: "in_progress",
    version: 1,
    estimatedTotals: { boxes: 20, pallets: 1 },
    actualTotals: { assigned: 20, returned: 0, loss: 0, pending: 20, output: 0 },
    evidenceRefs: [],
    createdBy: pilotUser.uid,
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });

  await batchRef.collection("lines").doc("line-1").set({
    productId: "prod-agua-mineral",
    lotKey: "LOT-1",
    expiryKey: "2027-01-01",
    trackingKey: TRACKING_KEY,
    estimatedBoxes: 20,
    estimatedPallets: 1,
    assignedBoxes: 20,
    returnedBoxes: 0,
    approvedLossBoxes: 0,
    pendingBoxes: 20,
    outputBoxes: 0,
  });

  await batchRef.collection("assignments").doc(fixture.assignmentId).set({
    assignmentId: fixture.assignmentId,
    organizationId: ORG_ID,
    warehouseId: PILOT_WAREHOUSE_ID,
    batchId: fixture.batchId,
    sourcePalletId: "rec-001",
    sourceQr: fixture.sourceQr,
    trackingKey: TRACKING_KEY,
    sourceBoxes: 24,
    confirmedBoxes: 20,
    returnedBoxes: 0,
    status: "confirmed",
    actorUserId: pilotUser.uid,
    actorRole: "SUPERVISOR",
    correlationId: fixture.batchId,
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });
}

/** Invoke the real callable through the Functions Emulator. */
async function callRegisterReturn(
  idToken: string,
  payload: Record<string, unknown>,
): Promise<CallableOutcome> {
  const response = await fetch(FUNCTIONS_URL, {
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
    idempotencyKey: randomUUID(),
  };
}

async function batchDoc(fixture: Fixture) {
  return db.doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}`).get();
}

async function returnsOf(fixture: Fixture) {
  return db.collection(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/returns`).get();
}

async function ledgerOf(fixture: Fixture) {
  return db.collection(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/ledger`).get();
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
    "labeling-integration",
  );
  db = getFirestore(adminApp);

  pilotUser = await createAuthUser(`labeling-pilot-${Date.now()}@exepa.test`);
  otherWarehouseUser = await createAuthUser(`labeling-other-${Date.now()}@exepa.test`);
}, 120000);

afterAll(async () => {
  if (adminApp) await adminApp.delete();
});

describe("registerReturn callable (Functions + Firestore + Auth emulators)", () => {
  let fixture: Fixture;

  beforeEach(async () => {
    // Full isolation: every case starts from an empty organization and a fresh
    // batch/line/assignment triple with version 1.
    await db.recursiveDelete(db.doc(`organizations/${ORG_ID}`));
    await seedMembership(pilotUser.uid, "SUPERVISOR", PILOT_WAREHOUSE_ID);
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
    await seedBatchFixture(fixture);
  }, 60000);

  it("registers a return addressed by assignmentId and writes the nested audit trail", async () => {
    const outcome = await callRegisterReturn(pilotUser.idToken, {
      assignmentId: fixture.assignmentId,
      receivedBoxes: 20,
      expectedVersion: 1,
      idempotencyKey: fixture.idempotencyKey,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.data).toMatchObject({
      batchId: fixture.batchId,
      assignmentId: fixture.assignmentId,
      receivedBoxes: 20,
      shortageBoxes: 0,
      shortageReason: null,
      correlationId: fixture.batchId,
      version: 2,
      idempotent: false,
    });

    const returnId = String(outcome.data.returnId);
    const returnSnap = await db
      .doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/returns/${returnId}`)
      .get();
    expect(returnSnap.exists).toBe(true);
    expect(returnSnap.data()).toMatchObject({
      returnId,
      organizationId: ORG_ID,
      warehouseId: PILOT_WAREHOUSE_ID,
      batchId: fixture.batchId,
      assignmentId: fixture.assignmentId,
      sourceQr: fixture.sourceQr,
      trackingKey: TRACKING_KEY,
      receivedBoxes: 20,
      shortageBoxes: 0,
      status: "completed",
      actorUserId: pilotUser.uid,
      actorRole: "SUPERVISOR",
    });

    const assignmentSnap = await db
      .doc(
        `organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/assignments/${fixture.assignmentId}`,
      )
      .get();
    expect(assignmentSnap.data()?.returnedBoxes).toBe(20);

    const lineSnap = await db
      .doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/lines/line-1`)
      .get();
    expect(lineSnap.data()?.returnedBoxes).toBe(20);

    const batch = await batchDoc(fixture);
    expect(batch.data()?.version).toBe(2);
    expect(batch.data()?.actualTotals).toMatchObject({ returned: 20, pending: 0 });

    const ledger = await ledgerOf(fixture);
    expect(ledger.size).toBe(1);
    expect(ledger.docs[0].data()).toMatchObject({
      entityType: "labeling_return",
      entityId: returnId,
      action: "RETURN",
      actorUserId: pilotUser.uid,
      actorRole: "SUPERVISOR",
      correlationId: fixture.batchId,
      idempotencyKey: fixture.idempotencyKey,
      quantityDelta: -20,
      schemaVersion: 1,
    });

    expect((await discrepanciesOf(fixture)).size).toBe(0);

    // The return must live in the nested path, never as a sibling collection.
    const orgLevelReturns = await db.collection(`organizations/${ORG_ID}/returns`).get();
    expect(orgLevelReturns.size).toBe(0);
  });

  it("registers a return addressed by sourceQr and resolves the owning batch", async () => {
    const outcome = await callRegisterReturn(pilotUser.idToken, {
      sourceQr: fixture.sourceQr,
      receivedBoxes: 20,
      expectedVersion: 1,
      idempotencyKey: fixture.idempotencyKey,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.data).toMatchObject({
      batchId: fixture.batchId,
      assignmentId: fixture.assignmentId,
      receivedBoxes: 20,
      version: 2,
      idempotent: false,
    });

    const returns = await returnsOf(fixture);
    expect(returns.size).toBe(1);
    expect(returns.docs[0].data()?.assignmentId).toBe(fixture.assignmentId);
  });

  it("creates a nested discrepancy when the returned quantity is short", async () => {
    const outcome = await callRegisterReturn(pilotUser.idToken, {
      assignmentId: fixture.assignmentId,
      receivedBoxes: 15,
      shortageReason: "damaged_during_labeling",
      expectedVersion: 1,
      idempotencyKey: fixture.idempotencyKey,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.data).toMatchObject({
      receivedBoxes: 15,
      shortageBoxes: 5,
      shortageReason: "damaged_during_labeling",
      version: 2,
    });

    const discrepancies = await discrepanciesOf(fixture);
    expect(discrepancies.size).toBe(1);
    expect(discrepancies.docs[0].data()).toMatchObject({
      organizationId: ORG_ID,
      warehouseId: PILOT_WAREHOUSE_ID,
      batchId: fixture.batchId,
      trackingKey: TRACKING_KEY,
      type: "shortage",
      boxes: 5,
      reason: "damaged_during_labeling",
      status: "pending",
      reportedBy: pilotUser.uid,
    });

    const batch = await batchDoc(fixture);
    expect(batch.data()?.actualTotals).toMatchObject({ returned: 15, pending: 5 });
  });

  it("replays the same idempotency key without writing a second return", async () => {
    const payload = {
      assignmentId: fixture.assignmentId,
      receivedBoxes: 20,
      expectedVersion: 1,
      idempotencyKey: fixture.idempotencyKey,
    };

    const first = await callRegisterReturn(pilotUser.idToken, payload);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.idempotent).toBe(false);

    const second = await callRegisterReturn(pilotUser.idToken, payload);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.idempotent).toBe(true);
    expect(second.data.returnId).toBe(first.data.returnId);
    expect(second.data.version).toBe(first.data.version);

    expect((await returnsOf(fixture)).size).toBe(1);
    expect((await ledgerOf(fixture)).size).toBe(1);

    const idempotencySnap = await db
      .doc(`organizations/${ORG_ID}/labelingIdempotency/${fixture.idempotencyKey}`)
      .get();
    expect(idempotencySnap.exists).toBe(true);
    expect(idempotencySnap.data()).toMatchObject({
      kind: "labeling_register_return",
      operation: "registerReturn",
      resourceId: first.data.returnId,
      actorUserId: pilotUser.uid,
    });
  });

  it("rejects a stale expectedVersion with VERSION_CONFLICT and writes nothing", async () => {
    const outcome = await callRegisterReturn(pilotUser.idToken, {
      assignmentId: fixture.assignmentId,
      receivedBoxes: 20,
      expectedVersion: 7,
      idempotencyKey: fixture.idempotencyKey,
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("ABORTED");
    expect(outcome.error.message).toBe("VERSION_CONFLICT");

    expect((await returnsOf(fixture)).size).toBe(0);
    expect((await ledgerOf(fixture)).size).toBe(0);
    const batch = await batchDoc(fixture);
    expect(batch.data()?.version).toBe(1);
    expect(batch.data()?.actualTotals).toMatchObject({ returned: 0, pending: 20 });
  });

  it("denies a caller whose membership is scoped to another warehouse", async () => {
    const outcome = await callRegisterReturn(otherWarehouseUser.idToken, {
      assignmentId: fixture.assignmentId,
      receivedBoxes: 20,
      expectedVersion: 1,
      idempotencyKey: fixture.idempotencyKey,
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("PERMISSION_DENIED");
    expect(outcome.error.message).toBe("Warehouse access denied");

    expect((await returnsOf(fixture)).size).toBe(0);
    expect((await ledgerOf(fixture)).size).toBe(0);
    const batch = await batchDoc(fixture);
    expect(batch.data()?.version).toBe(1);
  });

  it("rejects a second completed return for the same source QR", async () => {
    const first = await callRegisterReturn(pilotUser.idToken, {
      assignmentId: fixture.assignmentId,
      receivedBoxes: 20,
      expectedVersion: 1,
      idempotencyKey: fixture.idempotencyKey,
    });
    expect(first.ok).toBe(true);

    const second = await callRegisterReturn(pilotUser.idToken, {
      assignmentId: fixture.assignmentId,
      receivedBoxes: 20,
      expectedVersion: 2,
      idempotencyKey: randomUUID(),
    });

    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error.status).toBe("ALREADY_EXISTS");
    expect(second.error.message).toBe("Return already registered for this QR");

    expect((await returnsOf(fixture)).size).toBe(1);
    expect((await ledgerOf(fixture)).size).toBe(1);
  });

  it("resolves the assignment through an organization-scoped collection group query", async () => {
    // Portable form: collection group + DATA field filters. Firestore rejects a
    // relative `__name__` filter on a collection group ("__key__ filter value
    // must be a Key"), which is why the callable filters `assignmentId`.
    const assignments = await db
      .collectionGroup("assignments")
      .where("organizationId", "==", ORG_ID)
      .where("assignmentId", "==", fixture.assignmentId)
      .get();

    expect(assignments.size).toBe(1);
    expect(assignments.docs[0].ref.path).toBe(
      `organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/assignments/${fixture.assignmentId}`,
    );
    expect(assignments.docs[0].data()?.batchId).toBe(fixture.batchId);

    // Guard for the rejected alternative: a relative document-id filter is not
    // a valid document path and the SDK refuses to build the query.
    expect(() =>
      db.collectionGroup("assignments").where("__name__", "==", fixture.assignmentId),
    ).toThrow(/valid document path|odd number of segments/);
  });
});
