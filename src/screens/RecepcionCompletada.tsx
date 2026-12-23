import { useState, useEffect, useMemo } from "react";
import { where } from "firebase/firestore";
import { isFeatureEnabled } from "@/config/featureFlags";
import { useDocument, useCollection } from "@/hooks/useFirestore";
import { db } from "@/lib/firebase";
import { createFirestoreServices } from "@/services/firestore";
import { useAuthorization } from "@/hooks/useAuthorization";
import { useReceptionFlow } from "@/hooks/useReceptionFlow";
import { generateEvidencePdf } from "@/services/evidencePdf";
import { downloadBlob } from "@/services/pdfGenerator";
import { buildReceptionEvidencePdfInput } from "@/services/receptionEvidenceReport";

// jsPDF se importa perezosamente en la funcion de generacion PDF

const assetPathPrefix = "/assets";
const imgWarehouse = `${assetPathPrefix}/8c4fa.svg`;
const imgIndicador = `${assetPathPrefix}/08d70.svg`;
const imgQrCode = `${assetPathPrefix}/60da5.svg`;
const imgQrCodeBtn = `${assetPathPrefix}/41680.svg`;
const imgPrinter = `${assetPathPrefix}/f1a67.svg`;
const imgEye = `${assetPathPrefix}/13d24.svg`;

const ORG_ID = "org_exepa_001";

// Stable mapFn to prevent subscription churn in useDocument
const receptionMapFn = (snap: any) => snap.data();

type QuantityVariance = {
  programmedBoxes: number;
  verifiedBoxes: number;
  hasMismatch: boolean;
  products: Array<{
    productId: string;
    productName: string;
    programmedBoxes: number;
    verifiedBoxes: number;
    difference: number;
  }>;
};

function calculateQuantityVariance(plannedPallets: any[] = []): QuantityVariance {
  const products = new Map<string, QuantityVariance["products"][number]>();
  for (const pallet of plannedPallets) {
    const productId = String(pallet.productId || "");
    if (!productId) continue;
    const product = products.get(productId) ?? {
      productId,
      productName: pallet.productName || productId,
      programmedBoxes: 0,
      verifiedBoxes: 0,
      difference: 0,
    };
    product.programmedBoxes += Number(pallet.quantity) || 0;
    product.verifiedBoxes += Number(pallet.receivedQuantity) || 0;
    products.set(productId, product);
  }
  const lines = [...products.values()].sort((left, right) =>
    left.productId.localeCompare(right.productId),
  );
  for (const product of lines) product.difference = product.verifiedBoxes - product.programmedBoxes;
  const programmedBoxes = lines.reduce((sum, product) => sum + product.programmedBoxes, 0);
  const verifiedBoxes = lines.reduce((sum, product) => sum + product.verifiedBoxes, 0);
  return {
    programmedBoxes,
    verifiedBoxes,
    products: lines,
    hasMismatch:
      programmedBoxes !== verifiedBoxes || lines.some((product) => product.difference !== 0),
  };
}

interface Props {}

export default function RecepcionCompletada() {
  const { canQuery, user, profile } = useAuthorization();
  const { currentReception, navigate } = useReceptionFlow();
  const { transition } = useReceptionFlow();
  const [tarimasCount, setTarimasCount] = useState(currentReception?.tarimas ?? 20);
  const [incidencias, setIncidencias] = useState(0);
  const [pdfGenerando, setPdfGenerando] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [fsServices, setFsServices] = useState<ReturnType<typeof createFirestoreServices> | null>(
    null,
  );
  const [firestoreReady, setFirestoreReady] = useState(false);
  const [pendingVariance, setPendingVariance] = useState<QuantityVariance | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [quantityEdits, setQuantityEdits] = useState<Record<string, number>>({});
  const [savingCorrection, setSavingCorrection] = useState(false);

  // Initialize Firestore services
  useEffect(() => {
    if (canQuery && db) {
      const services = createFirestoreServices(db, ORG_ID);
      setFsServices(services);
      setFirestoreReady(true);
    }
  }, [canQuery, db]);

  // Load reception from Firestore if enabled
  const receptionId = currentReception?.receptionId;
  const docPath = receptionId ? `organizations/${ORG_ID}/receptions/${receptionId}` : null;

  const observeReception = canQuery && !!receptionId;
  const {
    data: receptionDoc,
    loading,
    error: receptionError,
    refresh: refreshReception,
  } = useDocument(db, docPath || "", {
    enabled: observeReception,
    mapFn: receptionMapFn,
  });

  // Load pallets count.
  // Firestore only admits a pallet list when the query filters prove the
  // document fields the security rules check (organizationId and warehouseId);
  // the bare orderBy("createdAt") list this screen used to issue was denied
  // with a permission error, which left reportLoadFailed latched and blocked
  // Descargar/Imprimir behind the retry banner. The reception document is the
  // only client-visible source of the warehouse, so the pallet subscription
  // waits for it. Sorting stays on Firestore's default document-id order
  // because no composite index covers (organizationId, warehouseId,
  // createdAt) in production.
  const reportWarehouseId = receptionDoc?.warehouseId ?? null;
  const palletsConstraints = useMemo(
    () =>
      reportWarehouseId
        ? [where("organizationId", "==", ORG_ID), where("warehouseId", "==", reportWarehouseId)]
        : [],
    [reportWarehouseId],
  );
  const {
    data: pallets,
    loading: palletsLoading,
    error: palletsError,
    refresh: refreshPallets,
  } = useCollection<any>(
    db,
    receptionId ? `organizations/${ORG_ID}/receptions/${receptionId}/pallets` : "",
    {
      enabled: canQuery && !!receptionId && !!reportWarehouseId,
      limitCount: 43,
      constraints: palletsConstraints,
      orderByField: null,
    },
  );

  useEffect(() => {
    setTarimasCount(pallets.length || currentReception?.tarimas || 20);
    setIncidencias(pallets.filter((p) => p.status === "BLOCKED").length);
  }, [pallets, currentReception?.tarimas]);

  // Fallback data
  const ocFolio = currentReception?.ocFolio ?? "OC-24891";
  const tarimasTotal = currentReception?.tarimas ?? 20;
  const tarimaNoun = tarimasTotal === 1 ? "tarima" : "tarimas";
  const tarimaStatus = tarimasTotal === 1 ? "registrada" : "registradas";
  const proveedor = currentReception?.proveedor ?? "Distribuidora del Norte";
  const proveedorLogistico = currentReception?.proveedorLogistico ?? "Logística Veloz";
  const reportReady =
    observeReception &&
    !loading &&
    !palletsLoading &&
    !receptionError &&
    !palletsError &&
    !!receptionDoc;
  const reportInput = reportReady
    ? buildReceptionEvidencePdfInput(receptionDoc, {
        receptionId: receptionId!,
        actualPallets: pallets,
        responsibleDisplayName:
          user?.displayName || (profile as unknown as { displayName?: string } | null)?.displayName,
      })
    : null;
  const docLoaded = observeReception && !loading && !!receptionDoc;
  const palletsLoaded = !palletsLoading && pallets.length > 0;
  const docFailed = observeReception && !loading && !receptionDoc;
  const reportLoadFailed =
    !!receptionError ||
    !!palletsError ||
    (observeReception && !loading && !palletsLoading && !receptionDoc);
  const reportLoading = observeReception && (loading || palletsLoading);
  const fecha = reportInput?.date || (reportLoading ? "Cargando…" : "Sin fecha persistida");
  const evidence =
    reportInput?.evidenceId || `orden_${currentReception?.ocFolio ?? "recepción"}.pdf`;
  const evidencia = reportInput?.evidenceId || `orden_${ocFolio}.pdf`;

  // Log state for debugging
  console.log("[RecepcionCompletada] State:", {
    observeReception,
    loading,
    palletsLoading,
    receptionError: receptionError?.message,
    palletsError: palletsError?.message,
    hasDoc: !!receptionDoc,
    docStatus: receptionDoc?.status,
    palletsCount: pallets.length,
    reportReady,
    reportLoadFailed,
    canConfirm:
      canQuery &&
      firestoreReady &&
      fsServices &&
      receptionId &&
      receptionDoc?.status === "IN_PROGRESS",
  });

  // If reception is IN_PROGRESS but not yet CONFIRMED, allow confirming from here
  // Only allow if we successfully loaded the document, no error, and it's in the right state
  const canConfirm =
    canQuery &&
    firestoreReady &&
    fsServices &&
    receptionId &&
    receptionDoc?.status === "IN_PROGRESS" &&
    !receptionError &&
    !loading;

  async function handleConfirm() {
    if (!canConfirm || !fsServices || !receptionId || confirming) return;
    const variance = calculateQuantityVariance(receptionDoc?.plannedPallets ?? []);
    if (variance.hasMismatch && !pendingVariance) {
      setPendingVariance(variance);
      setConfirmError(null);
      return;
    }
    try {
      setConfirming(true);
      setConfirmError(null);
      await fsServices.receptions.confirmReception(
        receptionId,
        "user",
        `op-${Date.now()}-confirm`,
        pendingVariance ? variance : undefined,
      );
      setPendingVariance(null);
      navigate("recepciones");
    } catch (e) {
      console.error("Firestore confirm reception failed:", e);
      try {
        // A callable can commit remotely and still reject locally if its response
        // is lost. Trust a fresh authoritative document read over that transport error.
        const latest = await fsServices.receptions.getById(receptionId);
        if (latest?.status === "CONFIRMED") {
          setPendingVariance(null);
          setConfirmError(null);
          navigate("recepciones");
          return;
        }
      } catch (readError) {
        console.error("Could not verify reception status after confirmation failure:", readError);
      }
      const details = (e as any)?.details;
      if (details?.hasMismatch && Array.isArray(details.products)) {
        // The server recomputes inside its transaction. If pallet data changed
        // since the user reviewed it, present the new totals and require another
        // explicit confirmation rather than acknowledging stale numbers.
        setPendingVariance(details as QuantityVariance);
      } else {
        setConfirmError(
          "No se pudo confirmar la recepción. Revisá tu conexión e intentá de nuevo.",
        );
      }
    } finally {
      setConfirming(false);
    }
  }

  async function handleSaveCorrections() {
    if (!fsServices || !receptionId || !receptionDoc || savingCorrection) return;
    const changed = (receptionDoc.plannedPallets ?? []).filter((pallet: any) =>
      Object.prototype.hasOwnProperty.call(quantityEdits, pallet.qrIdentifier),
    );
    if (!changed.length) return;
    try {
      setSavingCorrection(true);
      setConfirmError(null);
      let expectedVersion = receptionDoc.version;
      for (const pallet of changed) {
        await fsServices.receptions.correctPalletQuantity(
          receptionId,
          receptionDoc.warehouseId,
          pallet.qrIdentifier,
          quantityEdits[pallet.qrIdentifier],
          `correction-${receptionId}-${crypto.randomUUID()}`,
          expectedVersion,
        );
        expectedVersion += 1;
      }
      setQuantityEdits({});
      setPendingVariance(null);
      await refreshReception();
    } catch (e) {
      console.error("Could not correct reception pallet quantity:", e);
      setConfirmError(
        "No se pudieron guardar las correcciones. Actualizá la recepción e intentá de nuevo.",
      );
    } finally {
      setSavingCorrection(false);
    }
  }

  async function createReport() {
    if (!reportReady || !reportInput) {
      throw new Error("The complete persisted reception snapshot is not ready for reporting.");
    }
    const blob = await generateEvidencePdf({
      ...reportInput,
    });
    return {
      blob,
      filename: `Reporte-${reportInput.evidenceId.replace(/[^a-zA-Z0-9-]/g, "-")}.pdf`,
    };
  }

  async function downloadReport() {
    if (pdfGenerando) return;
    setPdfGenerando(true);
    setPdfError(null);
    try {
      const report = await createReport();
      downloadBlob(report.blob, report.filename);
    } catch (error) {
      console.error("Reception report generation failed:", error);
      setPdfError("No se pudo generar el reporte. Revisá tu conexión e intentá nuevamente.");
    } finally {
      setPdfGenerando(false);
    }
  }

  async function handlePrint() {
    if (pdfGenerando) return;
    setPdfGenerando(true);
    setPdfError(null);
    try {
      const report = await createReport();
      const reportUrl = URL.createObjectURL(report.blob);
      window.open(reportUrl, "_blank", "noopener,noreferrer");
    } catch (error) {
      console.error("Reception report print failed:", error);
      setPdfError("No se pudo preparar el reporte para imprimir. Intentá descargarlo.");
    } finally {
      setPdfGenerando(false);
    }
  }

  function handleHome() {
    navigate("home");
  }

  return (
    <div className="flex flex-col gap-5 p-4 md:p-7 size-full">
      {loading && observeReception && (
        <p role="status" className="rounded-lg bg-blue-50 p-3 text-sm text-blue-900">
          La recepción quedó registrada. Cargando el resumen guardado…
        </p>
      )}
      {receptionError && (
        <p role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
          No se pudo cargar el detalle desde Firestore. Se muestra el resumen local.
        </p>
      )}
      {reportLoading && (
        <p role="status" className="rounded-lg bg-blue-50 p-3 text-sm text-blue-900">
          Cargando la información completa para preparar el reporte…
        </p>
      )}
      {reportLoadFailed && palletsLoaded && (
        <div className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
          <p role="alert">
            Se cargaron las tarimas ({pallets.length}), pero no se pudo leer el documento de la
            recepción. El reporte completo no está disponible, pero las tarimas se registraron
            correctamente.
          </p>
          <button
            type="button"
            onClick={() => void Promise.all([refreshReception(), refreshPallets()])}
            className="mt-2 rounded border border-amber-700 px-3 py-1 font-semibold"
          >
            Reintentar carga del documento
          </button>
        </div>
      )}
      {reportLoadFailed && !palletsLoaded && (
        <div className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
          <p role="alert">
            No se pudo cargar la información del reporte completo. No se generó un PDF parcial.
          </p>
          <button
            type="button"
            onClick={() => void Promise.all([refreshReception(), refreshPallets()])}
            className="mt-2 rounded border border-amber-700 px-3 py-1 font-semibold"
          >
            Reintentar carga del reporte
          </button>
        </div>
      )}
      {!observeReception && (
        <p role="status" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
          El reporte requiere que se cargue la recepción persistida con acceso autorizado.
        </p>
      )}
      <div className="bg-white shadow-[0px_8px_12px_rgba(22,52,63,0.08)] flex flex-col items-center p-4 md:p-5 rounded-[20px] w-full">
        <div className="flex flex-col gap-[14px] items-center w-full">
          <div className="bg-[#fff5dd] flex flex-col gap-2 items-center justify-center rounded-[28px] w-full max-w-[190px] py-5">
            <img alt="" style={{ width: "125.4px", height: "110.2px" }} src={imgWarehouse} />
            <p
              className="font-extrabold text-[#8e592e] text-[11px] whitespace-nowrap"
              style={{ fontFamily: "'Inter', sans-serif", fontWeight: 800 }}
            >
              {tarimasTotal} {tarimaNoun.toUpperCase()} ✓
            </p>
          </div>
          <p
            className="font-extrabold text-[#172126] text-[26px] whitespace-nowrap text-center"
            style={{ fontFamily: "'Inter', sans-serif", fontWeight: 800 }}
          >
            {tarimasTotal} {tarimaNoun} {tarimaStatus}
          </p>
          <div className="bg-[#e2f5ec] flex gap-[7px] items-center px-[11px] py-[7px] rounded-full">
            <img alt="" className="size-[7px]" src={imgIndicador} />
            <p
              className="font-bold text-[#16845b] text-[13px] whitespace-nowrap"
              style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
            >
              Recepción completada
            </p>
          </div>
          <div className="bg-white border border-[#172126] flex flex-col gap-[6px] items-center p-[10px] rounded-lg w-full max-w-[138px]">
            <img alt="" className="size-[86px]" src={imgQrCode} />
            <p
              className="font-extrabold text-[#172126] text-[9px] whitespace-nowrap"
              style={{ fontFamily: "'Inter', sans-serif", fontWeight: 800 }}
            >
              {ocFolio} · {tarimasTotal} {tarimaNoun.toUpperCase()}
            </p>
            <p
              className="text-[#607078] text-[8px] whitespace-nowrap"
              style={{ fontFamily: "'Inter', sans-serif", fontWeight: 400 }}
            >
              ETIQUETA IMPRIMIBLE
            </p>
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-4 w-full">
        <div className="bg-white shadow-[0px_8px_12px_rgba(22,52,63,0.08)] flex flex-col gap-[14px] p-4 md:p-5 rounded-[20px] w-full">
          <p
            className="font-extrabold text-[#172126] text-lg whitespace-nowrap"
            style={{ fontFamily: "'Inter', sans-serif", fontWeight: 800 }}
          >
            Resumen
          </p>
          {[
            { label: "Proveedor", value: proveedor },
            { label: "Proveedor logístico", value: proveedorLogistico },
            { label: "Recepción", value: fecha },
            { label: "Evidencia documental", value: evidencia },
          ].map(({ label, value }) => (
            <div
              key={label}
              className="flex flex-col md:flex-row items-start md:items-center justify-between gap-2 w-full"
            >
              <p
                className="text-[#607078] text-[13px] whitespace-nowrap"
                style={{ fontFamily: "'Inter', sans-serif", fontWeight: 400 }}
              >
                {label}
              </p>
              <p
                className="font-bold text-[#172126] text-[13px] whitespace-nowrap text-right md:text-left"
                style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
              >
                {value}
              </p>
            </div>
          ))}
          {incidencias > 0 && (
            <div className="bg-[#fce9e7] flex flex-col md:flex-row items-start md:items-center justify-between gap-2 p-3 rounded-[10px] w-full">
              <p
                className="font-bold text-[#c54b45] text-[13px]"
                style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
              >
                {incidencias} incidencia{incidencias !== 1 ? "s" : ""}
              </p>
              <p
                className="text-[#c54b45] text-[13px] text-right md:text-left"
                style={{ fontFamily: "'Inter', sans-serif", fontWeight: 400 }}
              >
                Ver detalle en tarimas
              </p>
            </div>
          )}
        </div>

        <div className="flex flex-col gap-3 w-full">
          {canConfirm && (
            <button
              disabled={confirming}
              onClick={() => void handleConfirm()}
              className="bg-[#f2b84b] border border-[#f2b84b] flex gap-2 h-12 md:h-[52px] items-center justify-center px-5 rounded-[14px] cursor-pointer hover:bg-[#e0a842] transition-colors w-full touch-target"
            >
              <img alt="" className="size-[18px]" src={imgQrCodeBtn} />
              <p
                className="font-bold text-[#16343f] text-[15px] whitespace-nowrap"
                style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
              >
                {confirming ? "Confirmando…" : "Confirmar recepción"}
              </p>
            </button>
          )}
          {confirmError && (
            <p role="alert" className="text-sm text-red-700">
              {confirmError}
            </p>
          )}
          {pdfError && (
            <p role="alert" className="text-sm text-red-700">
              {pdfError}
            </p>
          )}
          <button
            disabled={!reportReady || pdfGenerando}
            onClick={() => void downloadReport()}
            className="bg-[#16343f] border border-[#16343f] flex gap-2 h-12 md:h-[52px] items-center justify-center px-5 rounded-[14px] cursor-pointer hover:bg-[#1e4456] transition-colors w-full touch-target disabled:opacity-60"
          >
            <img alt="" className="size-[18px]" src={imgPrinter} />
            <p className="font-bold text-white text-[15px] whitespace-nowrap">
              {pdfGenerando ? "Generando reporte…" : "Descargar reporte"}
            </p>
          </button>
          <button
            disabled={!reportReady || pdfGenerando}
            onClick={handlePrint}
            className="bg-white border border-[#dce4e7] flex gap-2 h-12 md:h-[52px] items-center justify-center px-5 rounded-[14px] cursor-pointer hover:bg-[#f8fafb] transition-colors w-full touch-target disabled:opacity-60"
          >
            <img alt="" className="size-[18px]" src={imgPrinter} />
            <p
              className="font-bold text-[#16343f] text-[15px] whitespace-nowrap"
              style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
            >
              {pdfGenerando ? "Preparando reporte…" : "Imprimir reporte"}
            </p>
          </button>
          <button
            onClick={handleHome}
            className="bg-[#e7f0f2] border border-[#e7f0f2] flex gap-2 h-12 md:h-[52px] items-center justify-center px-5 rounded-[14px] cursor-pointer hover:bg-[#d6e5ea] transition-colors w-full touch-target"
          >
            <img alt="" className="size-[18px]" src={imgEye} />
            <p
              className="font-bold text-[#16343f] text-[15px] whitespace-nowrap"
              style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
            >
              Ver recepción
            </p>
          </button>
        </div>
      </div>
      {pendingVariance && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="presentation"
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="quantity-variance-title"
            className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-xl"
          >
            <h2 id="quantity-variance-title" className="text-lg font-bold text-[#172126]">
              El total de cajas programadas no coincide con lo verificado. ¿Desea continuar?
            </h2>
            <div className="my-4 grid grid-cols-2 gap-3 text-sm">
              <p>
                Programado: <strong>{pendingVariance.programmedBoxes} cajas</strong>
              </p>
              <p>
                Verificado: <strong>{pendingVariance.verifiedBoxes} cajas</strong>
              </p>
            </div>
            <h3 className="mb-2 text-sm font-semibold text-[#172126]">Tarimas capturadas</h3>
            <div className="mb-4 max-h-56 space-y-2 overflow-auto">
              {(receptionDoc?.plannedPallets ?? []).map((pallet: any) => {
                const captured =
                  ["ACTIVE", "RECEIVED"].includes(pallet.status) &&
                  Number.isFinite(pallet.receivedQuantity);
                const value = quantityEdits[pallet.qrIdentifier] ?? pallet.receivedQuantity ?? "";
                return (
                  <label
                    key={pallet.qrIdentifier}
                    className="flex items-center justify-between gap-3 rounded-lg border p-3 text-sm"
                  >
                    <span className="min-w-0">
                      <strong>Tarima #{pallet.palletNumber}</strong>
                      <span className="block truncate text-xs text-slate-600">
                        {pallet.productName} · {pallet.qrIdentifier}
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      <input
                        aria-label={`Cajas tarima ${pallet.palletNumber}`}
                        type="number"
                        min="1"
                        step="1"
                        disabled={!captured || savingCorrection || confirming}
                        value={value}
                        onChange={(event) =>
                          setQuantityEdits((current) => ({
                            ...current,
                            [pallet.qrIdentifier]: Number(event.target.value),
                          }))
                        }
                        className="w-20 rounded border px-2 py-1"
                      />
                      <span>cajas</span>
                    </span>
                  </label>
                );
              })}
            </div>
            {Object.keys(quantityEdits).length > 0 && (
              <button
                type="button"
                disabled={
                  savingCorrection ||
                  confirming ||
                  !Object.values(quantityEdits).every(
                    (value) => Number.isInteger(value) && value > 0,
                  )
                }
                onClick={() => void handleSaveCorrections()}
                className="mb-4 w-full rounded-lg border border-[#16343f] px-4 py-2 text-sm font-semibold text-[#16343f] disabled:opacity-60"
              >
                {savingCorrection ? "Guardando correcciones…" : "Guardar correcciones"}
              </button>
            )}
            <ul className="mb-5 max-h-48 space-y-2 overflow-auto text-sm">
              {pendingVariance.products
                .filter((product) => product.difference !== 0)
                .map((product) => (
                  <li key={product.productId}>
                    {product.productName}: programado {product.programmedBoxes} cajas, verificado{" "}
                    {product.verifiedBoxes} cajas
                  </li>
                ))}
            </ul>
            {confirmError && (
              <p role="alert" className="mb-3 rounded-lg bg-rose-50 p-3 text-sm text-rose-800">
                {confirmError}
              </p>
            )}
            <div className="flex justify-end gap-3">
              <button
                type="button"
                disabled={confirming || savingCorrection}
                onClick={() => {
                  setPendingVariance(null);
                  setQuantityEdits({});
                  setConfirmError(null);
                }}
                className="rounded-lg border px-4 py-2 text-sm"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={confirming || savingCorrection || Object.keys(quantityEdits).length > 0}
                onClick={() => void handleConfirm()}
                className="rounded-lg bg-[#16343f] px-4 py-2 text-sm font-semibold text-white disabled:opacity-60"
              >
                {confirming ? "Confirmando…" : "Continuar"}
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
