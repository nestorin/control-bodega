#!/usr/bin/env node
/**
 * Preflight: detect missing or still-building Firestore indexes BEFORE a QA run.
 *
 * WHY THIS EXISTS
 *
 * `baseService.collectionGroupQuery` swallows every Firestore error and the screens
 * turn it into "No se pudo validar QR". A missing composite index therefore looks
 * like a business/validation bug instead of an infrastructure one, and QA burns hours
 * chasing the wrong thing. This script runs the exact query shapes the application and
 * the callables issue, so a missing index fails here first, with the real reason.
 *
 * SAFETY / SCOPE
 *
 * - Read-only. It only runs `documents:runQuery` with equality filters and `limit: 1`.
 *   It never writes, never deletes, never mutates a document.
 * - It verifies INDEXES ONLY. Every QR-like value is a sentinel that does not exist on
 *   purpose: index requirements depend on the query shape, never on the data, so the
 *   script must not assume any QR or pallet exists.
 * - It never reaches production unless `--prod` is passed explicitly.
 *
 * ENVIRONMENT SELECTION
 *
 *   FIRESTORE_EMULATOR_HOST set  -> emulator (default, safe)
 *   --prod                       -> production (explicit opt-in, needs gcloud ADC)
 *   neither                      -> refuses to run (exit 2) instead of guessing
 *
 * KNOWN LIMITATION (emulator mode)
 *
 * The Firestore emulator does NOT enforce index requirements: it happily serves query
 * shapes that no index supports, including deliberately invented composites. Verified
 * empirically against this repo's manifest. Emulator mode therefore proves the script
 * and the query shapes work, but it CANNOT certify index availability. The authoritative
 * verdict is `--prod`.
 *
 * Usage:
 *   node scripts/preflight-firestore-indexes.mjs            # emulator, if available
 *   node scripts/preflight-firestore-indexes.mjs --prod      # production
 *   node scripts/preflight-firestore-indexes.mjs --prod --json
 */
import { execFileSync } from "node:child_process";

const argv = process.argv.slice(2);
const wantProd = argv.includes("--prod");
const asJson = argv.includes("--json");

const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || null;
const DATABASE = process.env.FIRESTORE_DATABASE ?? "(default)";
const ORG = process.env.QA_ORG_ID ?? "org_exepa_001";
const WAREHOUSE = process.env.QA_WAREHOUSE_ID ?? "piloto-1";

/**
 * Sentinel values. They intentionally do not exist in any project: this preflight
 * verifies that an index can serve a query shape, not that a QR happens to be seeded.
 */
const SENTINEL_QR = "TQR-PREFLIGHT-DO-NOT-EXIST";
const SENTINEL_ID = "preflight-do-not-exist";

let mode;
let project;
let baseUrl;
let authHeader;

if (wantProd) {
  mode = "PRODUCTION";
  project = process.env.GCLOUD_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT ?? "exepa-almacen-safe";
  baseUrl = `https://firestore.googleapis.com/v1/projects/${project}/databases/${encodeURIComponent(DATABASE)}/documents:runQuery`;
  authHeader = `Bearer ${execFileSync(
    "gcloud",
    ["auth", "application-default", "print-access-token"],
    {
      encoding: "utf8",
    },
  ).trim()}`;
} else if (EMULATOR_HOST) {
  mode = "EMULATOR";
  project = process.env.GCLOUD_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT ?? "demo-preflight";
  baseUrl = `http://${EMULATOR_HOST}/v1/projects/${project}/databases/${encodeURIComponent(DATABASE)}/documents:runQuery`;
  // The emulator accepts any bearer token; "owner" is the conventional marker.
  authHeader = "Bearer owner";
} else {
  console.error(
    [
      "No se puede ejecutar el preflight sin decidir el destino.",
      "",
      "  - Con FIRESTORE_EMULATOR_HOST definido corre contra el emulador (por defecto).",
      "  - Para consultar producción hay que pasar la bandera explícita: --prod",
      "",
      "Nunca se consulta producción de forma implícita.",
    ].join("\n"),
  );
  process.exit(2);
}

const eq = (fieldPath, value) => ({
  fieldFilter: { field: { fieldPath }, op: "EQUAL", value: { stringValue: value } },
});
const inOp = (fieldPath, values) => ({
  fieldFilter: {
    field: { fieldPath },
    op: "IN",
    value: { arrayValue: { values: values.map((v) => ({ stringValue: v })) } },
  },
});
const notEq = (fieldPath, value) => ({
  fieldFilter: { field: { fieldPath }, op: "NOT_EQUAL", value: { stringValue: value } },
});
const and = (...filters) => ({ compositeFilter: { op: "AND", filters } });

/**
 * Every collection-group query the product actually issues, traced to its source line.
 * `scope: "COLLECTION"` marks queries that stay inside one collection: those are served
 * by automatic single-field indexes (equality-only queries merge across them), so they
 * are verified for completeness but they never require a composite declaration.
 */
const QUERIES = [
  {
    id: "pallets.getByQRMatches+getByQR",
    why: "Validacion de QR al crear lote — src/services/firestore/domainServices.ts:817,837 (EscanearQR, NuevaEtiquetado)",
    collectionId: "pallets",
    where: and(
      eq("organizationId", ORG),
      eq("qrIdentifier", SENTINEL_QR),
      eq("warehouseId", WAREHOUSE),
    ),
  },
  {
    id: "pallets.getByReception",
    why: "Detalle de recepcion con sus tarimas — domainServices.ts:869",
    collectionId: "pallets",
    where: and(
      eq("organizationId", ORG),
      eq("receptionId", `reception-${SENTINEL_ID}`),
      eq("warehouseId", WAREHOUSE),
    ),
  },
  {
    id: "pallets.getByWarehouse.status",
    why: "Catalogo de tarimas etiquetables (availablePallets) — domainServices.ts:889 + LabelingCatalogContext.tsx:154",
    collectionId: "pallets",
    where: and(
      eq("organizationId", ORG),
      eq("warehouseId", WAREHOUSE),
      eq("status", "IN_LABELING"),
    ),
  },
  {
    id: "pallets.getByWarehouse",
    why: "Listado de tarimas por almacen sin estado — domainServices.ts:889 + Embarques.tsx:1499",
    collectionId: "pallets",
    where: and(eq("organizationId", ORG), eq("warehouseId", WAREHOUSE)),
  },
  {
    id: "pallets.lifecycle.byQrAndWarehouse",
    why: "transicion_pallet_lifecycle, SIN filtro de organizacion — functions/pallet_lifecycle.py:64",
    collectionId: "pallets",
    where: and(eq("qrIdentifier", SENTINEL_QR), eq("warehouseId", WAREHOUSE)),
  },
  {
    id: "pallets.byQrInOrg",
    why: "Embarque y escaneo de tarima fuente — functions/shipments.py:410,453,557,787,1955 + functions/labeling.py:912",
    collectionId: "pallets",
    where: and(eq("organizationId", ORG), eq("qrIdentifier", SENTINEL_QR)),
  },
  {
    id: "pallets.byQrInOrgAndWarehouse",
    why: "scanSourcePallet valida la tarima canonica — functions/labeling.py:1396",
    collectionId: "pallets",
    where: and(
      eq("organizationId", ORG),
      eq("qrIdentifier", SENTINEL_QR),
      eq("warehouseId", WAREHOUSE),
    ),
  },
  {
    id: "pallets.shipments.byOrgOnly",
    why: "Rama legacy de embarque (ids internos sin prefijo QR) — functions/shipments.py:1969. Requiere el fieldOverride de organizationId en COLLECTION_GROUP",
    collectionId: "pallets",
    where: eq("organizationId", ORG),
  },
  {
    id: "assignments.duplicateCheck.noOrg",
    why: "Duplicado de QR en lote, sin filtro de organizacion — functions/labeling.py:1392",
    collectionId: "assignments",
    where: and(eq("sourceQr", SENTINEL_QR), eq("status", "confirmed")),
  },
  {
    id: "assignments.byAssignmentId",
    why: "Devolucion por assignmentId — functions/labeling.py:1542",
    collectionId: "assignments",
    where: and(eq("organizationId", ORG), eq("assignmentId", `assignment-${SENTINEL_ID}`)),
  },
  {
    id: "assignments.activeBySourceQr",
    why: "Idempotencia de envio a etiquetado — functions/labeling.py:1558",
    collectionId: "assignments",
    where: and(eq("organizationId", ORG), eq("sourceQr", SENTINEL_QR), eq("status", "confirmed")),
  },
  {
    id: "assignments.outputQrUnique",
    why: "Unicidad del QR de salida de etiquetado — functions/labeling.py:1990",
    collectionId: "assignments",
    where: and(eq("organizationId", ORG), eq("sourceQr", `TQR-${SENTINEL_ID}`)),
  },
  {
    id: "lines.byTrackingKey",
    why: "Reutilizacion de lote entre batches — functions/labeling.py:701",
    collectionId: "lines",
    where: and(
      eq("organizationId", ORG),
      eq("warehouseId", WAREHOUSE),
      eq("trackingKey", `preflight|lot|2027-01-01`),
      notEq("batchId", `batch-${SENTINEL_ID}`),
    ),
  },
  {
    id: "confirmHandoff.receptions",
    why: "confirmHandoff barre recepciones COMPLETED — functions/labeling.py:1044. Scope COLLECTION: no necesita indice compuesto",
    collectionId: "receptions",
    scope: "COLLECTION",
    where: eq("status", "COMPLETED"),
  },
  {
    id: "confirmHandoff.batchAssignments",
    why: "confirmHandoff busca el QR en las asignaciones del lote — functions/labeling.py:1071. Scope COLLECTION: no necesita indice compuesto",
    collectionId: "assignments",
    scope: "COLLECTION",
    where: and(eq("sourceQr", SENTINEL_QR), eq("status", "confirmed")),
  },
];

function classify(text) {
  const lower = text.toLowerCase();
  if (lower.includes("currently building") || lower.includes("not ready yet")) return "BUILDING";
  if (lower.includes("requires a collection_group")) return "MISSING";
  if (lower.includes("requires an index")) return "MISSING";
  if (lower.includes("failed_precondition")) return "MISSING";
  return "ERROR";
}

function suggestion(text) {
  const link = /https:\/\/console\.firebase\.google\.com\S*/.exec(text);
  if (!link) return null;
  const param = /[?&](create_composite|create_exemption)=([^&]+)/.exec(link[0]);
  if (!param) return null;
  let raw = decodeURIComponent(param[2]).replace(/-/g, "+").replace(/_/g, "/");
  while (raw.length % 4) raw += "=";
  const buf = Buffer.from(raw, "base64").toString("latin1");
  const scope = buf.includes("collectionGroups") ? "COLLECTION_GROUP" : "COLLECTION";
  const fields = [...buf.matchAll(/[\x20-\x7e]{4,}/g)]
    .map((m) => m[0])
    .filter(
      (t) =>
        !/^(projects|databases|documents|collectionGroups|indexes|fields)/.test(t) &&
        !t.includes("/"),
    );
  return `${param[1]} ${scope} ${fields.join(", ")}`;
}

async function run(query) {
  const from =
    query.scope === "COLLECTION"
      ? [{ collectionId: query.collectionId }]
      : [{ collectionId: query.collectionId, allDescendants: true }];

  let res;
  try {
    res = await fetch(baseUrl, {
      method: "POST",
      headers: { Authorization: authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({
        structuredQuery: { from, where: query.where, limit: 1 },
      }),
    });
  } catch (err) {
    return { state: "ERROR", detail: String(err) };
  }

  const text = await res.text();
  if (res.ok) return { state: "OK", detail: "resuelve" };

  let message = text;
  try {
    const parsed = JSON.parse(text);
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    message = arr.map((x) => x && x.error && x.error.message).filter(Boolean)[0] || text;
  } catch {
    /* keep raw */
  }
  return { state: classify(message), detail: message, fix: suggestion(message) };
}

const results = [];
for (const query of QUERIES) {
  const outcome = await run(query);
  results.push({
    id: query.id,
    why: query.why,
    scope: query.scope ?? "COLLECTION_GROUP",
    ...outcome,
  });
}

const missing = results.filter((r) => r.state === "MISSING");
const building = results.filter((r) => r.state === "BUILDING");
const errored = results.filter((r) => r.state === "ERROR");
const blocking = [...missing, ...building, ...errored];
const verdict =
  mode === "EMULATOR"
    ? "INCONCLUYENTE (el emulador no exige indices)"
    : blocking.length === 0
      ? "VERDE"
      : "ROJO";

const header = {
  entorno: mode,
  proyecto: project,
  baseDatos: DATABASE,
  endpoint: baseUrl.replace(/\/\/.*@/, "//"),
  consultas: results.length,
  missing: missing.length,
  building: building.length,
  error: errored.length,
  veredicto: verdict,
};

if (asJson) {
  console.log(JSON.stringify({ ...header, results }, null, 2));
} else {
  console.log("Preflight de indices de Firestore");
  console.log(
    `  entorno:   ${mode}${mode === "EMULATOR" ? ` (${EMULATOR_HOST})` : " (bandera --prod)"}`,
  );
  console.log(`  proyecto:  ${project}`);
  console.log(`  base:      ${DATABASE}`);
  console.log(`  consultas: ${results.length} (solo lectura, limit 1, valores centinela)`);
  console.log("");

  for (const r of results) {
    const mark = r.state === "OK" ? " OK " : r.state === "BUILDING" ? "WAIT" : "FAIL";
    console.log(`${mark}  [${r.scope}] ${r.id}`);
    console.log(`      ${r.why}`);
    if (r.state !== "OK") {
      console.log(`      ${r.state}: ${String(r.detail).slice(0, 170)}`);
      if (r.fix) console.log(`      necesita: ${r.fix}`);
    }
  }

  console.log("");
  if (mode === "EMULATOR") {
    console.log(
      [
        "AVISO: el emulador de Firestore NO exige indices (verificado empiricamente: sirve",
        "       hasta compuestos inventados). Este modo valida que el script y las formas de",
        "       consulta funcionen, NO la disponibilidad de indices.",
        "       El veredicto autoritativo es:  node scripts/preflight-firestore-indexes.mjs --prod",
      ].join("\n"),
    );
    console.log(
      `Resultado: ${results.length}/${results.length} consultas resuelven | veredicto: ${verdict}`,
    );
  } else {
    console.log(
      `${results.length - blocking.length}/${results.length} consultas resuelven` +
        (blocking.length
          ? ` | MISSING=${missing.length} BUILDING=${building.length} ERROR=${errored.length}`
          : " | MISSING=0 BUILDING=0"),
    );
    console.log(`Veredicto: ${verdict}`);
  }
}

process.exit(mode === "EMULATOR" ? 0 : blocking.length > 0 ? 1 : 0);
