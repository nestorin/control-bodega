import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type RulesTestEnvironment,
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from "@firebase/rules-unit-testing";
import {
  doc,
  getDoc,
  getDocs,
  setDoc,
  deleteDoc,
  updateDoc,
  runTransaction,
  Timestamp,
  collectionGroup,
  query,
  where,
  limit,
  documentId,
  collection,
  serverTimestamp,
} from "firebase/firestore";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const orgId = "org_exepa_001";
const wh1 = "wh_tehuacan_1";
const wh2 = "wh_tehuacan_2";
const pilotWarehouse = "piloto-1";
/** Warehouse created from the application: the document key is its identity. */
const userCreatedWarehouse = "ALM-003";
/** Warehouse created from the console: a key the rules cannot classify by shape. */
const consoleWarehouse = "wh_alta_servicios";
/** A warehouse document whose key differs from its internal id. */
const pilotWarehouseKey = "wh_piloto_1";
/** An assigned id with no warehouse document at all. */
const unclassifiedWarehouse = "wh_consola_9";
const rules = readFileSync(resolve(process.cwd(), "firestore.rules"), "utf8");

let testEnv: RulesTestEnvironment | undefined;
const rulesEmulatorConfigured = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
const rulesTest = it.skipIf(!rulesEmulatorConfigured);

const membership = (uid: string, role: string, warehouseId: string | null = wh1) => ({
  userId: uid,
  organizationId: orgId,
  role,
  status: "ACTIVE",
  warehouseId,
});

async function seedFixtures() {
  if (!testEnv) return;
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await Promise.all([
      setDoc(doc(db, `organizations/${orgId}/warehouses/${wh1}`), {
        id: wh1,
        organizationId: orgId,
        name: "Tehuacan-1",
      }),
      setDoc(doc(db, `organizations/${orgId}/warehouses/${wh2}`), {
        id: wh2,
        organizationId: orgId,
        name: "Tehuacan-2",
      }),
      setDoc(doc(db, `organizations/${orgId}/warehouses/${consoleWarehouse}`), {
        id: consoleWarehouse,
        organizationId: orgId,
        code: "WH-ALTA-SERVICIOS",
        name: "Alta-Servicios",
        active: true,
      }),
      setDoc(doc(db, `organizations/${orgId}/warehouses/${pilotWarehouseKey}`), {
        id: pilotWarehouse,
        organizationId: orgId,
        code: "PILOTO-1",
        name: "piloto-1",
        active: true,
      }),
      setDoc(
        doc(db, `organizations/${orgId}/users/supervisor-1`),
        membership("supervisor-1", "SUPERVISOR"),
      ),
      setDoc(
        doc(db, `organizations/${orgId}/users/operator-1`),
        membership("operator-1", "OPERATOR"),
      ),
      setDoc(doc(db, `organizations/${orgId}/users/admin-1`), membership("admin-1", "ADMIN", null)),
      ...[
        "SUPER_ADMIN",
        "GERENTE_ALMACEN",
        "AUXILIAR_ALMACENISTA",
        "ALMACENISTA",
        "AUDITOR",
        "OPERATOR",
        "SUPERVISOR",
      ].map((role, i) =>
        setDoc(doc(db, `organizations/${orgId}/users/role-${i}`), membership(`role-${i}`, role)),
      ),
      ...[
        { id: "pallet-wh1", org: orgId, warehouse: wh1 },
        { id: "pallet-wh2", org: orgId, warehouse: wh2 },
        { id: "pallet-other-org", org: "other-org", warehouse: wh1 },
      ].map(({ id, org, warehouse }) =>
        setDoc(doc(db, `organizations/${org}/receptions/rec-${id}/pallets/${id}`), {
          id,
          organizationId: org,
          warehouseId: warehouse,
          receptionId: `rec-${id}`,
          qrIdentifier: id,
        }),
      ),
      setDoc(doc(db, `organizations/${orgId}/users/inactive-1`), {
        ...membership("inactive-1", "OPERATOR"),
        status: "INACTIVE",
      }),
      setDoc(doc(db, `organizations/${orgId}/inventory_locks/seed-lock`), {
        warehouseId: wh1,
        productId: "CB0301",
      }),
      setDoc(doc(db, `organizations/${orgId}/lotes_caducidades/lot-wh1`), {
        warehouseId: wh1,
        productId: "CB0302",
        cantidadCajas: 1,
      }),
      setDoc(doc(db, `organizations/${orgId}/lotes_caducidades/lot-wh2`), {
        warehouseId: wh2,
        productId: "CB0302",
        cantidadCajas: 1,
      }),
      setDoc(doc(db, `organizations/${orgId}/inventoryMonthly/${wh1}_CB0301_2026_11`), {
        id: `${wh1}_CB0301_2026_11`,
        warehouseId: wh1,
        productId: "CB0301",
        year: 2026,
        month: 11,
        cajas: 12,
        tarimas: 3,
        updatedAt: Timestamp.now(),
        updatedBy: "operator-1",
      }),
    ]);
  });
}

beforeAll(async () => {
  if (!rulesEmulatorConfigured) {
    console.warn(
      'Firestore rules tests skipped: run `firebase emulators:exec --only firestore --project demo-exepa-rules "pnpm vitest run --config vitest.rules.config.ts"`.',
    );
    return;
  }

  try {
    testEnv = await initializeTestEnvironment({
      projectId: "demo-exepa-rules",
      firestore: { rules },
    });
    await seedFixtures();
  } catch (error) {
    testEnv = undefined;
    console.warn("Firestore rules emulator unavailable; rules tests skipped.", error);
  }
});

afterAll(async () => {
  if (testEnv) await testEnv.cleanup();
});

afterEach(async () => {
  if (!testEnv) return;
  await testEnv.clearFirestore();
  await seedFixtures();
});

describe("Firestore security rules (emulator)", () => {
  rulesTest(
    "denies direct evidence mutations on shipments, including the legacy field",
    async () => {
      const shipmentId = "shipment-evidence-direct-write";
      await testEnv!.withSecurityRulesDisabled(async (context) => {
        await setDoc(doc(context.firestore(), `organizations/${orgId}/shipments/${shipmentId}`), {
          organizationId: orgId,
          warehouseId: wh1,
          status: "PROGRAMMED",
          folio: "EMB-001",
          lines: [],
        });
      });

      const operatorDb = testEnv!.authenticatedContext("operator-1").firestore();
      await assertFails(
        updateDoc(doc(operatorDb, `organizations/${orgId}/shipments/${shipmentId}`), {
          evidencePhotos: { invoice: "organizations/untrusted" },
        }),
      );
      await assertFails(
        updateDoc(doc(operatorDb, `organizations/${orgId}/shipments/${shipmentId}`), {
          evidencia: { invoice: "organizations/untrusted" },
        }),
      );
    },
  );

  rulesTest("denies client creation of membership records", async () => {
    const db = testEnv!.authenticatedContext("pending-user").firestore();
    const membershipRef = doc(db, `organizations/${orgId}/users/pending-user`);

    await assertFails(
      setDoc(membershipRef, {
        userId: "pending-user",
        organizationId: orgId,
        role: "AUXILIAR_ALMACENISTA",
        status: "PENDING",
        warehouseId: null,
        warehouseIds: [],
        createdAt: serverTimestamp(),
      }),
    );
  });

  rulesTest("denies same-user attempts to self-grant membership access or add fields", async () => {
    const exactPendingMembership = (uid: string) => ({
      userId: uid,
      organizationId: orgId,
      role: "AUXILIAR_ALMACENISTA",
      status: "PENDING",
      warehouseId: null,
      warehouseIds: [],
      createdAt: serverTimestamp(),
    });
    const attempts: Array<{ uid: string; override: Record<string, unknown> }> = [
      { uid: "self-active", override: { status: "ACTIVE" } },
      { uid: "self-admin", override: { role: "ADMIN" } },
      { uid: "self-warehouse", override: { warehouseId: wh1, warehouseIds: [wh1] } },
      { uid: "self-extra-field", override: { untrusted: true } },
    ];

    for (const { uid, override } of attempts) {
      const db = testEnv!.authenticatedContext(uid).firestore();
      await assertFails(
        setDoc(doc(db, `organizations/${orgId}/users/${uid}`), {
          ...exactPendingMembership(uid),
          ...override,
        }),
      );
    }
  });

  rulesTest("retains revoked memberships by denying deletion even to admins", async () => {
    const adminDb = testEnv!.authenticatedContext("admin-1").firestore();
    await assertFails(deleteDoc(doc(adminDb, `organizations/${orgId}/users/operator-1`)));
    await assertFails(deleteDoc(doc(adminDb, `organizations/${orgId}/users/admin-1`)));
  });

  rulesTest("allows ALMACENISTA to create a scoped draft but not delete memberships", async () => {
    const db = testEnv!.authenticatedContext("role-3").firestore();
    await assertSucceeds(
      setDoc(doc(db, `organizations/${orgId}/receptions/alma-draft`), {
        id: "alma-draft",
        organizationId: orgId,
        warehouseId: wh1,
        status: "DRAFT",
        operationId: "alma-draft-op",
        actorUserId: "role-3",
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }),
    );
    await assertFails(deleteDoc(doc(db, `organizations/${orgId}/users/role-3`)));
  });

  rulesTest(
    "requires authenticated active organization and authorized warehouse plus a bounded query",
    async () => {
      const path = collectionGroup(
        testEnv!.authenticatedContext("operator-1").firestore(),
        "pallets",
      );
      const scoped = query(
        path,
        where("organizationId", "==", orgId),
        where("warehouseId", "==", wh1),
        limit(43),
      );
      await assertSucceeds(getDocs(scoped));
      await assertSucceeds(
        getDoc(
          doc(
            testEnv!.authenticatedContext("operator-1").firestore(),
            `organizations/${orgId}/receptions/rec-pallet-wh1/pallets/pallet-wh1`,
          ),
        ),
      );
      await assertFails(
        getDocs(
          query(
            path,
            where("organizationId", "==", orgId),
            where("warehouseId", "==", wh2),
            limit(43),
          ),
        ),
      );
      await assertFails(getDocs(query(path, where("organizationId", "==", orgId), limit(43))));
      await assertFails(
        getDocs(
          query(
            path,
            where("organizationId", "==", "other-org"),
            where("warehouseId", "==", wh1),
            limit(43),
          ),
        ),
      );
      await assertFails(
        getDocs(query(path, where("organizationId", "==", orgId), where("warehouseId", "==", wh1))),
      );
      await assertFails(
        getDocs(
          query(
            path,
            where("organizationId", "==", orgId),
            where("warehouseId", "==", wh1),
            limit(44),
          ),
        ),
      );
      await assertFails(
        getDocs(
          query(
            collectionGroup(testEnv!.unauthenticatedContext().firestore(), "pallets"),
            where("organizationId", "==", orgId),
            where("warehouseId", "==", wh1),
            limit(43),
          ),
        ),
      );
      const inactive = testEnv!.authenticatedContext("inactive-1").firestore();
      await assertFails(
        getDocs(
          query(
            collectionGroup(inactive, "pallets"),
            where("organizationId", "==", orgId),
            where("warehouseId", "==", wh1),
            limit(43),
          ),
        ),
      );
      await assertFails(
        getDoc(
          doc(
            testEnv!.unauthenticatedContext().firestore(),
            `organizations/${orgId}/receptions/rec-pallet-wh1/pallets/pallet-wh1`,
          ),
        ),
      );
      await assertFails(
        getDoc(
          doc(
            testEnv!.authenticatedContext("operator-1").firestore(),
            `organizations/${orgId}/receptions/rec-pallet-wh2/pallets/pallet-wh2`,
          ),
        ),
      );
      for (let i = 0; i < 6; i++) {
        const db = testEnv!.authenticatedContext(`role-${i}`).firestore();
        await assertSucceeds(
          getDocs(
            query(
              collectionGroup(db, "pallets"),
              where("organizationId", "==", orgId),
              where("warehouseId", "==", wh1),
              limit(43),
            ),
          ),
        );
      }
      const adminDb = testEnv!.authenticatedContext("admin-1").firestore();
      await assertSucceeds(
        getDocs(
          query(
            collectionGroup(adminDb, "pallets"),
            where("organizationId", "==", orgId),
            where("warehouseId", "==", wh2),
            limit(43),
          ),
        ),
      );
    },
  );

  rulesTest(
    "admits the filtered pallet list the completion report issues",
    async () => {
      // Regression: RecepcionCompletada used to subscribe with only
      // orderBy("createdAt").limit(43). The rules prove organizationId and
      // warehouseId from the query filters, so that shape was denied in
      // production, reportLoadFailed stayed latched, and Descargar/Imprimir
      // stayed disabled behind the retry banner.
      const receptionId = "rec-report-pallets";
      await testEnv!.withSecurityRulesDisabled(async (context) => {
        await setDoc(
          doc(
            context.firestore(),
            `organizations/${orgId}/receptions/${receptionId}/pallets/pallet-report-1`,
          ),
          {
            id: "pallet-report-1",
            organizationId: orgId,
            warehouseId: wh1,
            receptionId,
            qrIdentifier: "TQR-REPORT-1",
            createdAt: Timestamp.now(),
          },
        );
      });

      const db = testEnv!.authenticatedContext("operator-1").firestore();
      const pallets = collection(db, `organizations/${orgId}/receptions/${receptionId}/pallets`);

      // The shape RecepcionCompletada issues after the fix: rules-provable
      // filters, no explicit sort (no composite index covers createdAt with
      // these filters), bounded by the rules limit.
      //
      // The pre-fix shape (bare orderBy("createdAt").limit(43)) is denied by
      // these same rules: the emulator reports the unprovable list as an
      // evaluation error the client retries forever, so it cannot be asserted
      // here without hanging the suite. Production surfaces the same denial as
      // a permission error on the snapshot listener.
      await assertSucceeds(
        getDocs(
          query(
            pallets,
            where("organizationId", "==", orgId),
            where("warehouseId", "==", wh1),
            limit(43),
          ),
        ),
      );
    },
  );

  rulesTest("allows a member to read canonical warehouse data", async () => {
    const db = testEnv.authenticatedContext("operator-1").firestore();
    await assertSucceeds(getDoc(doc(db, `organizations/${orgId}/warehouses/${wh1}`)));
    await assertSucceeds(
      getDocs(
        query(
          collection(db, `organizations/${orgId}/warehouses`),
          where(documentId(), "in", [wh1, wh2]),
        ),
      ),
    );
  });

  rulesTest("denies reads for unauthenticated/non-members", async () => {
    const unauthenticatedDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(unauthenticatedDb, `organizations/${orgId}/warehouses/${wh1}`)));
    await assertFails(
      getDocs(
        query(
          collection(unauthenticatedDb, `organizations/${orgId}/warehouses`),
          where(documentId(), "in", [wh1, wh2]),
        ),
      ),
    );

    const nonMemberDb = testEnv.authenticatedContext("unknown-user").firestore();
    await assertFails(getDoc(doc(nonMemberDb, `organizations/${orgId}/warehouses/${wh1}`)));
    await assertFails(
      getDocs(
        query(
          collection(nonMemberDb, `organizations/${orgId}/warehouses`),
          where(documentId(), "in", [wh1, wh2]),
        ),
      ),
    );
  });

  rulesTest("allows supervisor/admin lock writes and denies operator writes", async () => {
    const supervisorDb = testEnv.authenticatedContext("supervisor-1").firestore();
    await assertSucceeds(
      setDoc(doc(supervisorDb, `organizations/${orgId}/inventory_locks/supervisor-lock`), {
        warehouseId: wh1,
        productId: "CB0301",
      }),
    );

    const operatorDb = testEnv.authenticatedContext("operator-1").firestore();
    await assertFails(
      setDoc(doc(operatorDb, `organizations/${orgId}/inventory_locks/operator-lock`), {
        warehouseId: wh1,
        productId: "CB0301",
      }),
    );

    const adminDb = testEnv.authenticatedContext("admin-1").firestore();
    await assertSucceeds(
      setDoc(doc(adminDb, `organizations/${orgId}/inventory_locks/admin-lock`), {
        warehouseId: wh2,
        productId: "CB0401",
      }),
    );
    await assertSucceeds(
      deleteDoc(doc(adminDb, `organizations/${orgId}/inventory_locks/seed-lock`)),
    );
  });

  rulesTest("scopes expiry-lot access to the member warehouse", async () => {
    const db = testEnv.authenticatedContext("operator-1").firestore();
    await assertSucceeds(getDoc(doc(db, `organizations/${orgId}/lotes_caducidades/lot-wh1`)));
    await assertFails(getDoc(doc(db, `organizations/${orgId}/lotes_caducidades/lot-wh2`)));
  });

  rulesTest("grants a member the warehouse an admin assigned by id", async () => {
    // A warehouse created by an admin carries a user-created id. The generic
    // `membership.data.warehouseIds.hasAny([warehouseId])` clause must grant
    // it, without opening the other warehouses of the organization.
    await testEnv!.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, `organizations/${orgId}/warehouses/${userCreatedWarehouse}`), {
        id: userCreatedWarehouse,
        organizationId: orgId,
        name: "Almacén nuevo",
      });
      await setDoc(doc(db, `organizations/${orgId}/users/user-created-1`), {
        userId: "user-created-1",
        organizationId: orgId,
        role: "ALMACENISTA",
        status: "ACTIVE",
        warehouseId: null,
        warehouseIds: [userCreatedWarehouse],
      });
      await setDoc(doc(db, `organizations/${orgId}/lotes_caducidades/lot-user-created`), {
        warehouseId: userCreatedWarehouse,
        productId: "CB0302",
        cantidadCajas: 1,
      });
    });

    const db = testEnv!.authenticatedContext("user-created-1").firestore();
    await assertSucceeds(
      getDoc(doc(db, `organizations/${orgId}/lotes_caducidades/lot-user-created`)),
    );
    await assertSucceeds(
      getDoc(doc(db, `organizations/${orgId}/warehouses/${userCreatedWarehouse}`)),
    );
    // Another warehouse of the organization stays out of scope.
    await assertFails(getDoc(doc(db, `organizations/${orgId}/lotes_caducidades/lot-wh2`)));
  });

  rulesTest(
    "lets an admin create a user-created warehouse and grants it to the member",
    async () => {
      const adminDb = testEnv!.authenticatedContext("admin-1").firestore();
      // The document key IS the identity of an app-created warehouse.
      await assertSucceeds(
        setDoc(doc(adminDb, `organizations/${orgId}/warehouses/${userCreatedWarehouse}`), {
          id: userCreatedWarehouse,
          organizationId: orgId,
          code: userCreatedWarehouse,
          name: "Almacén nuevo",
          location: "Av. Industrial 450",
          manager: "Responsable de Almacén",
          active: false,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        }),
      );

      await testEnv!.withSecurityRulesDisabled(async (context) => {
        const db = context.firestore();
        await setDoc(doc(db, `organizations/${orgId}/users/member-created-1`), {
          userId: "member-created-1",
          organizationId: orgId,
          role: "ALMACENISTA",
          status: "ACTIVE",
          warehouseId: null,
          warehouseIds: [userCreatedWarehouse],
        });
        await setDoc(doc(db, `organizations/${orgId}/lotes_caducidades/lot-created-warehouse`), {
          warehouseId: userCreatedWarehouse,
          productId: "CB0302",
          cantidadCajas: 3,
        });
      });

      const memberDb = testEnv!.authenticatedContext("member-created-1").firestore();
      // The member reads the warehouse document and its operational records.
      await assertSucceeds(
        getDoc(doc(memberDb, `organizations/${orgId}/warehouses/${userCreatedWarehouse}`)),
      );
      await assertSucceeds(
        getDoc(doc(memberDb, `organizations/${orgId}/lotes_caducidades/lot-created-warehouse`)),
      );
      // The member runs the operational QUERY of that warehouse: the rule must
      // be provable from the membership, not from the shape of the id.
      const snapshot = await getDocs(
        query(
          collection(memberDb, `organizations/${orgId}/lotes_caducidades`),
          where("warehouseId", "==", userCreatedWarehouse),
        ),
      );
      expect(snapshot.docs.map((lot) => lot.id)).toContain("lot-created-warehouse");
      // The member writes an operational record scoped to that warehouse.
      await assertSucceeds(
        setDoc(doc(memberDb, `organizations/${orgId}/lotes_caducidades/lot-created-write`), {
          warehouseId: userCreatedWarehouse,
          productId: "CB0302",
          cantidadCajas: 1,
        }),
      );
      // Another warehouse of the organization stays out of scope.
      await assertFails(getDoc(doc(memberDb, `organizations/${orgId}/lotes_caducidades/lot-wh2`)));
    },
  );

  rulesTest("denies creating a warehouse with a reserved legacy code", async () => {
    const adminDb = testEnv!.authenticatedContext("admin-1").firestore();
    for (const reserved of ["ALM-001", "ALM-002"]) {
      await assertFails(
        setDoc(doc(adminDb, `organizations/${orgId}/warehouses/${reserved}`), {
          id: reserved,
          organizationId: orgId,
          code: reserved,
          name: "Reservado",
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        }),
      );
    }
  });

  rulesTest("lets a member list the warehouse catalog", async () => {
    // The catalog query must not be denied: a member-scoped read with an
    // id-shape predicate rejects the whole collection query.
    const db = testEnv!.authenticatedContext("operator-1").firestore();
    const snapshot = await getDocs(collection(db, `organizations/${orgId}/warehouses`));
    const keys = snapshot.docs.map((warehouse) => warehouse.id);
    expect(keys).toContain(consoleWarehouse);
    expect(keys).toContain(wh1);
  });

  rulesTest("denies the warehouse catalog to unauthenticated and non-member callers", async () => {
    const unauthenticatedDb = testEnv!.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(unauthenticatedDb, `organizations/${orgId}/warehouses/${wh1}`)));
    await assertFails(getDocs(collection(unauthenticatedDb, `organizations/${orgId}/warehouses`)));

    const nonMemberDb = testEnv!.authenticatedContext("unknown-user").firestore();
    await assertFails(getDoc(doc(nonMemberDb, `organizations/${orgId}/warehouses/${wh1}`)));
    await assertFails(getDocs(collection(nonMemberDb, `organizations/${orgId}/warehouses`)));
  });

  rulesTest("lets an admin update a warehouse whose key is not classifiable by shape", async () => {
    // The activation flow writes `active` on a console-created warehouse.
    const adminDb = testEnv!.authenticatedContext("admin-1").firestore();
    await assertSucceeds(
      updateDoc(doc(adminDb, `organizations/${orgId}/warehouses/${consoleWarehouse}`), {
        active: false,
      }),
    );
  });

  rulesTest("lets an admin update a warehouse whose key differs from its internal id", async () => {
    // Production keeps the pilot warehouse under the `wh_piloto_1` key with
    // the internal id `piloto-1`. The document key must not gate maintenance:
    // the identity field stays immutable, the key shape is irrelevant.
    const adminDb = testEnv!.authenticatedContext("admin-1").firestore();
    await assertSucceeds(
      updateDoc(doc(adminDb, `organizations/${orgId}/warehouses/${pilotWarehouseKey}`), {
        active: false,
        updatedAt: serverTimestamp(),
      }),
    );
    // The internal id is immutable: it cannot be repointed to the key.
    await assertFails(
      updateDoc(doc(adminDb, `organizations/${orgId}/warehouses/${pilotWarehouseKey}`), {
        id: pilotWarehouseKey,
      }),
    );
  });

  rulesTest("grants the operational query of an assigned console-created warehouse", async () => {
    await testEnv!.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, `organizations/${orgId}/users/member-console-1`), {
        userId: "member-console-1",
        organizationId: orgId,
        role: "ALMACENISTA",
        status: "ACTIVE",
        warehouseId: null,
        warehouseIds: [consoleWarehouse],
      });
      await setDoc(doc(db, `organizations/${orgId}/lotes_caducidades/lot-console`), {
        warehouseId: consoleWarehouse,
        productId: "CB0302",
        cantidadCajas: 2,
      });
    });

    const db = testEnv!.authenticatedContext("member-console-1").firestore();
    // The decisive case: the app queries by field constraint, so the rule must
    // be provable from the membership, not from the shape of the id.
    const snapshot = await getDocs(
      query(
        collection(db, `organizations/${orgId}/lotes_caducidades`),
        where("warehouseId", "==", consoleWarehouse),
      ),
    );
    expect(snapshot.docs.map((lot) => lot.id)).toContain("lot-console");
  });

  rulesTest(
    "grants the operational query of an assigned id the rules cannot classify",
    async () => {
      await testEnv!.withSecurityRulesDisabled(async (context) => {
        const db = context.firestore();
        await setDoc(doc(db, `organizations/${orgId}/users/member-unclassified-1`), {
          userId: "member-unclassified-1",
          organizationId: orgId,
          role: "ALMACENISTA",
          status: "ACTIVE",
          warehouseId: null,
          warehouseIds: [unclassifiedWarehouse],
        });
        await setDoc(doc(db, `organizations/${orgId}/lotes_caducidades/lot-unclassified`), {
          warehouseId: unclassifiedWarehouse,
          productId: "CB0302",
          cantidadCajas: 4,
        });
      });

      const db = testEnv!.authenticatedContext("member-unclassified-1").firestore();
      // No warehouse document exists for this id: the membership alone grants
      // the query. A shape gate would have rejected it silently.
      const snapshot = await getDocs(
        query(
          collection(db, `organizations/${orgId}/lotes_caducidades`),
          where("warehouseId", "==", unclassifiedWarehouse),
        ),
      );
      expect(snapshot.docs.map((lot) => lot.id)).toContain("lot-unclassified");
    },
  );

  rulesTest("denies the operational query to non-member and unauthenticated callers", async () => {
    const nonMemberDb = testEnv!.authenticatedContext("unknown-user").firestore();
    await assertFails(
      getDocs(
        query(
          collection(nonMemberDb, `organizations/${orgId}/lotes_caducidades`),
          where("warehouseId", "==", unclassifiedWarehouse),
        ),
      ),
    );

    const unauthenticatedDb = testEnv!.unauthenticatedContext().firestore();
    await assertFails(
      getDocs(
        query(
          collection(unauthenticatedDb, `organizations/${orgId}/lotes_caducidades`),
          where("warehouseId", "==", unclassifiedWarehouse),
        ),
      ),
    );
  });

  rulesTest("scopes monthly aggregate queries to the member warehouse", async () => {
    const db = testEnv.authenticatedContext("operator-1").firestore();
    const monthly = collection(db, `organizations/${orgId}/inventoryMonthly`);
    // Live grid path: getMonthlyGridData filters by warehouseId and year.
    await assertSucceeds(
      getDocs(query(monthly, where("warehouseId", "==", wh1), where("year", "==", 2026))),
    );
    // Without a warehouse filter the member's scope cannot be proven.
    await assertFails(getDocs(query(monthly, where("year", "==", 2026))));
    // Cross-warehouse reads stay out of scope for a warehouse-scoped operator.
    await assertFails(
      getDocs(query(monthly, where("warehouseId", "==", wh2), where("year", "==", 2026))),
    );
  });

  rulesTest(
    "denies monthly aggregate reads to unauthenticated and non-member callers",
    async () => {
      const seedId = `${wh1}_CB0301_2026_11`;
      const unauthenticatedDb = testEnv.unauthenticatedContext().firestore();
      await assertFails(
        getDoc(doc(unauthenticatedDb, `organizations/${orgId}/inventoryMonthly/${seedId}`)),
      );
      const nonMemberDb = testEnv.authenticatedContext("unknown-user").firestore();
      await assertFails(
        getDocs(
          query(
            collection(nonMemberDb, `organizations/${orgId}/inventoryMonthly`),
            where("warehouseId", "==", wh1),
            where("year", "==", 2026),
          ),
        ),
      );
    },
  );

  rulesTest("enforces role and warehouse scope on monthly aggregate creates", async () => {
    const db = testEnv.authenticatedContext("operator-1").firestore();
    const validMonthly = (id: string, warehouseId: string) => ({
      id,
      warehouseId,
      productId: "CB0302",
      year: 2026,
      month: 12,
      cajas: 5,
      tarimas: 2,
      updatedAt: Timestamp.now(),
      updatedBy: "operator-1",
    });

    const inScopeId = `${wh1}_CB0302_2026_12`;
    await assertSucceeds(
      setDoc(
        doc(db, `organizations/${orgId}/inventoryMonthly/${inScopeId}`),
        validMonthly(inScopeId, wh1),
      ),
    );
    const outOfScopeId = `${wh2}_CB0302_2026_12`;
    await assertFails(
      setDoc(
        doc(db, `organizations/${orgId}/inventoryMonthly/${outOfScopeId}`),
        validMonthly(outOfScopeId, wh2),
      ),
    );
    // role-4 is AUDITOR: a member below operator cannot write aggregates.
    const auditorDb = testEnv.authenticatedContext("role-4").firestore();
    const auditorId = `${wh1}_CB0401_2026_11`;
    await assertFails(
      setDoc(
        doc(auditorDb, `organizations/${orgId}/inventoryMonthly/${auditorId}`),
        validMonthly(auditorId, wh1),
      ),
    );
  });

  rulesTest("limits monthly aggregate updates to counters and audit fields", async () => {
    const db = testEnv.authenticatedContext("operator-1").firestore();
    const monthlyRef = doc(db, `organizations/${orgId}/inventoryMonthly/${wh1}_CB0301_2026_11`);

    await assertSucceeds(
      updateDoc(monthlyRef, {
        cajas: 13,
        tarimas: 4,
        updatedAt: Timestamp.now(),
        updatedBy: "operator-1",
      }),
    );
    await assertFails(updateDoc(monthlyRef, { cajas: 14, warehouseId: wh2 }));
    await assertFails(updateDoc(monthlyRef, { productId: "CB9999" }));
  });

  rulesTest("restricts monthly aggregate deletion to org admins", async () => {
    const seedPath = `organizations/${orgId}/inventoryMonthly/${wh1}_CB0301_2026_11`;
    const operatorDb = testEnv.authenticatedContext("operator-1").firestore();
    await assertFails(deleteDoc(doc(operatorDb, seedPath)));
    const adminDb = testEnv.authenticatedContext("admin-1").firestore();
    await assertSucceeds(deleteDoc(doc(adminDb, seedPath)));
  });

  rulesTest(
    "allows reading a nonexistent monthly aggregate for transaction pre-reads",
    async () => {
      // incrementMonthly runs transaction.get() before the create branch writes.
      const db = testEnv.authenticatedContext("operator-1").firestore();
      await assertSucceeds(
        getDoc(doc(db, `organizations/${orgId}/inventoryMonthly/${wh1}_CB0301_2027_01`)),
      );
    },
  );

  rulesTest("allows reception and line creation atomically", async () => {
    const db = testEnv.authenticatedContext("operator-1").firestore();
    const receptionId = "reception-atomic";
    const now = Timestamp.now();
    await assertSucceeds(
      runTransaction(db, async (tx) => {
        tx.set(doc(db, `organizations/${orgId}/receptions/${receptionId}`), {
          id: receptionId,
          organizationId: orgId,
          warehouseId: wh1,
          status: "DRAFT",
          operationId: "op-atomic",
          actorUserId: "operator-1",
          createdAt: now,
          updatedAt: now,
        });
        tx.set(doc(db, `organizations/${orgId}/receptions/${receptionId}/lines/line-1`), {
          id: "line-1",
          organizationId: orgId,
          receptionId,
          productId: "CB0301",
          quantity: 1,
          unit: "cajas",
          palletsCreated: 0,
          createdAt: now,
          updatedAt: now,
        });
      }),
    );
  });

  rulesTest("denies reception creation without createdAt", async () => {
    const db = testEnv.authenticatedContext("operator-1").firestore();
    await assertFails(
      setDoc(doc(db, `organizations/${orgId}/receptions/reception-no-created-at`), {
        id: "reception-no-created-at",
        organizationId: orgId,
        warehouseId: wh1,
        status: "DRAFT",
        operationId: "op-no-created-at",
        actorUserId: "operator-1",
        updatedAt: Timestamp.now(),
      }),
    );
  });

  rulesTest("denies a line write through a reception in another warehouse", async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, `organizations/${orgId}/receptions/reception-wh2`), {
        id: "reception-wh2",
        organizationId: orgId,
        warehouseId: wh2,
        status: "DRAFT",
        operationId: "op-wh2",
        actorUserId: "operator-1",
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
      });
    });

    const db = testEnv.authenticatedContext("operator-1").firestore();
    await assertFails(
      setDoc(doc(db, `organizations/${orgId}/receptions/reception-wh2/lines/line-1`), {
        id: "line-1",
        organizationId: orgId,
        receptionId: "reception-wh2",
        productId: "CB0301",
        quantity: 1,
        unit: "cajas",
        palletsCreated: 0,
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
      }),
    );
  });

  rulesTest("advances a production-shaped draft with null references to IN_PROGRESS", async () => {
    // MXC958 (production): the backend writes the optional references
    // unconditionally, so `purchaseOrderId` and `supplierId` are PRESENT and
    // null. A schema that rejects a present null makes the document
    // permanently unwritable: the operator cannot even resume it.
    const receptionId = "reception-op-reception-1795715804738";
    await testEnv!.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, `organizations/${orgId}/receptions/${receptionId}`), {
        id: receptionId,
        organizationId: orgId,
        warehouseId: wh1,
        status: "DRAFT",
        operationId: "op-reception-1795715804738",
        actorUserId: "admin-1",
        purchaseOrderId: null,
        supplierId: null,
        purchaseOrderNumber: "PO-000123",
        folio: "MXC958",
        scheduledDate: "2026-11-26",
        evidenceId: "EV-20261126-A1B2C3",
        supplierCode: "SUP-001",
        supplierName: "Proveedor SA",
        logisticsProvider: "Transportes del Sur",
        productName: "Coca Cola 600ml c/24",
        palletCount: 1,
        plannedPallets: [
          {
            palletNumber: 1,
            lineIndex: 0,
            productId: "CB0301",
            productName: "Coca Cola 600ml c/24",
            quantity: 24,
            unit: "cajas",
            qrIdentifier: "TAR-0001-MXC958",
            status: "PLANNED",
          },
        ],
        evidencePhotos: {
          trailer: `organizations/${orgId}/warehouses/${wh1}/receptions/${receptionId}/evidence/trailer.jpg`,
        },
        version: 0,
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
      });
    });

    const db = testEnv!.authenticatedContext("admin-1").firestore();
    await assertSucceeds(
      updateDoc(doc(db, `organizations/${orgId}/receptions/${receptionId}`), {
        status: "IN_PROGRESS",
        updatedAt: serverTimestamp(),
      }),
    );
    const snapshot = await getDoc(doc(db, `organizations/${orgId}/receptions/${receptionId}`));
    expect(snapshot.data()?.status).toBe("IN_PROGRESS");
    // The null references survive the update: a null is a value, not a
    // missing field.
    expect(snapshot.data()?.purchaseOrderId).toBeNull();
    expect(snapshot.data()?.supplierId).toBeNull();
  });

  rulesTest("creates a production-shaped draft with null references", async () => {
    // MXC958 (production): the backend writes the optional references
    // unconditionally, so `purchaseOrderId` and `supplierId` are PRESENT and
    // null. A schema that rejects a present null makes the document
    // permanently unwritable: the operator cannot even resume it.
    const receptionId = "reception-create-production-shape";
    const db = testEnv!.authenticatedContext("admin-1").firestore();
    await assertSucceeds(
      setDoc(doc(db, `organizations/${orgId}/receptions/${receptionId}`), {
        id: receptionId,
        organizationId: orgId,
        warehouseId: wh1,
        status: "DRAFT",
        operationId: "op-create-production-shape",
        actorUserId: "admin-1",
        purchaseOrderId: null,
        supplierId: null,
        purchaseOrderNumber: "PO-000123",
        folio: "MXC958",
        scheduledDate: "2026-11-26",
        evidenceId: "EV-20261126-A1B2C3",
        supplierCode: "SUP-001",
        supplierName: "Proveedor SA",
        logisticsProvider: "Transportes del Sur",
        productName: "Coca Cola 600ml c/24",
        palletCount: 1,
        plannedPallets: [
          {
            palletNumber: 1,
            lineIndex: 0,
            productId: "CB0301",
            productName: "Coca Cola 600ml c/24",
            quantity: 24,
            unit: "cajas",
            qrIdentifier: "TAR-0001-MXC958",
            status: "PLANNED",
          },
        ],
        evidencePhotos: {
          trailer: `organizations/${orgId}/warehouses/${wh1}/receptions/${receptionId}/evidence/trailer.jpg`,
        },
        version: 0,
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
      }),
    );
    const snapshot = await getDoc(doc(db, `organizations/${orgId}/receptions/${receptionId}`));
    expect(snapshot.data()?.purchaseOrderId).toBeNull();
    expect(snapshot.data()?.supplierId).toBeNull();
    expect(snapshot.data()?.folio).toBe("MXC958");
  });

  rulesTest("denies a reception create when an optional string has the wrong type", async () => {
    // A null is accepted, but a number where a string is expected is not.
    const db = testEnv!.authenticatedContext("admin-1").firestore();
    await assertFails(
      setDoc(doc(db, `organizations/${orgId}/receptions/reception-invalid-folio-type`), {
        id: "reception-invalid-folio-type",
        organizationId: orgId,
        warehouseId: wh1,
        status: "DRAFT",
        operationId: "op-invalid-folio-type",
        actorUserId: "admin-1",
        purchaseOrderId: null,
        supplierId: null,
        folio: 123,
        version: 0,
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
      }),
    );
  });

  rulesTest(
    "denies a reception create when an optional string exceeds its size limit",
    async () => {
      // A null is accepted, but an over-long string is still rejected.
      const db = testEnv!.authenticatedContext("admin-1").firestore();
      await assertFails(
        setDoc(doc(db, `organizations/${orgId}/receptions/reception-invalid-folio-size`), {
          id: "reception-invalid-folio-size",
          organizationId: orgId,
          warehouseId: wh1,
          status: "DRAFT",
          operationId: "op-invalid-folio-size",
          actorUserId: "admin-1",
          purchaseOrderId: null,
          supplierId: null,
          folio: "X".repeat(200),
          version: 0,
          createdAt: Timestamp.now(),
          updatedAt: Timestamp.now(),
        }),
      );
    },
  );

  rulesTest("denies a reception update that smuggles an invalid optional string", async () => {
    // The lifecycle branches only allow `status`/`updatedAt` to change, so an
    // invalid value can never reach a reception through an update either.
    const receptionId = "reception-smuggled-folio";
    await testEnv!.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, `organizations/${orgId}/receptions/${receptionId}`), {
        id: receptionId,
        organizationId: orgId,
        warehouseId: wh1,
        status: "DRAFT",
        operationId: "op-smuggled-folio",
        actorUserId: "admin-1",
        purchaseOrderId: null,
        supplierId: null,
        folio: "MXC959",
        version: 0,
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
      });
    });

    const db = testEnv!.authenticatedContext("admin-1").firestore();
    await assertFails(
      updateDoc(doc(db, `organizations/${orgId}/receptions/${receptionId}`), {
        status: "IN_PROGRESS",
        folio: "X".repeat(200),
        updatedAt: serverTimestamp(),
      }),
    );
  });

  rulesTest("denies client-created inventory movements", async () => {
    const db = testEnv.authenticatedContext("operator-1").firestore();
    await assertFails(
      setDoc(doc(db, `organizations/${orgId}/inventory_movements/forged-in`), {
        organizationId: orgId,
        warehouseId: wh1,
        productId: "CB0301",
        movementType: "RECEIPT",
        direction: "IN",
        quantity: 999999,
        actorUserId: "operator-1",
      }),
    );
  });

  rulesTest("denies client-created audit events", async () => {
    const db = testEnv.authenticatedContext("operator-1").firestore();
    await assertFails(
      setDoc(doc(db, `organizations/${orgId}/audit_events/forged-event`), {
        organizationId: orgId,
        actorUserId: "operator-1",
        action: "FORGED_ADMIN_ACTION",
        entityType: "shipment",
        entityId: "shipment-1",
        metadata: "untrusted",
      }),
    );
  });

  rulesTest("denies shipment updates that smuggle fields with a valid transition", async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), `organizations/${orgId}/shipments/shipment-1`), {
        organizationId: orgId,
        warehouseId: wh1,
        status: "PROGRAMMED",
        lines: [],
      });
    });

    const db = testEnv.authenticatedContext("operator-1").firestore();
    await assertFails(
      updateDoc(doc(db, `organizations/${orgId}/shipments/shipment-1`), {
        status: "IN_PROGRESS",
        lines: [],
        forgedPrivilege: true,
      }),
    );
  });

  rulesTest("allows operators to save shipment preparation fields", async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), `organizations/${orgId}/shipments/shipment-prep`), {
        organizationId: orgId,
        warehouseId: wh1,
        status: "PROGRAMMED",
        lines: [],
        folio: "",
        cliente: "",
        bodega: "Tehuacan-1",
        tarimasEscaneadas: [],
        evidencia: {},
        paso: 1,
      });
    });

    const db = testEnv.authenticatedContext("operator-1").firestore();
    await assertSucceeds(
      updateDoc(doc(db, `organizations/${orgId}/shipments/shipment-prep`), {
        folio: "FAC-QA-001",
        cliente: "Cliente QA",
        bodega: "Tehuacan-1",
        lines: [],
        tarimasEscaneadas: [],
        evidencia: {},
        paso: 2,
      }),
    );
  });

  rulesTest("allows an in-progress shipment to keep being worked on", async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(
        doc(context.firestore(), `organizations/${orgId}/shipments/shipment-in-progress`),
        {
          id: "shipment-in-progress",
          organizationId: orgId,
          warehouseId: wh1,
          status: "IN_PROGRESS",
          lines: [{ productId: "CB0301", quantity: 1, unit: "pallet", palletsScanned: [] }],
          paso: 2,
        },
      );
    });

    const db = testEnv.authenticatedContext("operator-1").firestore();
    await assertSucceeds(
      updateDoc(doc(db, `organizations/${orgId}/shipments/shipment-in-progress`), {
        lines: [
          {
            productId: "CB0301",
            quantity: 1,
            unit: "pallet",
            palletsScanned: ["TQR-zwecewem-001"],
          },
        ],
        paso: 3,
        updatedAt: serverTimestamp(),
      }),
    );
  });

  rulesTest("denies an in-progress shipment from changing its warehouse ownership", async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(
        doc(context.firestore(), `organizations/${orgId}/shipments/shipment-in-progress`),
        {
          id: "shipment-in-progress",
          organizationId: orgId,
          warehouseId: wh1,
          status: "IN_PROGRESS",
          lines: [],
          paso: 2,
        },
      );
    });

    const db = testEnv.authenticatedContext("operator-1").firestore();
    await assertFails(
      updateDoc(doc(db, `organizations/${orgId}/shipments/shipment-in-progress`), {
        warehouseId: wh2,
        updatedAt: serverTimestamp(),
      }),
    );
  });

  rulesTest("denies an in-progress shipment from changing its display name", async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(
        doc(context.firestore(), `organizations/${orgId}/shipments/shipment-in-progress`),
        {
          id: "shipment-in-progress",
          organizationId: orgId,
          warehouseId: wh1,
          status: "IN_PROGRESS",
          lines: [],
          bodega: "Tehuacan-1",
          paso: 2,
        },
      );
    });

    const db = testEnv.authenticatedContext("operator-1").firestore();
    await assertFails(
      updateDoc(doc(db, `organizations/${orgId}/shipments/shipment-in-progress`), {
        bodega: "Tehuacan-2",
        updatedAt: serverTimestamp(),
      }),
    );
  });

  rulesTest("denies an in-progress shipment from changing its status", async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(
        doc(context.firestore(), `organizations/${orgId}/shipments/shipment-in-progress`),
        {
          id: "shipment-in-progress",
          organizationId: orgId,
          warehouseId: wh1,
          status: "IN_PROGRESS",
          lines: [],
          paso: 2,
        },
      );
    });

    const db = testEnv.authenticatedContext("operator-1").firestore();
    await assertFails(
      updateDoc(doc(db, `organizations/${orgId}/shipments/shipment-in-progress`), {
        status: "COMPLETED",
        updatedAt: serverTimestamp(),
      }),
    );
  });

  rulesTest("accepts legacy scalar warehouse membership aliases for shipment create", async () => {
    await testEnv!.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), `organizations/${orgId}/users/legacy-create`), {
        ...membership("legacy-create", "OPERATOR", "Tehuacan-1"),
      });
    });

    const db = testEnv!.authenticatedContext("legacy-create").firestore();
    await assertSucceeds(
      setDoc(doc(db, `organizations/${orgId}/shipments/shipment-legacy-create`), {
        id: "shipment-legacy-create",
        organizationId: orgId,
        warehouseId: wh1,
        status: "PROGRAMMED",
        lines: [],
      }),
    );
  });

  rulesTest("accepts legacy list warehouse membership aliases for shipment update", async () => {
    await testEnv!.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, `organizations/${orgId}/users/legacy-update`), {
        ...membership("legacy-update", "OPERATOR", null),
        warehouseIds: ["ALM-001"],
      });
      await setDoc(doc(db, `organizations/${orgId}/shipments/shipment-legacy-update`), {
        id: "shipment-legacy-update",
        organizationId: orgId,
        warehouseId: wh1,
        status: "PROGRAMMED",
        lines: [],
      });
    });

    const db = testEnv!.authenticatedContext("legacy-update").firestore();
    await assertSucceeds(
      updateDoc(doc(db, `organizations/${orgId}/shipments/shipment-legacy-update`), {
        status: "IN_PROGRESS",
        lines: [],
      }),
    );
  });

  rulesTest("permits piloto-1 only for active members scoped to that warehouse", async () => {
    await testEnv!.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), `organizations/${orgId}/users/pilot-operator`), {
        ...membership("pilot-operator", "OPERATOR", pilotWarehouse),
      });
    });

    const authorizedDb = testEnv!.authenticatedContext("pilot-operator").firestore();
    await assertSucceeds(
      setDoc(doc(authorizedDb, `organizations/${orgId}/shipments/shipment-pilot-authorized`), {
        id: "shipment-pilot-authorized",
        organizationId: orgId,
        warehouseId: pilotWarehouse,
        status: "PROGRAMMED",
        lines: [],
      }),
    );

    const otherWarehouseDb = testEnv!.authenticatedContext("operator-1").firestore();
    await assertFails(
      setDoc(doc(otherWarehouseDb, `organizations/${orgId}/shipments/shipment-pilot-wrong-scope`), {
        id: "shipment-pilot-wrong-scope",
        organizationId: orgId,
        warehouseId: pilotWarehouse,
        status: "PROGRAMMED",
        lines: [],
      }),
    );

    const noMembershipDb = testEnv!.authenticatedContext("pilot-no-membership").firestore();
    await assertFails(
      setDoc(doc(noMembershipDb, `organizations/${orgId}/shipments/shipment-pilot-no-membership`), {
        id: "shipment-pilot-no-membership",
        organizationId: orgId,
        warehouseId: pilotWarehouse,
        status: "PROGRAMMED",
        lines: [],
      }),
    );
  });

  rulesTest("denies creating a shipment directly in a terminal status", async () => {
    const db = testEnv!.authenticatedContext("operator-1").firestore();
    await assertFails(
      setDoc(doc(db, `organizations/${orgId}/shipments/shipment-already-completed`), {
        id: "shipment-already-completed",
        organizationId: orgId,
        warehouseId: wh1,
        status: "COMPLETED",
        lines: [],
      }),
    );
  });

  rulesTest("keeps pallet shipment claims backend-owned", async () => {
    await testEnv!.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), `organizations/${orgId}/receptions/reception-claim`), {
        id: "reception-claim",
        organizationId: orgId,
        warehouseId: wh1,
        status: "IN_PROGRESS",
      });
    });

    const db = testEnv!.authenticatedContext("operator-1").firestore();
    await assertFails(
      setDoc(doc(db, `organizations/${orgId}/receptions/reception-claim/pallets/pallet-claimed`), {
        id: "pallet-claimed",
        organizationId: orgId,
        warehouseId: wh1,
        receptionId: "reception-claim",
        productId: "CB0301",
        qrIdentifier: "TQR-CLAIM-001",
        shipmentId: "shipment-1",
      }),
    );
    await assertFails(
      updateDoc(doc(db, `organizations/${orgId}/receptions/rec-pallet-wh1/pallets/pallet-wh1`), {
        shipmentId: "shipment-1",
      }),
    );
  });

  rulesTest("denies client rewrites of critical pallet inventory facts", async () => {
    const db = testEnv!.authenticatedContext("operator-1").firestore();
    const palletRef = doc(
      db,
      `organizations/${orgId}/receptions/rec-pallet-wh1/pallets/pallet-wh1`,
    );

    for (const [field, value] of Object.entries({
      id: "pallet-rewritten",
      organizationId: "other-org",
      receptionId: "other-reception",
      warehouseId: wh2,
      qrIdentifier: "forged-qr",
      productId: "forged-product",
      quantity: 999999,
      lot: "forged-lot",
      expiryDate: Timestamp.now(),
      status: "STORED",
    })) {
      await assertFails(updateDoc(palletRef, { [field]: value }));
    }
  });

  rulesTest("denies a tarima created against another warehouse's embarque", async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), `organizations/${orgId}/embarques/embarque-wh2`), {
        organizationId: orgId,
        warehouseId: wh2,
        status: "planned",
        totalTarimas: 1,
        tarimasCompletadas: 0,
      });
    });

    const db = testEnv.authenticatedContext("operator-1").firestore();
    await assertFails(
      setDoc(doc(db, `organizations/${orgId}/embarques/embarque-wh2/tarimas/tarima-1`), {
        id: "tarima-1",
        organizationId: orgId,
        warehouseId: wh2,
        embarqueId: "embarque-wh2",
        status: "pending",
      }),
    );
  });

  describe("open sign-up self-provisioning", () => {
    const userPath = (uid: string) => `organizations/${orgId}/users/${uid}`;
    const provisionedProfile = (uid: string, overrides: Record<string, unknown> = {}) => ({
      userId: uid,
      organizationId: orgId,
      role: "ALMACENISTA",
      status: "ACTIVE",
      warehouseIds: [wh1, wh2],
      displayName: "Nuevo Usuario",
      email: "nuevo@example.com",
      ...overrides,
    });

    rulesTest("denies a non-admin from self-provisioning a membership", async () => {
      const db = testEnv!.authenticatedContext("new-user-1").firestore();
      await assertFails(setDoc(doc(db, userPath("new-user-1")), provisionedProfile("new-user-1")));
    });

    rulesTest("allows an org admin to create a membership for another user", async () => {
      const db = testEnv!.authenticatedContext("admin-1").firestore();
      await assertSucceeds(
        setDoc(doc(db, userPath("new-member-1")), provisionedProfile("new-member-1")),
      );
    });

    rulesTest("denies self-provisioning when unauthenticated", async () => {
      const db = testEnv!.unauthenticatedContext().firestore();
      await assertFails(setDoc(doc(db, userPath("anon-1")), provisionedProfile("anon-1")));
    });

    rulesTest("denies self-provisioning for another uid", async () => {
      const db = testEnv!.authenticatedContext("attacker-1").firestore();
      await assertFails(setDoc(doc(db, userPath("victim-1")), provisionedProfile("victim-1")));
    });

    rulesTest("denies a pending status because there is no approval queue", async () => {
      const db = testEnv!.authenticatedContext("new-user-2").firestore();
      await assertFails(
        setDoc(
          doc(db, userPath("new-user-2")),
          provisionedProfile("new-user-2", { status: "PENDING" }),
        ),
      );
    });

    rulesTest("denies self-elevation to manager, admin, or super admin", async () => {
      const db = testEnv!.authenticatedContext("new-user-3").firestore();
      await assertFails(
        setDoc(
          doc(db, userPath("new-user-3")),
          provisionedProfile("new-user-3", { role: "GERENTE_ALMACEN" }),
        ),
      );
      await assertFails(
        setDoc(
          doc(db, userPath("new-user-3")),
          provisionedProfile("new-user-3", { role: "ADMIN" }),
        ),
      );
      await assertFails(
        setDoc(
          doc(db, userPath("new-user-4")),
          provisionedProfile("new-user-4", { role: "SUPER_ADMIN" }),
        ),
      );
    });

    rulesTest("denies narrowing or widening the warehouse scope", async () => {
      const db = testEnv!.authenticatedContext("new-user-5").firestore();
      await assertFails(
        setDoc(
          doc(db, userPath("new-user-5")),
          provisionedProfile("new-user-5", { warehouseIds: [wh1] }),
        ),
      );
      await assertFails(
        setDoc(
          doc(db, userPath("new-user-6")),
          provisionedProfile("new-user-6", { warehouseIds: [wh1, wh2, "wh_other"] }),
        ),
      );
    });

    rulesTest("denies unknown fields and a non-null legacy warehouseId", async () => {
      const db = testEnv!.authenticatedContext("new-user-7").firestore();
      await assertFails(
        setDoc(
          doc(db, userPath("new-user-7")),
          provisionedProfile("new-user-7", { isAdmin: true }),
        ),
      );
      await assertFails(
        setDoc(
          doc(db, userPath("new-user-8")),
          provisionedProfile("new-user-8", { warehouseId: wh1 }),
        ),
      );
    });

    rulesTest("denies overlong display fields", async () => {
      const db = testEnv!.authenticatedContext("new-user-9").firestore();
      await assertFails(
        setDoc(
          doc(db, userPath("new-user-9")),
          provisionedProfile("new-user-9", { displayName: "x".repeat(121) }),
        ),
      );
      await assertFails(
        setDoc(
          doc(db, userPath("new-user-10")),
          provisionedProfile("new-user-10", { email: `${"x".repeat(250)}@a.io` }),
        ),
      );
    });

    rulesTest("lets the owner reconcile display fields but not role or scope", async () => {
      const db = testEnv!.authenticatedContext("operator-1").firestore();
      await assertSucceeds(
        updateDoc(doc(db, userPath("operator-1")), {
          displayName: "Operador Uno",
          email: "op1@example.com",
        }),
      );
      await assertFails(updateDoc(doc(db, userPath("operator-1")), { role: "ADMIN" }));
      await assertFails(updateDoc(doc(db, userPath("operator-1")), { status: "INACTIVE" }));
      await assertFails(updateDoc(doc(db, userPath("operator-1")), { warehouseIds: [wh1, wh2] }));
    });

    rulesTest("lets an admin drive the membership lifecycle", async () => {
      const db = testEnv!.authenticatedContext("admin-1").firestore();
      await assertSucceeds(updateDoc(doc(db, userPath("operator-1")), { role: "SUPERVISOR" }));
    });

    rulesTest("denies a non-admin editing another member's lifecycle", async () => {
      const db = testEnv!.authenticatedContext("operator-1").firestore();
      await assertFails(updateDoc(doc(db, userPath("supervisor-1")), { role: "ADMIN" }));
      await assertFails(updateDoc(doc(db, userPath("supervisor-1")), { status: "INACTIVE" }));
      await assertFails(deleteDoc(doc(db, userPath("supervisor-1"))));
    });
  });
});

describe.skipIf(!rulesEmulatorConfigured)("Labeling module security rules (emulator)", () => {
  const labelingBatchPath = `organizations/${orgId}/labelingBatches/labeling-batch-test`;
  const labelingProjectionPath = `organizations/${orgId}/labelingProjections/labeling-projection-test`;
  const childCollections = [
    "lines",
    "assignments",
    "returns",
    "outputPallets",
    "discrepancies",
    "ledger",
    "projections",
  ] as const;

  async function seedLabelingFixtures() {
    await testEnv!.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await Promise.all([
        setDoc(
          doc(db, `organizations/${orgId}/users/labeling-pilot`),
          membership("labeling-pilot", "SUPERVISOR", pilotWarehouse),
        ),
        setDoc(
          doc(db, `organizations/${orgId}/users/labeling-other`),
          membership("labeling-other", "SUPERVISOR", wh1),
        ),
        setDoc(doc(db, labelingBatchPath), {
          organizationId: orgId,
          warehouseId: pilotWarehouse,
          status: "planned",
          version: 2,
        }),
        setDoc(doc(db, labelingProjectionPath), {
          organizationId: orgId,
          warehouseId: pilotWarehouse,
          trackingKey: "prod-agua-mineral|LOT-1|2027-01-01",
          receivedBoxes: 10,
          inLabelingBoxes: 0,
          workedBoxes: 10,
        }),
        setDoc(doc(db, `organizations/${orgId}/labelingIdempotency/server-created`), {
          key: "server-created",
        }),
        ...childCollections.map((collectionName) =>
          setDoc(doc(db, `${labelingBatchPath}/${collectionName}/seed`), {
            organizationId: orgId,
            // Deliberately forged: authorization must come from the parent batch.
            warehouseId: wh1,
            batchId: "labeling-batch-test",
          }),
        ),
      ]);
    });
  }

  rulesTest("inherits child read scope from the batch parent", async () => {
    await seedLabelingFixtures();
    const pilotDb = testEnv!.authenticatedContext("labeling-pilot").firestore();
    const otherDb = testEnv!.authenticatedContext("labeling-other").firestore();

    await assertSucceeds(getDoc(doc(pilotDb, labelingBatchPath)));
    await assertFails(getDoc(doc(otherDb, labelingBatchPath)));
    for (const collectionName of childCollections) {
      const childPath = `${labelingBatchPath}/${collectionName}/seed`;
      await assertSucceeds(getDoc(doc(pilotDb, childPath)));
      await assertFails(getDoc(doc(otherDb, childPath)));
    }
  });

  rulesTest("denies reads of orphaned labeling children", async () => {
    const pilotDb = testEnv!.authenticatedContext("labeling-pilot").firestore();
    await testEnv!.withSecurityRulesDisabled(async (context) => {
      await setDoc(
        doc(
          context.firestore(),
          `organizations/${orgId}/labelingBatches/missing-parent/assignments/orphan`,
        ),
        { organizationId: orgId, warehouseId: pilotWarehouse, batchId: "missing-parent" },
      );
    });
    await assertFails(
      getDoc(
        doc(pilotDb, `organizations/${orgId}/labelingBatches/missing-parent/assignments/orphan`),
      ),
    );
  });

  rulesTest("denies every direct client mutation in the labeling domain", async () => {
    await seedLabelingFixtures();
    const pilotDb = testEnv!.authenticatedContext("labeling-pilot").firestore();
    const adminDb = testEnv!.authenticatedContext("admin-1").firestore();

    await assertFails(
      setDoc(doc(pilotDb, `organizations/${orgId}/labelingBatches/client-created`), {
        organizationId: orgId,
        warehouseId: pilotWarehouse,
        status: "draft",
        version: 1,
      }),
    );
    await assertFails(updateDoc(doc(pilotDb, labelingBatchPath), { version: 3 }));
    await assertFails(deleteDoc(doc(adminDb, labelingBatchPath)));

    for (const collectionName of childCollections) {
      const seedPath = `${labelingBatchPath}/${collectionName}/seed`;
      await assertFails(
        setDoc(doc(pilotDb, `${labelingBatchPath}/${collectionName}/client-created`), {
          organizationId: orgId,
          warehouseId: pilotWarehouse,
          batchId: "labeling-batch-test",
        }),
      );
      await assertFails(updateDoc(doc(pilotDb, seedPath), { clientMutation: true }));
      await assertFails(deleteDoc(doc(adminDb, seedPath)));
    }

    await assertFails(
      setDoc(doc(pilotDb, `${labelingBatchPath}/idempotency/client-created`), { key: "client" }),
    );
    await assertFails(
      setDoc(doc(pilotDb, `organizations/${orgId}/labelingIdempotency/client-created`), {
        key: "client",
      }),
    );
  });

  rulesTest("allows warehouse-scoped reads of flat labeling projections", async () => {
    await seedLabelingFixtures();
    const pilotDb = testEnv!.authenticatedContext("labeling-pilot").firestore();
    const otherDb = testEnv!.authenticatedContext("labeling-other").firestore();

    await assertSucceeds(getDoc(doc(pilotDb, labelingProjectionPath)));
    await assertFails(getDoc(doc(otherDb, labelingProjectionPath)));
  });

  rulesTest("denies every direct client mutation of flat labeling projections", async () => {
    await seedLabelingFixtures();
    const pilotDb = testEnv!.authenticatedContext("labeling-pilot").firestore();
    const adminDb = testEnv!.authenticatedContext("admin-1").firestore();

    await assertFails(
      setDoc(doc(pilotDb, `organizations/${orgId}/labelingProjections/client-created`), {
        organizationId: orgId,
        warehouseId: pilotWarehouse,
        workedBoxes: 1,
      }),
    );
    await assertFails(updateDoc(doc(pilotDb, labelingProjectionPath), { workedBoxes: 99 }));
    await assertFails(deleteDoc(doc(adminDb, labelingProjectionPath)));
  });

  rulesTest("denies direct client reads and writes of labeling idempotency receipts", async () => {
    await seedLabelingFixtures();
    const pilotDb = testEnv!.authenticatedContext("labeling-pilot").firestore();
    const receiptPath = `organizations/${orgId}/labelingIdempotency/server-created`;

    await assertFails(getDoc(doc(pilotDb, receiptPath)));
    await assertFails(
      setDoc(doc(pilotDb, `organizations/${orgId}/labelingIdempotency/client-created`), {
        key: "client",
      }),
    );
    await assertFails(updateDoc(doc(pilotDb, receiptPath), { key: "changed" }));
    await assertFails(deleteDoc(doc(pilotDb, receiptPath)));
  });
});
