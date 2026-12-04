#!/usr/bin/env tsx
/**
 * READ-ONLY verification of the evidence retention policy.
 *
 * The policy: an evidence file is the physical proof of a custody event. It is
 * never overwritten and never deleted. A change writes a NEW versioned object
 * and Firestore points at the version that is currently valid, so the file
 * referenced by Firestore must ALWAYS be there.
 *
 * This script NEVER writes, creates, updates or deletes anything: it only
 * reads Firestore and Cloud Storage.
 *
 * It classifies every evidence reference into three classes:
 *
 * - MISSING (blocking): Firestore points at a Storage object that is gone.
 *   The file was deleted, so the custody trail is broken. Exit code 1.
 * - UNVERIFIABLE (advisory): the reference is not a Storage object at all
 *   (legacy records stored a local browser `blob:` URL). The evidence was
 *   never uploaded, so there is no file to check. Exit code 2 when there are
 *   no missing files, because the trail cannot be proven for those records.
 * - RETAINED (expected): Storage holds a file that no record references
 *   anymore. Under this policy that is CORRECT: the file is the history and
 *   it is never removed. `--inventory` lists them.
 *
 * Exit codes: 0 = every referenced file is present and verifiable,
 * 1 = at least one referenced file is missing (blocking),
 * 2 = no missing file, but at least one reference cannot be verified.
 *
 * Run:
 *   pnpm verify:evidence-retention
 *   pnpm verify:evidence-retention -- --inventory
 *
 * Credentials: Firebase Admin SDK (Application Default Credentials, or
 * GOOGLE_APPLICATION_CREDENTIALS pointing at a service-account key).
 */

import { initializeApp, getApps } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";

const ORG_ID = process.env.FIREBASE_ORG_ID ?? "org_exepa_001";
const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "exepa-almacen-safe";
const BUCKET_NAME = process.env.FIREBASE_STORAGE_BUCKET || `${PROJECT_ID}.firebasestorage.app`;
const INVENTORY = process.argv.includes("--inventory");

type Reference = {
  record: string;
  status: string;
  slot: string;
  path: string;
};

type Unverifiable = {
  record: string;
  status: string;
  slot: string;
  value: string;
  reason: string;
};

type Missing = {
  record: string;
  slot: string;
  path: string;
};

/**
 * Resolve a stored evidence reference to its Cloud Storage object path.
 *
 * The canonical form is the app-owned path. Legacy records may still hold a
 * download URL, whose object path is encoded in the URL.
 */
function toStoragePath(value: string): string | null {
  if (value.startsWith("organizations/")) return value;
  if (!value.startsWith("https://")) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const match = url.pathname.match(/^\/v0\/b\/[^/]+\/o\/(.+)$/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function folderOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index === -1 ? path : path.slice(0, index);
}

async function main() {
  const app = getApps()[0] ?? initializeApp({ projectId: PROJECT_ID });
  const db = getFirestore(app);
  const bucket = getStorage(app).bucket(BUCKET_NAME);

  const references: Reference[] = [];
  const unverifiable: Unverifiable[] = [];

  for (const collection of ["receptions", "shipments"]) {
    const snapshot = await db.collection("organizations").doc(ORG_ID).collection(collection).get();

    for (const document of snapshot.docs) {
      const data = document.data();
      const photos = data.evidencePhotos;
      if (!photos || typeof photos !== "object" || Array.isArray(photos)) continue;

      for (const [slot, raw] of Object.entries(photos as Record<string, unknown>)) {
        const values = Array.isArray(raw) ? raw : [raw];
        for (const value of values) {
          if (typeof value !== "string" || value.length === 0) continue;
          const path = toStoragePath(value);
          if (!path) {
            unverifiable.push({
              record: `${collection}/${document.id}`,
              status: String(data.status ?? "UNKNOWN"),
              slot,
              value,
              reason: value.startsWith("blob:")
                ? "legacy local browser URL: the evidence was never uploaded to Storage"
                : "the reference is not a Cloud Storage object of this bucket",
            });
            continue;
          }
          references.push({
            record: `${collection}/${document.id}`,
            status: String(data.status ?? "UNKNOWN"),
            slot,
            path,
          });
        }
      }
    }
  }

  const missing: Missing[] = [];
  let present = 0;
  for (const reference of references) {
    const [exists] = await bucket.file(reference.path).exists();
    if (exists) {
      present += 1;
      continue;
    }
    missing.push({
      record: reference.record,
      slot: reference.slot,
      path: reference.path,
    });
  }

  console.log(`Evidence retention check for ${ORG_ID} (project ${PROJECT_ID})`);
  console.log(`  bucket: ${BUCKET_NAME}`);
  console.log(`  referenced files: ${references.length}`);
  console.log(`  present in Storage: ${present}`);
  console.log(`  MISSING: ${missing.length}`);
  console.log(`  unverifiable references: ${unverifiable.length}`);

  if (INVENTORY) {
    const referencedPaths = new Set(references.map((reference) => reference.path));
    const [files] = await bucket.getFiles({ maxResults: 5000 });
    const folders = new Map<string, string[]>();
    for (const file of files) {
      const folder = folderOf(file.name);
      const names = folders.get(folder) ?? [];
      names.push(file.name);
      folders.set(folder, names);
    }
    let retained = 0;
    for (const folder of [...folders.keys()].sort()) {
      const names = (folders.get(folder) ?? []).sort();
      const historical = names.filter((name) => !referencedPaths.has(name));
      retained += historical.length;
      console.log(`  ${folder}/`);
      console.log(`    current: ${names.length - historical.length}`);
      console.log(`    retained without a current reference: ${historical.length}`);
      for (const name of historical) console.log(`      · ${name.slice(folder.length + 1)}`);
    }
    console.log(`  objects in the bucket: ${files.length}`);
    console.log(`  retained files without a current reference: ${retained}`);
  }

  for (const finding of missing) {
    console.log(`  ! ${finding.record} [${finding.slot}] ${finding.path}`);
    console.log("      Firestore references a file that is not in Storage");
  }
  for (const finding of unverifiable) {
    console.log(
      `  ? ${finding.record} [${finding.slot}] status=${finding.status} ${finding.value}`,
    );
    console.log(`      ${finding.reason}`);
  }

  if (missing.length > 0) {
    console.error("❌ A referenced evidence file is missing: the custody trail is broken.");
    process.exitCode = 1;
    return;
  }
  if (unverifiable.length > 0) {
    console.error(
      "⚠️  Every stored file is still in Storage, but some references cannot be verified.",
    );
    process.exitCode = 2;
    return;
  }
  console.log("✅ Every referenced evidence file is still in Storage.");
}

await main();
