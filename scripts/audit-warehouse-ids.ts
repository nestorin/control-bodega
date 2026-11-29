#!/usr/bin/env tsx
/**
 * READ-ONLY audit of the warehouse identities of an organization.
 *
 * The script NEVER writes, creates, updates or deletes anything: it only
 * lists the warehouse documents and classifies their identity against the
 * model the application and the security rules share.
 *
 * Identity model (see src/config/warehouses.ts):
 * - canonical ids: the identities the application knows by name.
 * - user-created ids: the `ALM-###` namespace minted by the application.
 *   ALM-001 and ALM-002 are RESERVED and can never identify a document.
 * - console ids: the `wh_<slug>` namespace of a warehouse created outside
 *   the application. The key is case-sensitive and is returned verbatim.
 *
 * A document is reported when its key cannot be addressed by the application
 * (BLOCKING) or when it keeps a legacy key that differs from its internal id
 * (ADVISORY, the known production pilot warehouse).
 *
 * Exit code: 0 when there is no blocking finding, 1 when at least one
 * warehouse identity needs an operator decision.
 *
 * Run:
 *   pnpm audit:warehouse-ids
 *   FIREBASE_ORG_ID=org_exepa_001 pnpm audit:warehouse-ids
 *
 * Credentials: Firebase Admin SDK (Application Default Credentials, or
 * GOOGLE_APPLICATION_CREDENTIALS pointing at a service-account key).
 */

import { initializeApp, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import {
  isConsoleWarehouseId,
  isUserCreatedWarehouseId,
  LEGACY_RESERVED_WAREHOUSE_CODES,
  WAREHOUSE_IDS,
} from "../src/config/warehouses";

const ORG_ID = process.env.FIREBASE_ORG_ID ?? "org_exepa_001";
const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "exepa-almacen-safe";

type Finding = {
  key: string;
  internalId: unknown;
  reasons: string[];
  blocking: boolean;
};

function getDb() {
  const app = getApps()[0] ?? initializeApp({ projectId: PROJECT_ID });
  return getFirestore(app);
}

function classifyKey(key: string): string {
  if ((Object.values(WAREHOUSE_IDS) as readonly string[]).includes(key)) return "canonical";
  if (isUserCreatedWarehouseId(key)) return "user-created";
  if (isConsoleWarehouseId(key)) return "console";
  if ((LEGACY_RESERVED_WAREHOUSE_CODES as readonly string[]).includes(key)) return "reserved";
  return "unknown";
}

async function main() {
  const db = getDb();
  const snapshot = await db.collection("organizations").doc(ORG_ID).collection("warehouses").get();

  const canonicalIds = new Set<string>(Object.values(WAREHOUSE_IDS));
  const findings: Finding[] = [];
  let valid = 0;

  for (const document of snapshot.docs) {
    const data = document.data();
    const internalId = data.id;
    const reasons: string[] = [];
    let blocking = false;

    const classification = classifyKey(document.id);
    if (classification === "unknown") {
      reasons.push("unclassifiable-key");
      blocking = true;
    }
    if (classification === "reserved") {
      reasons.push("reserved-code");
      blocking = true;
    }
    if (typeof internalId !== "string") {
      reasons.push("missing-internal-id");
      blocking = true;
    } else if (internalId !== document.id) {
      if (canonicalIds.has(internalId)) {
        // The application addresses the warehouse by its internal id and the
        // canonical fast path of the rules covers it. Informative only.
        reasons.push("legacy-key");
      } else {
        // The rules resolve a non-canonical id through the document key, so
        // the application would not be able to address this warehouse.
        reasons.push("key-id-mismatch");
        blocking = true;
      }
    }

    if (reasons.length === 0) {
      valid += 1;
      continue;
    }

    findings.push({ key: document.id, internalId, reasons, blocking });
  }

  const blocking = findings.filter((finding) => finding.blocking);

  console.log("warehouse-id audit");
  console.log(`project: ${PROJECT_ID}`);
  console.log(`org: ${ORG_ID}`);
  console.log(`scanned: ${snapshot.size}`);
  console.log(`valid: ${valid}`);
  console.log(`findings: ${findings.length} (blocking: ${blocking.length})`);

  // An empty scan is NOT a clean result: it means the project or the
  // organization path is wrong, and reporting "OK" would hide it.
  if (snapshot.size === 0) {
    console.log(
      `result: FAIL (no warehouse documents found in ${PROJECT_ID}/${ORG_ID}; ` +
        "check the project id and the organization id)",
    );
    process.exitCode = 1;
    return;
  }

  for (const [index, finding] of findings.entries()) {
    console.log(
      `[${index + 1}] key=${finding.key} id=${String(finding.internalId)} ${finding.blocking ? "BLOCKING" : "advisory"}`,
    );
    for (const reason of finding.reasons) {
      console.log(`    - ${reason}`);
    }
  }

  if (blocking.length > 0) {
    console.log("result: FAIL");
    process.exitCode = 1;
    return;
  }

  console.log("result: OK");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
