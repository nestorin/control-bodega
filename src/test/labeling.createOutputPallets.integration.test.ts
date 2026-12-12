/**
 * Integration tests for the `createOutputPallets` callable.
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
const FUNCTIONS_URL = `http://127.0.0.1:5001/${PROJECT_ID}/${REGION}/createOutputPallets`;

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
  secondReturnId: string;
  idempotencyKey: string;
};
type CallableError = { status: string; message: string };
type CallableOutcome =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; httpStatus: number; error: CallableError };
type SourceAllocation = {
  type: string;
  refId: string;
  boxes: number;
  trackingKey: string;
};
type OutputPallet = {
  outputPalletId: string;
  outputQr: string;
  trackingKey: string;
  boxes: number;
  status: string;
  sourceAllocation: SourceAllocation[];
};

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

/** Batch + line + assignment + returns fixtures nested like the production shape. */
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
    actualTotals: { assigned: 20, returned: 20, loss: 0, pending: 0, output: 0 },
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
    returnedBoxes: 20,
    approvedLossBoxes: 0,
    pendingBoxes: 0,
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
    sourceBoxes: 20,
    confirmedBoxes: 20,
    returnedBoxes: 20,
    status: "confirmed",
    actorUserId: pilotUser.uid,
    actorRole: "SUPERVISOR",
    correlationId: fixture.batchId,
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });

  await batchRef.collection("returns").doc(fixture.returnId).set({
    returnId: fixture.returnId,
    organizationId: ORG_ID,
    warehouseId: PILOT_WAREHOUSE_ID,
    batchId: fixture.batchId,
    assignmentId: fixture.assignmentId,
    sourceQr: fixture.sourceQr,
    trackingKey: TRACKING_KEY,
    receivedBoxes: 16,
    workedBoxes: 0,
    shortageBoxes: 0,
    status: "completed",
    actorUserId: pilotUser.uid,
    actorRole: "SUPERVISOR",
    correlationId: fixture.batchId,
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });

  await batchRef
    .collection("returns")
    .doc(fixture.secondReturnId)
    .set({
      returnId: fixture.secondReturnId,
      organizationId: ORG_ID,
      warehouseId: PILOT_WAREHOUSE_ID,
      batchId: fixture.batchId,
      assignmentId: fixture.assignmentId,
      sourceQr: `${fixture.sourceQr}-B`,
      trackingKey: TRACKING_KEY,
      receivedBoxes: 4,
      workedBoxes: 0,
      shortageBoxes: 0,
      status: "completed",
      actorUserId: pilotUser.uid,
      actorRole: "SUPERVISOR",
      correlationId: fixture.batchId,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });
}

/** Invoke the real callable through the Functions Emulator. */
async function callCreateOutputPallets(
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
    returnId: `return-${unique}`,
    secondReturnId: `return-${unique}-b`,
    idempotencyKey: randomUUID(),
  };
}

/** The payload of one worked pallet backed by a single returned source. */
function outputPayload(
  fixture: Fixture,
  boxes: number,
  overrides: { refId?: string; expectedVersion?: number; idempotencyKey?: string } = {},
) {
  return {
    batchId: fixture.batchId,
    expectedVersion: overrides.expectedVersion ?? 1,
    idempotencyKey: overrides.idempotencyKey ?? fixture.idempotencyKey,
    outputs: [
      {
        trackingKey: TRACKING_KEY,
        boxes,
        sourceAllocation: [
          {
            type: "return",
            refId: overrides.refId ?? fixture.returnId,
            boxes,
          },
        ],
      },
    ],
  };
}

async function batchDoc(fixture: Fixture) {
  return db.doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}`).get();
}

async function outputPalletsOf(fixture: Fixture) {
  return db
    .collection(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/outputPallets`)
    .get();
}

async function ledgerOf(fixture: Fixture) {
  return db.collection(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/ledger`).get();
}

async function projectionOf(fixture: Fixture) {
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
    "labeling-output-pallets-integration",
  );
  db = getFirestore(adminApp);

  pilotUser = await createAuthUser(`labeling-output-${Date.now()}@exepa.test`);
  otherWarehouseUser = await createAuthUser(`labeling-output-other-${Date.now()}@exepa.test`);
}, 120000);

afterAll(async () => {
  if (adminApp) await adminApp.delete();
});

describe("createOutputPallets callable (Functions + Firestore + Auth emulators)", () => {
  let fixture: Fixture;

  beforeEach(async () => {
    // Full isolation: every case starts from an empty organization and a fresh
    // batch/line/assignment/return set with version 1.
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

  it("publishes an output pallet and writes the nested audit trail", async () => {
    const outcome = await callCreateOutputPallets(pilotUser.idToken, outputPayload(fixture, 10));

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.data).toMatchObject({
      batchId: fixture.batchId,
      correlationId: fixture.batchId,
      version: 2,
      idempotent: false,
    });

    const pallets = outcome.data.outputPallets as OutputPallet[];
    expect(pallets).toHaveLength(1);
    expect(pallets[0]).toMatchObject({
      outputQr: `TQR-${fixture.batchId}-001`,
      trackingKey: TRACKING_KEY,
      boxes: 10,
      status: "created",
      sourceAllocation: [
        { type: "return", refId: fixture.returnId, boxes: 10, trackingKey: TRACKING_KEY },
      ],
    });

    const palletSnap = await db
      .doc(
        `organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/outputPallets/${pallets[0].outputPalletId}`,
      )
      .get();
    expect(palletSnap.exists).toBe(true);
    expect(palletSnap.data()).toMatchObject({
      outputPalletId: pallets[0].outputPalletId,
      organizationId: ORG_ID,
      warehouseId: PILOT_WAREHOUSE_ID,
      batchId: fixture.batchId,
      outputQr: `TQR-${fixture.batchId}-001`,
      trackingKey: TRACKING_KEY,
      boxes: 10,
      status: "created",
      actorUserId: pilotUser.uid,
      actorRole: "SUPERVISOR",
    });

    const returnSnap = await db
      .doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/returns/${fixture.returnId}`)
      .get();
    expect(returnSnap.data()?.workedBoxes).toBe(10);

    const lineSnap = await db
      .doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/lines/line-1`)
      .get();
    expect(lineSnap.data()?.outputBoxes).toBe(10);
    expect(lineSnap.data()?.returnedBoxes).toBe(20);

    const batch = await batchDoc(fixture);
    expect(batch.data()?.version).toBe(2);
    expect(batch.data()?.actualTotals).toMatchObject({ output: 10, returned: 20, pending: 0 });
    expect(batch.data()?.status).toBe("in_progress");

    const ledger = await ledgerOf(fixture);
    expect(ledger.size).toBe(1);
    expect(ledger.docs[0].data()).toMatchObject({
      entityType: "labeling_output_pallet",
      entityId: pallets[0].outputPalletId,
      action: "OUTPUT_PALLET",
      trackingKey: TRACKING_KEY,
      actorUserId: pilotUser.uid,
      actorRole: "SUPERVISOR",
      correlationId: fixture.batchId,
      idempotencyKey: fixture.idempotencyKey,
      quantityDelta: -10,
      schemaVersion: 1,
    });

    const projection = await projectionOf(fixture);
    expect(projection.exists).toBe(true);
    expect(projection.data()).toMatchObject({
      organizationId: ORG_ID,
      warehouseId: PILOT_WAREHOUSE_ID,
      batchId: fixture.batchId,
      trackingKey: TRACKING_KEY,
      projectionId: PROJECTION_ID,
      receivedBoxes: 20,
      inLabelingBoxes: 0,
      workedBoxes: 10,
      ledgerCursor: ledger.docs[0].id,
    });

    const receipt = await db
      .doc(`organizations/${ORG_ID}/labelingIdempotency/${fixture.idempotencyKey}`)
      .get();
    expect(receipt.exists).toBe(true);
    expect(receipt.data()).toMatchObject({
      kind: "labeling_create_output_pallets",
      operation: "createOutputPallets",
      resourceId: fixture.batchId,
      actorUserId: pilotUser.uid,
    });
  });

  it("splits a returned balance into several output pallets with sequential QRs", async () => {
    const payload = {
      batchId: fixture.batchId,
      expectedVersion: 1,
      idempotencyKey: fixture.idempotencyKey,
      outputs: [
        {
          trackingKey: TRACKING_KEY,
          boxes: 10,
          sourceAllocation: [{ type: "return", refId: fixture.returnId, boxes: 10 }],
        },
        {
          trackingKey: TRACKING_KEY,
          boxes: 6,
          sourceAllocation: [{ type: "return", refId: fixture.returnId, boxes: 6 }],
        },
      ],
    };

    const outcome = await callCreateOutputPallets(pilotUser.idToken, payload);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const pallets = outcome.data.outputPallets as OutputPallet[];
    expect(pallets.map((pallet) => pallet.outputQr)).toEqual([
      `TQR-${fixture.batchId}-001`,
      `TQR-${fixture.batchId}-002`,
    ]);
    expect(new Set(pallets.map((pallet) => pallet.outputPalletId)).size).toBe(2);

    expect((await outputPalletsOf(fixture)).size).toBe(2);
    expect((await ledgerOf(fixture)).size).toBe(2);

    const returnSnap = await db
      .doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/returns/${fixture.returnId}`)
      .get();
    expect(returnSnap.data()?.workedBoxes).toBe(16);

    const projection = await projectionOf(fixture);
    expect(projection.data()?.workedBoxes).toBe(16);
  });

  it("merges two returned sources into one output pallet", async () => {
    const payload = {
      batchId: fixture.batchId,
      expectedVersion: 1,
      idempotencyKey: fixture.idempotencyKey,
      outputs: [
        {
          trackingKey: TRACKING_KEY,
          boxes: 10,
          sourceAllocation: [
            { type: "return", refId: fixture.returnId, boxes: 6 },
            { type: "return", refId: fixture.secondReturnId, boxes: 4 },
          ],
        },
      ],
    };

    const outcome = await callCreateOutputPallets(pilotUser.idToken, payload);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const pallets = outcome.data.outputPallets as OutputPallet[];
    expect(pallets).toHaveLength(1);
    expect(pallets[0].sourceAllocation).toHaveLength(2);
    expect((await outputPalletsOf(fixture)).size).toBe(1);
    expect((await ledgerOf(fixture)).size).toBe(1);

    const first = await db
      .doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/returns/${fixture.returnId}`)
      .get();
    expect(first.data()?.workedBoxes).toBe(6);
    const second = await db
      .doc(
        `organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/returns/${fixture.secondReturnId}`,
      )
      .get();
    expect(second.data()?.workedBoxes).toBe(4);
  });

  it("replays the same idempotency key without writing a second pallet", async () => {
    const payload = outputPayload(fixture, 10);

    const first = await callCreateOutputPallets(pilotUser.idToken, payload);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.idempotent).toBe(false);

    const second = await callCreateOutputPallets(pilotUser.idToken, payload);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.idempotent).toBe(true);
    expect(second.data.outputPallets).toEqual(first.data.outputPallets);
    expect(second.data.version).toBe(first.data.version);

    expect((await outputPalletsOf(fixture)).size).toBe(1);
    expect((await ledgerOf(fixture)).size).toBe(1);

    const batch = await batchDoc(fixture);
    expect(batch.data()?.version).toBe(2);
  });

  it("rejects an idempotency key reused with a different payload", async () => {
    const first = await callCreateOutputPallets(pilotUser.idToken, outputPayload(fixture, 10));
    expect(first.ok).toBe(true);

    const second = await callCreateOutputPallets(pilotUser.idToken, outputPayload(fixture, 8));

    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error.status).toBe("ALREADY_EXISTS");
    expect(second.error.message).toBe("IDEMPOTENCY_KEY_REUSED");
    expect((await outputPalletsOf(fixture)).size).toBe(1);
  });

  it("rejects a stale expectedVersion with VERSION_CONFLICT and writes nothing", async () => {
    const outcome = await callCreateOutputPallets(
      pilotUser.idToken,
      outputPayload(fixture, 10, { expectedVersion: 7 }),
    );

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("ABORTED");
    expect(outcome.error.message).toBe("VERSION_CONFLICT");

    expect((await outputPalletsOf(fixture)).size).toBe(0);
    expect((await ledgerOf(fixture)).size).toBe(0);
    const batch = await batchDoc(fixture);
    expect(batch.data()?.version).toBe(1);
    expect(batch.data()?.actualTotals).toMatchObject({ output: 0 });
  });

  it("denies a caller whose membership is scoped to another warehouse", async () => {
    const outcome = await callCreateOutputPallets(
      otherWarehouseUser.idToken,
      outputPayload(fixture, 10),
    );

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("PERMISSION_DENIED");
    expect(outcome.error.message).toBe("Warehouse access denied");

    expect((await outputPalletsOf(fixture)).size).toBe(0);
    expect((await ledgerOf(fixture)).size).toBe(0);
    const batch = await batchDoc(fixture);
    expect(batch.data()?.version).toBe(1);
  });

  it("denies a caller whose membership is not ACTIVE", async () => {
    await db.doc(`organizations/${ORG_ID}/users/${pilotUser.uid}`).update({ status: "INACTIVE" });

    const outcome = await callCreateOutputPallets(pilotUser.idToken, outputPayload(fixture, 10));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("FAILED_PRECONDITION");
    expect(outcome.error.message).toBe("Active organization membership required");

    expect((await outputPalletsOf(fixture)).size).toBe(0);
    expect((await ledgerOf(fixture)).size).toBe(0);
    const batch = await batchDoc(fixture);
    expect(batch.data()?.version).toBe(1);
  });

  it("denies a batch that belongs to another warehouse", async () => {
    await db
      .doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}`)
      .update({ warehouseId: OTHER_WAREHOUSE_ID });

    const outcome = await callCreateOutputPallets(pilotUser.idToken, outputPayload(fixture, 10));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("PERMISSION_DENIED");
    expect(outcome.error.message).toBe("Warehouse access denied");

    expect((await outputPalletsOf(fixture)).size).toBe(0);
    expect((await ledgerOf(fixture)).size).toBe(0);
  });

  it("writes nothing when one of several outputs is invalid", async () => {
    // The first output is valid, the second source has no returned balance.
    // The transaction must be rejected before the first write.
    await db
      .doc(
        `organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/returns/${fixture.secondReturnId}`,
      )
      .update({ workedBoxes: 4 });

    const payload = {
      batchId: fixture.batchId,
      expectedVersion: 1,
      idempotencyKey: fixture.idempotencyKey,
      outputs: [
        {
          trackingKey: TRACKING_KEY,
          boxes: 10,
          sourceAllocation: [{ type: "return", refId: fixture.returnId, boxes: 10 }],
        },
        {
          trackingKey: TRACKING_KEY,
          boxes: 4,
          sourceAllocation: [{ type: "return", refId: fixture.secondReturnId, boxes: 4 }],
        },
      ],
    };

    const outcome = await callCreateOutputPallets(pilotUser.idToken, payload);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("FAILED_PRECONDITION");
    expect(outcome.error.message).toBe("Source return has no returned balance");

    expect((await outputPalletsOf(fixture)).size).toBe(0);
    expect((await ledgerOf(fixture)).size).toBe(0);
    expect((await projectionOf(fixture)).exists).toBe(false);

    // Atomicity proof: the valid first output must not survive the failed one.
    const sourceReturn = await db
      .doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/returns/${fixture.returnId}`)
      .get();
    expect(sourceReturn.data()?.workedBoxes).toBe(0);
    const line = await db
      .doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/lines/line-1`)
      .get();
    expect(line.data()?.outputBoxes).toBe(0);

    const batch = await batchDoc(fixture);
    expect(batch.data()?.version).toBe(1);
    expect(batch.data()?.actualTotals).toMatchObject({ output: 0 });
  });

  it("rejects a source return that belongs to another batch", async () => {
    await db
      .doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/returns/${fixture.returnId}`)
      .update({ batchId: "batch-other" });

    const outcome = await callCreateOutputPallets(pilotUser.idToken, outputPayload(fixture, 10));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("INVALID_ARGUMENT");
    expect(outcome.error.message).toBe("Source return does not belong to the batch");

    expect((await outputPalletsOf(fixture)).size).toBe(0);
    expect((await ledgerOf(fixture)).size).toBe(0);
  });

  it("rejects a source return of another trackingKey", async () => {
    await db
      .doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/returns/${fixture.returnId}`)
      .update({ trackingKey: "prod-agua-mineral|LOT-9|2027-01-01" });

    const outcome = await callCreateOutputPallets(pilotUser.idToken, outputPayload(fixture, 10));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("INVALID_ARGUMENT");
    expect(outcome.error.message).toBe("Source return trackingKey does not match the output");

    expect((await outputPalletsOf(fixture)).size).toBe(0);
    expect((await ledgerOf(fixture)).size).toBe(0);
  });

  it("rejects a source without returned balance", async () => {
    const returnRef = db.doc(
      `organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/returns/${fixture.returnId}`,
    );
    await returnRef.update({ workedBoxes: 16 });

    const outcome = await callCreateOutputPallets(pilotUser.idToken, outputPayload(fixture, 10));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("FAILED_PRECONDITION");
    expect(outcome.error.message).toBe("Source return has no returned balance");

    expect((await outputPalletsOf(fixture)).size).toBe(0);
    expect((await ledgerOf(fixture)).size).toBe(0);
  });

  it("rejects a distribution that exceeds the returned balance", async () => {
    const returnRef = db.doc(
      `organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/returns/${fixture.returnId}`,
    );
    await returnRef.update({ receivedBoxes: 5 });

    const outcome = await callCreateOutputPallets(pilotUser.idToken, outputPayload(fixture, 10));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("INVALID_ARGUMENT");
    expect(outcome.error.message).toBe("Source return returned balance exceeded");

    expect((await outputPalletsOf(fixture)).size).toBe(0);
    expect((await ledgerOf(fixture)).size).toBe(0);
  });

  it("rejects a conservation violation for the trackingKey", async () => {
    const lineRef = db.doc(
      `organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/lines/line-1`,
    );
    await lineRef.update({ returnedBoxes: 5 });

    const outcome = await callCreateOutputPallets(pilotUser.idToken, outputPayload(fixture, 10));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("INVALID_ARGUMENT");
    expect(outcome.error.message).toBe("Conservation violated for trackingKey");

    expect((await outputPalletsOf(fixture)).size).toBe(0);
    expect((await ledgerOf(fixture)).size).toBe(0);
  });

  it("rejects an output QR already used by a source assignment", async () => {
    await db
      .doc(
        `organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/assignments/${fixture.assignmentId}`,
      )
      .update({ sourceQr: `TQR-${fixture.batchId}-001` });

    const outcome = await callCreateOutputPallets(pilotUser.idToken, outputPayload(fixture, 10));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("ALREADY_EXISTS");
    expect(outcome.error.message).toBe("Output QR already exists");

    expect((await outputPalletsOf(fixture)).size).toBe(0);
    expect((await ledgerOf(fixture)).size).toBe(0);
  });

  it("rejects an output QR already used by an existing output pallet", async () => {
    // The batch already holds one pallet, so the generated sequence would be
    // `TQR-{batchId}-002`: the pre-seeded pallet already owns that QR.
    await db
      .doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/outputPallets/existing-1`)
      .set({
        outputPalletId: "existing-1",
        organizationId: ORG_ID,
        warehouseId: PILOT_WAREHOUSE_ID,
        batchId: fixture.batchId,
        outputQr: `TQR-${fixture.batchId}-002`,
        trackingKey: TRACKING_KEY,
        boxes: 4,
        sourceAllocation: [],
        status: "created",
        actorUserId: pilotUser.uid,
        actorRole: "SUPERVISOR",
        correlationId: fixture.batchId,
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
      });

    const outcome = await callCreateOutputPallets(pilotUser.idToken, outputPayload(fixture, 10));

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("ALREADY_EXISTS");
    expect(outcome.error.message).toBe("Output QR already exists");

    // Only the pre-seeded pallet survives: the rejected call wrote nothing.
    expect((await outputPalletsOf(fixture)).size).toBe(1);
    expect((await ledgerOf(fixture)).size).toBe(0);
    expect((await projectionOf(fixture)).exists).toBe(false);
    const batch = await batchDoc(fixture);
    expect(batch.data()?.version).toBe(1);
    expect(batch.data()?.actualTotals).toMatchObject({ output: 0 });
  });

  it("rejects an assignment source allocation", async () => {
    const payload = outputPayload(fixture, 10);
    (payload.outputs[0].sourceAllocation[0] as { type: string }).type = "assignment";

    const outcome = await callCreateOutputPallets(pilotUser.idToken, payload);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.status).toBe("INVALID_ARGUMENT");
    expect(outcome.error.message).toBe("sourceAllocation type must be return");

    expect((await outputPalletsOf(fixture)).size).toBe(0);
    expect((await ledgerOf(fixture)).size).toBe(0);
  });
});
