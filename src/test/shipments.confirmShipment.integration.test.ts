import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { cert, initializeApp, type App } from "firebase-admin/app";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const PROJECT_ID = process.env.LABELING_INTEGRATION_PROJECT_ID || "demo-exepa-dev";
const REGION = process.env.LABELING_INTEGRATION_REGION || "us-central1";
const ORG_ID = "org_exepa_001";
const WAREHOUSE_ID = "wh_tehuacan_1";
const AUTH_EMULATOR_URL = "http://127.0.0.1:9100";
const FUNCTIONS_URL = `http://127.0.0.1:5001/${PROJECT_ID}/${REGION}/confirm_shipment`;
const SPLIT_FUNCTIONS_URL = `http://127.0.0.1:5001/${PROJECT_ID}/${REGION}/split_shipment_pallet`;
const CANCEL_FUNCTIONS_URL = `http://127.0.0.1:5001/${PROJECT_ID}/${REGION}/cancel_shipment`;

if (!PROJECT_ID.startsWith("demo-")) {
  throw new Error(`Shipment integration tests require a demo-* project; got ${PROJECT_ID}`);
}
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8082";

type Fixture = {
  uid: string;
  idToken: string;
  shipmentId: string;
  operationId: string;
  palletId: string;
  palletQr: string;
  receptionId: string;
  movementId: string;
  lotProjectionId: string;
  planId: string;
};
type CallableResponse = {
  ok: boolean;
  status: number;
  result?: Record<string, unknown>;
  error?: { status?: string; message?: string };
};

let adminApp: App;
let db: Firestore;
let appCheckToken = "";
const fixtures: Fixture[] = [];

function uniqueId(prefix: string) {
  return `${prefix}-${randomUUID().replace(/-/g, "")}`;
}

function lotProjectionId(productId: string, lot: string, expiryDate: string) {
  const key = [WAREHOUSE_ID, productId, lot, expiryDate].join("\0");
  return `lot-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
}

async function createAuthUser(): Promise<{ uid: string; idToken: string }> {
  const response = await fetch(
    `${AUTH_EMULATOR_URL}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: `${uniqueId("shipment-test")}@exepa.test`,
        password: "test123456",
        returnSecureToken: true,
      }),
    },
  );
  const body = (await response.json()) as { localId?: string; idToken?: string; error?: unknown };
  if (!response.ok || !body.localId || !body.idToken) {
    throw new Error(`Auth Emulator signup failed (${response.status}): ${JSON.stringify(body)}`);
  }
  return { uid: body.localId, idToken: body.idToken };
}

async function seedFixture(
  requestedBoxes: number,
  sourceBoxes = 48,
  sourceScanned = true,
  shipmentPalletCount = 1,
): Promise<Fixture> {
  const user = await createAuthUser();
  const fixture: Fixture = {
    ...user,
    shipmentId: uniqueId("shipment"),
    operationId: uniqueId("confirm"),
    palletId: uniqueId("pallet"),
    palletQr: `TQR-${uniqueId("qr")}`,
    receptionId: uniqueId("reception"),
    movementId: uniqueId("opening-stock"),
    lotProjectionId: lotProjectionId("product-emulator-fixture", uniqueId("lot"), "2027-01-01"),
    planId: uniqueId("plan"),
  };
  // The pallet's traceability lot must match the deterministic projection ID.
  const lot = fixture.lotProjectionId.slice(0, 20);
  fixture.lotProjectionId = lotProjectionId("product-emulator-fixture", lot, "2027-01-01");
  fixtures.push(fixture);

  await db.doc(`organizations/${ORG_ID}/users/${fixture.uid}`).set({
    userId: fixture.uid,
    organizationId: ORG_ID,
    role: "ADMIN",
    status: "ACTIVE",
  });
  await db.doc(`organizations/${ORG_ID}/shipments/${fixture.shipmentId}`).set({
    id: fixture.shipmentId,
    organizationId: ORG_ID,
    warehouseId: WAREHOUSE_ID,
    status: "IN_PROGRESS",
    approvedPlanId: fixture.planId,
    planStatus: "APPROVED",
    lines: [
      {
        productId: "product-emulator-fixture",
        quantity: shipmentPalletCount,
        unit: "cajas",
        requestedBoxes,
        palletsScanned: sourceScanned ? [fixture.palletQr] : [],
      },
    ],
    evidencePhotos: {
      loadedTrailer: [
        `organizations/${ORG_ID}/warehouses/${WAREHOUSE_ID}/shipments/${fixture.shipmentId}/evidence/loaded.jpg`,
      ],
      trailerBox: `organizations/${ORG_ID}/warehouses/${WAREHOUSE_ID}/shipments/${fixture.shipmentId}/evidence/trailer.jpg`,
      internalSeal: `organizations/${ORG_ID}/warehouses/${WAREHOUSE_ID}/shipments/${fixture.shipmentId}/evidence/internal.jpg`,
      externalSeal: `organizations/${ORG_ID}/warehouses/${WAREHOUSE_ID}/shipments/${fixture.shipmentId}/evidence/external.jpg`,
      signedDocument: `organizations/${ORG_ID}/warehouses/${WAREHOUSE_ID}/shipments/${fixture.shipmentId}/evidence/signed.jpg`,
      invoice: `organizations/${ORG_ID}/warehouses/${WAREHOUSE_ID}/shipments/${fixture.shipmentId}/evidence/invoice.jpg`,
      carrier: "Emulator Test Carrier",
    },
  });
  await db
    .doc(
      `organizations/${ORG_ID}/warehouses/${WAREHOUSE_ID}/receptions/${fixture.receptionId}/pallets/${fixture.palletId}`,
    )
    .set({
      id: fixture.palletId,
      qrIdentifier: fixture.palletQr,
      organizationId: ORG_ID,
      warehouseId: WAREHOUSE_ID,
      productId: "product-emulator-fixture",
      productName: "Shipment emulator product",
      quantity: sourceBoxes,
      unit: "cajas",
      lot,
      expiryDate: "2027-01-01",
      receptionId: fixture.receptionId,
      status: "STORED",
    });
  await db.doc(`organizations/${ORG_ID}/inventory_movements/${fixture.movementId}`).set({
    organizationId: ORG_ID,
    warehouseId: WAREHOUSE_ID,
    productId: "product-emulator-fixture",
    movementType: "RECEIPT",
    direction: "IN",
    quantity: 100,
  });
  await db.doc(`organizations/${ORG_ID}/lotes_caducidades/${fixture.lotProjectionId}`).set({
    organizationId: ORG_ID,
    warehouseId: WAREHOUSE_ID,
    productId: "product-emulator-fixture",
    lot,
    expiryDate: "2027-01-01",
    cajas: 100,
  });
  await db.doc(`organizations/${ORG_ID}/shipmentPlans/${fixture.planId}`).set({
    organizationId: ORG_ID,
    shipmentId: fixture.shipmentId,
    status: "APPROVED",
    proposedOutboundPallets: [
      {
        sequence: 1,
        productId: "product-emulator-fixture",
        plannedBoxes: requestedBoxes,
        sourceAllocations: [
          {
            sourceQrIdentifier: fixture.palletQr,
            productId: "product-emulator-fixture",
            lot,
            expiryDate: "2027-01-01",
            boxes: requestedBoxes,
          },
        ],
      },
    ],
  });
  await db.doc(`organizations/${ORG_ID}/shipmentReservations/res-${fixture.planId}`).set({
    organizationId: ORG_ID,
    shipmentId: fixture.shipmentId,
    planId: fixture.planId,
    warehouseId: WAREHOUSE_ID,
    productId: "product-emulator-fixture",
    sourcePalletId: fixture.palletId,
    sourceQrIdentifier: fixture.palletQr,
    reservedBoxes: requestedBoxes,
    lot,
    expiryDate: "2027-01-01",
    status: "ACTIVE",
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
  });
  return fixture;
}

async function invokeCallable(
  url: string,
  fixture: Fixture,
  data: Record<string, unknown>,
): Promise<CallableResponse> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${fixture.idToken}`,
      "X-Firebase-AppCheck": appCheckToken,
    },
    body: JSON.stringify({ data }),
  });
  const body = (await response.json().catch(() => ({}))) as {
    result?: Record<string, unknown>;
    error?: { status?: string; message?: string };
  };
  return { ok: response.ok, status: response.status, ...body };
}

async function confirm(fixture: Fixture): Promise<CallableResponse> {
  return invokeCallable(FUNCTIONS_URL, fixture, {
    shipmentId: fixture.shipmentId,
    operationId: fixture.operationId,
  });
}

async function split(fixture: Fixture, pickedBoxes: number, operationId = uniqueId("split")) {
  return invokeCallable(SPLIT_FUNCTIONS_URL, fixture, {
    shipmentId: fixture.shipmentId,
    sourceQrIdentifier: fixture.palletQr,
    pickedBoxes,
    operationId,
  });
}

async function cancel(fixture: Fixture, operationId = uniqueId("cancel")) {
  return invokeCallable(CANCEL_FUNCTIONS_URL, fixture, {
    shipmentId: fixture.shipmentId,
    operationId,
  });
}

async function cleanupFixture(fixture: Fixture) {
  const shipmentPath = `organizations/${ORG_ID}/shipments/${fixture.shipmentId}`;
  const palletPath = `organizations/${ORG_ID}/warehouses/${WAREHOUSE_ID}/receptions/${fixture.receptionId}/pallets/${fixture.palletId}`;
  const paths = [
    `organizations/${ORG_ID}/users/${fixture.uid}`,
    shipmentPath,
    `organizations/${ORG_ID}/shipment_confirmations/${fixture.shipmentId}`,
    `organizations/${ORG_ID}/inventory_movements/${fixture.movementId}`,
    `organizations/${ORG_ID}/lotes_caducidades/${fixture.lotProjectionId}`,
    palletPath,
    `organizations/${ORG_ID}/inventory_locks/${WAREHOUSE_ID}_product-emulator-fixture`,
    `organizations/${ORG_ID}/shipment_cancellations/${fixture.shipmentId}`,
    `organizations/${ORG_ID}/shipment_confirmation_claims/${fixture.shipmentId}`,
    `organizations/${ORG_ID}/shipmentPlans/${fixture.planId}`,
    `organizations/${ORG_ID}/shipmentReservations/res-${fixture.planId}`,
  ];
  const splitOperations = await db
    .collection(`organizations/${ORG_ID}/shipment_split_operations`)
    .where("shipmentId", "==", fixture.shipmentId)
    .get();
  paths.push(...splitOperations.docs.map((document) => document.ref.path));
  const confirmationMovements = await db
    .collection(`organizations/${ORG_ID}/inventory_movements`)
    .where("operationId", "==", fixture.operationId)
    .get();
  paths.push(...confirmationMovements.docs.map((document) => document.ref.path));
  const confirmationOperations = await db
    .collection(`organizations/${ORG_ID}/shipment_confirm_operations`)
    .where("shipmentId", "==", fixture.shipmentId)
    .get();
  paths.push(...confirmationOperations.docs.map((document) => document.ref.path));
  for (const collection of ["audit_events"]) {
    const audit = await db
      .collection(`organizations/${ORG_ID}/${collection}`)
      .where("entityId", "==", fixture.shipmentId)
      .get();
    paths.push(...audit.docs.map((document) => document.ref.path));
  }
  await db.recursiveDelete(db.doc(shipmentPath));
  await db.recursiveDelete(db.doc(palletPath));
  await db.recursiveDelete(db.doc(`organizations/${ORG_ID}/receptions/${fixture.receptionId}`));
  await db.recursiveDelete(db.doc(`organizations/${ORG_ID}/users/${fixture.uid}`));
  await db.recursiveDelete(
    db.doc(`organizations/${ORG_ID}/shipment_confirmations/${fixture.shipmentId}`),
  );
  await db.recursiveDelete(
    db.doc(`organizations/${ORG_ID}/inventory_movements/${fixture.movementId}`),
  );
  await db.recursiveDelete(
    db.doc(`organizations/${ORG_ID}/lotes_caducidades/${fixture.lotProjectionId}`),
  );
  for (const path of paths) await db.doc(path).delete();
  await db.recursiveDelete(
    db.doc(`organizations/${ORG_ID}/inventory_locks/${WAREHOUSE_ID}_product-emulator-fixture`),
  );
  await db.recursiveDelete(
    db.doc(`organizations/${ORG_ID}/shipment_cancellations/${fixture.shipmentId}`),
  );
  for (const splitOperation of splitOperations.docs) await splitOperation.ref.delete();
  for (const movement of confirmationMovements.docs) await movement.ref.delete();
  for (const auditPath of paths.filter((path) => path.includes("/audit_events/"))) {
    await db.doc(auditPath).delete();
  }
  const authCleanup = await fetch(
    `${AUTH_EMULATOR_URL}/identitytoolkit.googleapis.com/v1/accounts:delete?key=fake-api-key`,
    {
      // A deleted emulator account returns 200; fail cleanup rather than leaving
      // disposable identities behind in the local Auth Emulator.
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: fixture.idToken }),
    },
  );
  if (!authCleanup.ok) {
    throw new Error(
      `Auth Emulator fixture cleanup failed (${authCleanup.status}): ${await authCleanup.text()}`,
    );
  }
  const remaining = await Promise.all(paths.map((path) => db.doc(path).get()));
  const leftovers = paths.filter((_, index) => remaining[index].exists);
  if (leftovers.length)
    throw new Error(`Emulator fixture cleanup left documents: ${leftovers.join(", ")}`);
}

beforeAll(async () => {
  if (!PROJECT_ID.startsWith("demo-")) throw new Error("Refusing non-demo Firebase project");
  const tokenFile = process.env.APPCheck_TOKEN_FILE;
  if (!tokenFile)
    throw new Error("APPCheck_TOKEN_FILE missing; use the local App Check lab runner");
  appCheckToken = readFileSync(tokenFile, "utf8").trim();
  const { privateKey } = (await import("node:crypto")).generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  adminApp = initializeApp(
    {
      projectId: PROJECT_ID,
      credential: cert({
        projectId: PROJECT_ID,
        clientEmail: `${PROJECT_ID}@demo.invalid`,
        privateKey,
      }),
    },
    "shipment-emulator-integration",
  );
  db = getFirestore(adminApp);
}, 120000);

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await cleanupFixture(fixture);
});

afterAll(async () => {
  if (adminApp) await adminApp.delete();
});

describe("confirm_shipment against Firebase emulators", () => {
  it("splits a source pallet without inventory writes, then confirms only the child boxes once", async () => {
    const fixture = await seedFixture(7, 20, false);
    const splitOperationId = uniqueId("split-confirm");
    const splitOutcome = await split(fixture, 7, splitOperationId);
    expect(splitOutcome.ok, JSON.stringify(splitOutcome)).toBe(true);
    const childResult = splitOutcome.result as {
      childPalletId: string;
      childQrIdentifier: string;
      quantity: number;
    };
    expect(childResult).toMatchObject({ quantity: 7 });

    const sourcePath = `organizations/${ORG_ID}/warehouses/${WAREHOUSE_ID}/receptions/${fixture.receptionId}/pallets/${fixture.palletId}`;
    const childPath = `organizations/${ORG_ID}/warehouses/${WAREHOUSE_ID}/receptions/${fixture.receptionId}/pallets/${childResult.childPalletId}`;
    const sourceAfterSplit = await db.doc(sourcePath).get();
    const childAfterSplit = await db.doc(childPath).get();
    expect(sourceAfterSplit.get("quantity")).toBe(13);
    expect(childAfterSplit.data()).toMatchObject({
      id: childResult.childPalletId,
      qrIdentifier: childResult.childQrIdentifier,
      quantity: 7,
      organizationId: ORG_ID,
      warehouseId: WAREHOUSE_ID,
      receptionId: fixture.receptionId,
      productId: "product-emulator-fixture",
      lot: sourceAfterSplit.get("lot"),
      expiryDate: "2027-01-01",
      shipmentId: fixture.shipmentId,
    });
    expect(childAfterSplit.get("splitSourcePalletId")).toBe(fixture.palletId);
    const shipmentAfterSplit = (
      await db.doc(`organizations/${ORG_ID}/shipments/${fixture.shipmentId}`).get()
    ).data();
    expect(shipmentAfterSplit?.lines[0].palletsScanned).toEqual([childResult.childQrIdentifier]);
    expect(
      (
        await db.doc(`organizations/${ORG_ID}/lotes_caducidades/${fixture.lotProjectionId}`).get()
      ).get("cajas"),
    ).toBe(100);
    expect(
      (
        await db
          .collection(`organizations/${ORG_ID}/inventory_movements`)
          .where("operationId", "==", splitOperationId)
          .get()
      ).empty,
    ).toBe(true);

    const confirmation = await confirm(fixture);
    expect(confirmation.ok, JSON.stringify(confirmation)).toBe(true);
    const retry = await confirm(fixture);
    expect(retry.ok, JSON.stringify(retry)).toBe(true);
    expect(retry.result?.idempotent).toBe(true);
    expect(
      (
        await db.doc(`organizations/${ORG_ID}/lotes_caducidades/${fixture.lotProjectionId}`).get()
      ).get("cajas"),
    ).toBe(93);
    const outbound = await db
      .collection(`organizations/${ORG_ID}/inventory_movements`)
      .where("operationId", "==", fixture.operationId)
      .get();
    expect(outbound.docs).toHaveLength(1);
    expect(outbound.docs[0].data()).toMatchObject({
      movementType: "SHIPMENT",
      direction: "OUT",
      quantity: 7,
      unit: "cajas",
    });
  });

  it("rejects split quantities equal to or greater than the source without writes", async () => {
    const fixture = await seedFixture(20, 20, false);
    const shipmentPath = `organizations/${ORG_ID}/shipments/${fixture.shipmentId}`;
    const shipmentBefore = (await db.doc(shipmentPath).get()).data();
    const movementsBefore = await db
      .collection(`organizations/${ORG_ID}/inventory_movements`)
      .where("productId", "==", "product-emulator-fixture")
      .get();
    const equalOperationId = uniqueId("split-equal");
    const overOperationId = uniqueId("split-over");
    const equal = await split(fixture, 20, equalOperationId);
    const over = await split(fixture, 21, overOperationId);
    expect(equal.ok).toBe(false);
    expect(over.ok).toBe(false);
    expect(equal.error?.status).toBe("FAILED_PRECONDITION");
    expect(over.error?.status).toBe("FAILED_PRECONDITION");
    expect(
      (
        await db
          .doc(
            `organizations/${ORG_ID}/warehouses/${WAREHOUSE_ID}/receptions/${fixture.receptionId}/pallets/${fixture.palletId}`,
          )
          .get()
      ).get("quantity"),
    ).toBe(20);
    expect((await db.doc(shipmentPath).get()).data()).toEqual(shipmentBefore);
    expect(
      (
        await db.doc(`organizations/${ORG_ID}/lotes_caducidades/${fixture.lotProjectionId}`).get()
      ).get("cajas"),
    ).toBe(100);
    expect(
      (
        await db
          .collection(`organizations/${ORG_ID}/inventory_movements`)
          .where("operationId", "in", [equalOperationId, overOperationId])
          .get()
      ).empty,
    ).toBe(true);
    const movementsAfter = await db
      .collection(`organizations/${ORG_ID}/inventory_movements`)
      .where("productId", "==", "product-emulator-fixture")
      .get();
    expect(movementsAfter.docs.map((document) => document.ref.path).sort()).toEqual(
      movementsBefore.docs.map((document) => document.ref.path).sort(),
    );
  });

  it("restores repeated splits from one source exactly once when cancelled", async () => {
    const fixture = await seedFixture(8, 20, false, 2);
    const first = await split(fixture, 3, uniqueId("split-cancel-a"));
    const second = await split(fixture, 5, uniqueId("split-cancel-b"));
    expect(first.ok, JSON.stringify(first)).toBe(true);
    expect(second.ok, JSON.stringify(second)).toBe(true);
    const firstChildId = String(first.result?.childPalletId);
    const secondChildId = String(second.result?.childPalletId);

    const cancelled = await cancel(fixture);
    expect(cancelled.ok, JSON.stringify(cancelled)).toBe(true);
    const cancellationRetry = await cancel(fixture);
    expect(cancellationRetry.ok, JSON.stringify(cancellationRetry)).toBe(true);
    expect(cancellationRetry.result?.idempotent).toBe(true);
    const source = await db
      .doc(
        `organizations/${ORG_ID}/warehouses/${WAREHOUSE_ID}/receptions/${fixture.receptionId}/pallets/${fixture.palletId}`,
      )
      .get();
    expect(source.get("quantity")).toBe(20);
    for (const childId of [firstChildId, secondChildId]) {
      const child = await db
        .doc(
          `organizations/${ORG_ID}/warehouses/${WAREHOUSE_ID}/receptions/${fixture.receptionId}/pallets/${childId}`,
        )
        .get();
      expect(child.get("status")).toBe("BLOCKED");
      expect(child.get("shipmentId")).toBeUndefined();
    }
    expect(
      (await db.doc(`organizations/${ORG_ID}/shipments/${fixture.shipmentId}`).get()).get("status"),
    ).toBe("CANCELLED");
    expect(
      (
        await db.doc(`organizations/${ORG_ID}/lotes_caducidades/${fixture.lotProjectionId}`).get()
      ).get("cajas"),
    ).toBe(100);
    const movementDocs = await db
      .collection(`organizations/${ORG_ID}/inventory_movements`)
      .where("productId", "==", "product-emulator-fixture")
      .get();
    expect(
      movementDocs.docs.some(
        (doc) => doc.get("warehouseId") === WAREHOUSE_ID && doc.get("direction") === "OUT",
      ),
    ).toBe(false);
  });

  it.each([
    { field: "quantity", value: 8 },
    { field: "shipmentId", value: "unrelated-shipment" },
  ])("refuses cancellation when a split child is altered ($field)", async ({ field, value }) => {
    const fixture = await seedFixture(7, 20, false);
    const result = await split(fixture, 7, uniqueId("split-altered"));
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const childId = String(result.result?.childPalletId);
    const childPath = `organizations/${ORG_ID}/warehouses/${WAREHOUSE_ID}/receptions/${fixture.receptionId}/pallets/${childId}`;
    await db.doc(childPath).update({ [field]: value });

    const outcome = await cancel(fixture);
    expect(outcome.ok).toBe(false);
    expect(outcome.error?.status).toBe("FAILED_PRECONDITION");
    expect(
      (
        await db
          .doc(
            `organizations/${ORG_ID}/warehouses/${WAREHOUSE_ID}/receptions/${fixture.receptionId}/pallets/${fixture.palletId}`,
          )
          .get()
      ).get("quantity"),
    ).toBe(13);
    expect(
      (await db.doc(`organizations/${ORG_ID}/shipments/${fixture.shipmentId}`).get()).get("status"),
    ).toBe("IN_PROGRESS");
    expect(
      (await db.doc(`organizations/${ORG_ID}/shipment_cancellations/${fixture.shipmentId}`).get())
        .exists,
    ).toBe(false);
  });

  it("rejects 50 requested boxes when the scanned pallet carries 48 without writes", async () => {
    const fixture = await seedFixture(50);
    const outcome = await confirm(fixture);
    expect(outcome.ok, JSON.stringify(outcome)).toBe(false);
    expect(outcome.error?.status).toBe("FAILED_PRECONDITION");
    expect(
      (await db.doc(`organizations/${ORG_ID}/shipments/${fixture.shipmentId}`).get()).get("status"),
    ).toBe("IN_PROGRESS");
    expect(
      (
        await db
          .doc(
            `organizations/${ORG_ID}/warehouses/${WAREHOUSE_ID}/receptions/${fixture.receptionId}/pallets/${fixture.palletId}`,
          )
          .get()
      ).get("shipmentId"),
    ).toBeUndefined();
    expect(
      (
        await db.doc(`organizations/${ORG_ID}/lotes_caducidades/${fixture.lotProjectionId}`).get()
      ).get("cajas"),
    ).toBe(100);
    expect(
      (
        await db
          .collection(`organizations/${ORG_ID}/inventory_movements`)
          .where("operationId", "==", fixture.operationId)
          .get()
      ).empty,
    ).toBe(true);
    expect(
      (await db.doc(`organizations/${ORG_ID}/shipment_confirmations/${fixture.shipmentId}`).get())
        .exists,
    ).toBe(false);
  });

  it("completes an exact 48-box request and writes OUT 48 with a 48-box lot decrement", async () => {
    const fixture = await seedFixture(48);
    const outcome = await confirm(fixture);
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    expect(outcome.result).toMatchObject({
      shipmentId: fixture.shipmentId,
      status: "COMPLETED",
      idempotent: false,
    });
    expect(
      (await db.doc(`organizations/${ORG_ID}/shipments/${fixture.shipmentId}`).get()).get("status"),
    ).toBe("COMPLETED");
    expect(
      (
        await db
          .doc(
            `organizations/${ORG_ID}/warehouses/${WAREHOUSE_ID}/receptions/${fixture.receptionId}/pallets/${fixture.palletId}`,
          )
          .get()
      ).get("shipmentId"),
    ).toBe(fixture.shipmentId);
    expect(
      (
        await db.doc(`organizations/${ORG_ID}/lotes_caducidades/${fixture.lotProjectionId}`).get()
      ).get("cajas"),
    ).toBe(52);
    const movements = await db
      .collection(`organizations/${ORG_ID}/inventory_movements`)
      .where("operationId", "==", fixture.operationId)
      .get();
    expect(movements.docs.map((doc) => doc.data())).toContainEqual(
      expect.objectContaining({
        movementType: "SHIPMENT",
        direction: "OUT",
        quantity: 48,
        unit: "cajas",
      }),
    );
    expect(
      (await db.doc(`organizations/${ORG_ID}/shipment_confirmations/${fixture.shipmentId}`).get())
        .exists,
    ).toBe(true);
  });

  it("serializes distinct confirmation operations without duplicate inventory effects", async () => {
    const fixture = await seedFixture(48);
    const operationIds = [uniqueId("confirm-race-a"), uniqueId("confirm-race-b")];

    const results = await Promise.all(
      operationIds.map((operationId) =>
        invokeCallable(FUNCTIONS_URL, fixture, {
          shipmentId: fixture.shipmentId,
          operationId,
        }),
      ),
    );

    expect(
      results.filter((result) => result.ok),
      JSON.stringify(results),
    ).toHaveLength(1);
    expect(
      results.filter((result) => !result.ok),
      JSON.stringify(results),
    ).toHaveLength(1);
    const failed = results.find((result) => !result.ok);
    expect(failed?.status, JSON.stringify(results)).not.toBe(500);
    expect(failed?.error?.status, JSON.stringify(results)).toBe("FAILED_PRECONDITION");

    const confirmation = await db
      .doc(`organizations/${ORG_ID}/shipment_confirmations/${fixture.shipmentId}`)
      .get();
    expect(confirmation.exists).toBe(true);
    expect(operationIds).toContain(confirmation.get("operationId"));

    const movements = await db
      .collection(`organizations/${ORG_ID}/inventory_movements`)
      .where("productId", "==", "product-emulator-fixture")
      .get();
    const outbound = movements.docs.filter((document) => document.get("direction") === "OUT");
    expect(outbound).toHaveLength(1);
    expect(outbound[0].data()).toMatchObject({
      movementType: "SHIPMENT",
      direction: "OUT",
      quantity: 48,
    });

    expect(
      (await db.doc(`organizations/${ORG_ID}/shipments/${fixture.shipmentId}`).get()).get("status"),
    ).toBe("COMPLETED");
  });
});
