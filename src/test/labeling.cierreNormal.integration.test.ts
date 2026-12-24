/**
 * Fase A — cierre NORMAL de Etiquetado contra los emuladores (Auth + Firestore
 * + Functions + App Check lab).
 *
 * Reproduce el lote piloto con datos ficticios: 1 línea, 48 asignadas,
 * 48 devueltas, 0 pérdidas aprobadas, 0 salidas.
 *
 * Lo que verifica, con el servidor como autoridad:
 *  1. `createOutputPallets` funciona desde `reconciling` (era el bloqueo:
 *     el gate solo admitía `in_progress`);
 *  2. doble envío con la MISMA clave de idempotencia => replay, UNA sola
 *     tarima de salida, sin cajas duplicadas;
 *  3. reintento con clave distinta y versión obsoleta => VERSION_CONFLICT y
 *     CERO escrituras;
 *  4. la regla por línea `assigned - approvedLoss - output = 0` sigue
 *     bloqueando el cierre mientras falten salidas (no se debilitó);
 *  5. cierre `closed_reconciled` con 48/48/0/0/48, proyección plana
 *     `workedBoxes = 48` y persistencia tras "recarga" (relectura).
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
const TRACKING_KEY = "CL0201|QA-HERMES-2212-FINAL|2027-08-31";
const PROJECTION_ID = `${PILOT_WAREHOUSE_ID}_${TRACKING_KEY.replace(/\|/g, "__")}`;
const BOXES = 48;

process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_EMULATOR_HOST;

type AuthUser = { uid: string; idToken: string; email: string };
type Fixture = { batchId: string; assignmentId: string; sourceQr: string; returnId: string };
type CallableError = { status: string; message: string };
type CallableOutcome =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; httpStatus: number; error: CallableError };

let adminApp: App;
let db: Firestore;
let appCheckToken = "";
let operatorUser: AuthUser;

async function createAuthUser(email: string): Promise<AuthUser> {
  const response = await fetch(
    `${AUTH_EMULATOR_URL}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "test123456", returnSecureToken: true }),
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

async function call(name: string, idToken: string, payload: Record<string, unknown>) {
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
      ok: false as const,
      httpStatus: response.status,
      error: body.error ?? { status: "UNKNOWN", message: JSON.stringify(body) },
    };
  }
  return { ok: true as const, data: body.result ?? {} };
}

function newFixture(): Fixture {
  return {
    batchId: `batch-cierre-${randomUUID()}`,
    assignmentId: `assignment-${randomUUID()}`,
    sourceQr: `SRC-${randomUUID()}`,
    returnId: `return-${randomUUID()}`,
  };
}

/**
 * Seeds the exact pilot state: in_progress, 48 assigned, 48 returned,
 * 0 approved loss, 0 output, version 1 — pending 0, difference 48.
 */
async function seedPilotBatch(fixture: Fixture) {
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
    estimatedTotals: { boxes: BOXES, pallets: 1 },
    actualTotals: { assigned: 0, returned: 0, loss: 0, pending: 0, output: 0 },
    evidenceRefs: [],
    createdBy: operatorUser.uid,
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });

  await batchRef.collection("lines").doc("line-1").set({
    productId: "prod-agua-mineral",
    lotKey: "LOT-1",
    expiryKey: "2027-08-31",
    trackingKey: TRACKING_KEY,
    batchId: fixture.batchId,
    estimatedBoxes: BOXES,
    estimatedPallets: 1,
    assignedBoxes: BOXES,
    returnedBoxes: BOXES,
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
    sourceBoxes: BOXES,
    confirmedBoxes: BOXES,
    returnedBoxes: BOXES,
    status: "confirmed",
    actorUserId: operatorUser.uid,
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
    receivedBoxes: BOXES,
    workedBoxes: 0,
    shortageBoxes: 0,
    status: "completed",
    actorUserId: operatorUser.uid,
    actorRole: "SUPERVISOR",
    correlationId: fixture.batchId,
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  });
}

function newFixtureId(): string {
  return randomUUID();
}

async function batchData(fixture: Fixture) {
  const snap = await db.doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}`).get();
  return snap.data() as Record<string, any>;
}

async function lineData(fixture: Fixture) {
  const snap = await db
    .doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/lines/line-1`)
    .get();
  return snap.data() as Record<string, any>;
}

async function returnData(fixture: Fixture) {
  const snap = await db
    .doc(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/returns/${fixture.returnId}`)
    .get();
  return snap.data() as Record<string, any>;
}

async function outputPalletsOf(fixture: Fixture) {
  return db
    .collection(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/outputPallets`)
    .get();
}

async function ledgerOf(fixture: Fixture) {
  return db.collection(`organizations/${ORG_ID}/labelingBatches/${fixture.batchId}/ledger`).get();
}

async function reconcile(fixture: Fixture, expectedVersion: number, key = newFixtureId()) {
  return call("reconcileLabelingBatch", operatorUser.idToken, {
    batchId: fixture.batchId,
    expectedVersion,
    idempotencyKey: key,
  });
}

function outputPayload(fixture: Fixture, expectedVersion: number, key: string) {
  return {
    batchId: fixture.batchId,
    expectedVersion,
    idempotencyKey: key,
    outputs: [
      {
        trackingKey: TRACKING_KEY,
        boxes: BOXES,
        sourceAllocation: [{ type: "return", refId: fixture.returnId, boxes: BOXES }],
      },
    ],
  };
}

async function createOutputs(fixture: Fixture, expectedVersion: number, key: string) {
  return call(
    "createOutputPallets",
    operatorUser.idToken,
    outputPayload(fixture, expectedVersion, key),
  );
}

async function close(fixture: Fixture, expectedVersion: number, key = newFixtureId()) {
  return call("closeLabelingBatch", operatorUser.idToken, {
    batchId: fixture.batchId,
    expectedVersion,
    idempotencyKey: key,
    resolution: { type: "reconciled" },
  });
}

async function detail(fixture: Fixture) {
  return call("getLabelingBatchDetail", operatorUser.idToken, {
    batchId: fixture.batchId,
    pageSize: 100,
  });
}

/** The per-line invariant, computed from the persisted documents. */
function assertPerLineRule(line: Record<string, any>) {
  expect(line.assignedBoxes - line.approvedLossBoxes - line.outputBoxes).toBe(0);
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
    "labeling-cierre-normal-integration",
  );
  db = getFirestore(adminApp);

  operatorUser = await createAuthUser(`labeling-cierre-${Date.now()}@exepa.test`);
}, 120000);

afterAll(async () => {
  await adminApp?.delete();
}, 30000);

describe("Fase A — cierre normal de Etiquetado (emuladores)", () => {
  let fixture: Fixture;

  beforeEach(async () => {
    await db.recursiveDelete(db.doc(`organizations/${ORG_ID}`));
    fixture = newFixture();
    await db.doc(`organizations/${ORG_ID}/users/${operatorUser.uid}`).set({
      userId: operatorUser.uid,
      organizationId: ORG_ID,
      role: "GERENTE_ALMACEN",
      status: "ACTIVE",
      warehouseId: PILOT_WAREHOUSE_ID,
    });
    await db.doc(`organizations/${ORG_ID}/warehouses/${PILOT_WAREHOUSE_ID}`).set({
      id: PILOT_WAREHOUSE_ID,
      organizationId: ORG_ID,
      name: "Piloto 1",
      active: true,
    });
    await seedPilotBatch(fixture);
  });

  it("creates the output pallets from reconciling and closes 48/48, persisting after reload", async () => {
    // 1. reconcile: in_progress -> reconciling (pending 0, difference 48)
    const rec = await reconcile(fixture, 1);
    expect(rec.ok).toBe(true);
    expect(rec.ok && rec.data.status).toBe("reconciling");
    expect(rec.ok && rec.data.version).toBe(2);

    let line = await lineData(fixture);
    expect(line.assignedBoxes).toBe(BOXES);
    expect(line.returnedBoxes).toBe(BOXES);
    expect(line.outputBoxes).toBe(0);
    expect(line.pendingBoxes).toBe(0);
    expect(line.differenceBoxes).toBe(BOXES);

    // 2. the blocked step: output pallets while reconciling
    const key = newFixtureId();
    const created = await createOutputs(fixture, 2, key);
    expect(created.ok).toBe(true);
    expect(created.ok && created.data.version).toBe(3);
    expect(created.ok && created.data.idempotent).toBe(false);

    const pallets = await outputPalletsOf(fixture);
    expect(pallets.size).toBe(1);
    expect(pallets.docs[0].data().boxes).toBe(BOXES);
    expect(pallets.docs[0].data().outputQr).toBe(`TQR-${fixture.batchId}-001`);

    line = await lineData(fixture);
    expect(line.outputBoxes).toBe(BOXES);
    // createOutputPallets refreshes outputBoxes but not the denormalized
    // `differenceBoxes` snapshot (reconcile and close are its only writers);
    // nothing reads that snapshot — the server recomputes the difference from
    // the raw fields — and close rewrites it to 0 below.
    expect(line.differenceBoxes).toBe(BOXES); // stale snapshot, by design
    assertPerLineRule(line); // assigned - approvedLoss - output === 0

    const ret = await returnData(fixture);
    expect(ret.workedBoxes).toBe(BOXES);

    // 3. close as reconciled
    const closed = await close(fixture, 3);
    expect(closed.ok).toBe(true);
    expect(closed.ok && closed.data.status).toBe("closed_reconciled");

    const batch = await batchData(fixture);
    expect(batch.status).toBe("closed_reconciled");
    expect(batch.version).toBe(4);
    expect(batch.actualTotals).toMatchObject({
      assigned: BOXES,
      returned: BOXES,
      loss: 0,
      pending: 0,
      output: BOXES,
    });

    line = await lineData(fixture);
    assertPerLineRule(line);
    expect(line.pendingBoxes).toBe(0);
    expect(line.differenceBoxes).toBe(0);

    // output pallets are published
    const published = await outputPalletsOf(fixture);
    expect(published.size).toBe(1);
    expect(published.docs[0].data().status).toBe("published");

    // flat projection published only at close
    const projection = await db
      .doc(`organizations/${ORG_ID}/labelingProjections/${PROJECTION_ID}`)
      .get();
    expect(projection.exists).toBe(true);
    expect(projection.data()?.workedBoxes).toBe(BOXES);
    expect(projection.data()?.lastClosedBatchId).toBe(fixture.batchId);

    const ledger = await ledgerOf(fixture);
    const closeEvents = ledger.docs.filter((d) => (d.data() as any).action === "CLOSE");
    expect(closeEvents).toHaveLength(1);
    expect(closeEvents[0].data().quantityDelta).toBe(BOXES);

    // 4. "reload": the server still reports the same numbers
    const reloaded = await detail(fixture);
    expect(reloaded.ok).toBe(true);
    if (reloaded.ok) {
      const batchDetail = reloaded.data.batch as Record<string, any>;
      expect(batchDetail.status).toBe("closed_reconciled");
      expect(batchDetail.version).toBe(4);
      expect(batchDetail.actualTotals).toMatchObject({
        assigned: BOXES,
        returned: BOXES,
        loss: 0,
        pending: 0,
        output: BOXES,
      });
      const lines = reloaded.data.lines as Array<Record<string, any>>;
      expect(lines).toHaveLength(1);
      expect(lines[0].assignedBoxes).toBe(BOXES);
      expect(lines[0].returnedBoxes).toBe(BOXES);
      expect(lines[0].outputBoxes).toBe(BOXES);
      expect(lines[0].pendingBoxes).toBe(0);
      assertPerLineRule(lines[0]);
      expect(reloaded.data.outputPallets).toHaveLength(1);
    }
  }, 120000);

  it("replays a double submit with the same idempotency key: one pallet, no duplicate boxes", async () => {
    expect((await reconcile(fixture, 1)).ok).toBe(true);

    const key = newFixtureId();
    const first = await createOutputs(fixture, 2, key);
    expect(first.ok).toBe(true);

    // Exact same payload + key => the stored receipt replays.
    const second = await createOutputs(fixture, 2, key);
    expect(second.ok).toBe(true);
    expect(second.ok && second.data.idempotent).toBe(true);
    expect(second.ok && second.data.version).toBe(3);

    const pallets = await outputPalletsOf(fixture);
    expect(pallets.size).toBe(1);

    const line = await lineData(fixture);
    expect(line.outputBoxes).toBe(BOXES); // not 96
    expect(assertPerLineRule(line)).toBeUndefined();

    const ret = await returnData(fixture);
    expect(ret.workedBoxes).toBe(BOXES); // not 96

    const batch = await batchData(fixture);
    expect(batch.version).toBe(3); // one bump, not two

    const ledger = await ledgerOf(fixture);
    const outputs = ledger.docs.filter((d) => (d.data() as any).action === "OUTPUT_PALLET");
    expect(outputs).toHaveLength(1);
  }, 120000);

  it("rejects a stale retry with a fresh key with VERSION_CONFLICT and zero writes", async () => {
    expect((await reconcile(fixture, 1)).ok).toBe(true);

    const first = await createOutputs(fixture, 2, newFixtureId());
    expect(first.ok).toBe(true);

    // A second click that raced past the client guard: same stale version,
    // different key.
    const stale = await createOutputs(fixture, 2, newFixtureId());
    expect(stale.ok).toBe(false);
    expect(!stale.ok && stale.error.status).toBe("ABORTED");
    expect(!stale.ok && stale.error.message).toBe("VERSION_CONFLICT");

    const pallets = await outputPalletsOf(fixture);
    expect(pallets.size).toBe(1);
    const line = await lineData(fixture);
    expect(line.outputBoxes).toBe(BOXES);
    const batch = await batchData(fixture);
    expect(batch.version).toBe(3);
  }, 120000);

  it("keeps the per-line rule: closing with 0 outputs still fails with unresolved differences", async () => {
    expect((await reconcile(fixture, 1)).ok).toBe(true);

    // The original symptom of the blocked batch, before any output existed.
    const closed = await close(fixture, 2);
    expect(closed.ok).toBe(false);
    expect(!closed.ok && closed.error.status).toBe("FAILED_PRECONDITION");
    expect(!closed.ok && closed.error.message).toBe("Batch has unresolved differences");

    const batch = await batchData(fixture);
    expect(batch.status).toBe("reconciling"); // unchanged, no partial write

    // The line still fails the per-line rule, which is what blocks the close.
    const line = await lineData(fixture);
    expect(line.assignedBoxes - line.approvedLossBoxes - line.outputBoxes).toBe(BOXES);
  }, 120000);

  it("refuses to create output pallets once the batch is closed", async () => {
    expect((await reconcile(fixture, 1)).ok).toBe(true);
    expect((await createOutputs(fixture, 2, newFixtureId())).ok).toBe(true);
    expect((await close(fixture, 3)).ok).toBe(true);

    const late = await createOutputs(fixture, 4, newFixtureId());
    expect(late.ok).toBe(false);
    expect(!late.ok && late.error.status).toBe("FAILED_PRECONDITION");

    const pallets = await outputPalletsOf(fixture);
    expect(pallets.size).toBe(1);
  }, 120000);
});
