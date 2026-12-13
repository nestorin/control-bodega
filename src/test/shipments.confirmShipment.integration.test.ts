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

async function seedFixture(requestedBoxes: number): Promise<Fixture> {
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
    lines: [
      {
        productId: "product-emulator-fixture",
        quantity: 1,
        unit: "cajas",
        requestedBoxes,
        palletsScanned: [fixture.palletQr],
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
      quantity: 48,
      unit: "cajas",
      lot,
      expiryDate: "2027-01-01",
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
  return fixture;
}

async function confirm(fixture: Fixture): Promise<CallableResponse> {
  const response = await fetch(FUNCTIONS_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${fixture.idToken}`,
      "X-Firebase-AppCheck": appCheckToken,
    },
    body: JSON.stringify({
      data: { shipmentId: fixture.shipmentId, operationId: fixture.operationId },
    }),
  });
  const body = (await response.json().catch(() => ({}))) as {
    result?: Record<string, unknown>;
    error?: { status?: string; message?: string };
  };
  return { ok: response.ok, status: response.status, ...body };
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
  ];
  for (const collection of ["audit_events"]) {
    const audit = await db
      .collection(`organizations/${ORG_ID}/${collection}`)
      .where("entityId", "==", fixture.shipmentId)
      .get();
    paths.push(...audit.docs.map((document) => document.ref.path));
  }
  await db.recursiveDelete(db.doc(shipmentPath));
  await db.recursiveDelete(db.doc(palletPath));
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
  await db.recursiveDelete(
    db.doc(`organizations/${ORG_ID}/inventory_locks/${WAREHOUSE_ID}_product-emulator-fixture`),
  );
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
});
