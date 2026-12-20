import { useCallback, useMemo, useRef, useState } from "react";
import { PalletCapture } from "@/components/labeling/PalletCapture";
import { createFirestoreServices } from "@/services/firestore";
import { db } from "@/lib/firebase";
import { useAuthorization } from "@/hooks/useAuthorization";
import { useReceptionFlow } from "@/hooks/useReceptionFlow";
import { useQrScanner } from "@/hooks/useQrScanner";
import { useWarehouseScope } from "@/hooks/useWarehouseScope";
import {
  useCreateBatch,
  useSubmitLabelingBatchToLabeling,
} from "@/hooks/useLabelingBatchCallables";
import type { ReceptionData } from "@/types";
import type { CapturedPallet } from "@/types/labeling";

const ORG_ID = "org_exepa_001";
type ScanMode = "history" | "batch-labelling" | "transfer";
type ScanOutcome = {
  kind: "error" | "notice" | "validated" | "success";
  message: string;
  qr: string;
  pallet?: any;
  reception?: any;
};
type PendingPalletTransition = {
  pallet: any;
  targetStatus: "LABELED" | "DAMAGED";
};
type PersistedDraft = {
  batchId: string;
  version: number;
  fingerprint: string;
  submitOperationId: string;
};

function toReceptionData(reception: any): ReceptionData {
  const plannedPallets = Array.isArray(reception.plannedPallets) ? reception.plannedPallets : [];
  const byProduct = new Map<string, any>();
  for (const pallet of plannedPallets) {
    const id = String(pallet.productId || "");
    if (!id) continue;
    const current = byProduct.get(id) ?? {
      productId: id,
      codigo: null,
      nombre: pallet.productName || id,
      unidad: pallet.unit || null,
      cantidad: 0,
      precio: 0,
      importe: 0,
      estadoMatch: "confirmado" as const,
    };
    current.cantidad += Number(pallet.quantity) || 0;
    byProduct.set(id, current);
  }
  return {
    receptionId: reception.id,
    warehouseId: reception.warehouseId,
    ocFolio:
      reception.purchaseOrderNumber || reception.purchaseOrderId || reception.folio || reception.id,
    purchaseOrderId: reception.purchaseOrderId,
    purchaseOrderNumber: reception.purchaseOrderNumber,
    tarimas: reception.palletCount || plannedPallets.length,
    proveedor: reception.supplierName || "Proveedor sin nombre",
    proveedorLogistico: reception.logisticsProvider || "Transporte sin nombre",
    supplierName: reception.supplierName,
    logisticsProvider: reception.logisticsProvider,
    scheduledDate: reception.scheduledDate,
    plannedPallets,
    productos: [...byProduct.values()],
  };
}

function validationErrorMessage(error: unknown): string {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
          .split("/")
          .pop()
      : "";
  if (code === "permission-denied") {
    return "No tenés permiso para validar esta tarima en el almacén de la recepción. Revisá tu acceso o consultá el detalle.";
  }
  if (code === "not-found") {
    return "La recepción o tarima ya no está disponible. Consultá el detalle/historial o pedí revisión manual.";
  }
  if (code === "invalid-argument" || code === "failed-precondition") {
    return "El QR ya no coincide con una tarima pendiente de esta recepción. Volvé a consultar el detalle antes de continuar.";
  }
  return "No se pudo validar el QR con la recepción. Revisá la conexión e intentá nuevamente; no se realizó ningún cambio.";
}

function toDateOnly(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === "string") return value.split("T")[0] || null;
  if (value instanceof Date) return value.toISOString().split("T")[0];
  if (typeof value === "object" && "toDate" in value) {
    return (value as { toDate: () => Date }).toDate().toISOString().split("T")[0];
  }
  return null;
}

export default function EscanearQR() {
  const { canQuery, warehouseIds } = useAuthorization();
  const services = useMemo(() => (db ? createFirestoreServices(db, ORG_ID) : null), []);
  const { navigate, setCurrentReception, setScannedQrCode } = useReceptionFlow();
  const { primaryWarehouseId } = useWarehouseScope();
  const createBatch = useCreateBatch();
  const submitLabelingBatchToLabeling = useSubmitLabelingBatchToLabeling();
  const { qrReaderRef, isScanning, scanError, startScanning, stopScanning, setScanError } =
    useQrScanner();
  const [manualId, setManualId] = useState("");
  const [scanMode, setScanMode] = useState<ScanMode>("history");
  const [capturedPallets, setCapturedPallets] = useState<CapturedPallet[]>([]);
  const [labelingCompanyName, setLabelingCompanyName] = useState("");
  const [receiverName, setReceiverName] = useState("");
  const [deliveredByName, setDeliveredByName] = useState("");
  const [persistedDraft, setPersistedDraft] = useState<PersistedDraft | null>(null);
  const [outcome, setOutcome] = useState<ScanOutcome | null>(null);
  const [pendingTransition, setPendingTransition] = useState<PendingPalletTransition | null>(null);
  const [working, setWorking] = useState(false);
  const lock = useRef(false);
  const draftOperation = useRef<{ fingerprint: string; idempotencyKey: string } | null>(null);

  const showDetail = (qr: string) => {
    setScannedQrCode(qr);
    navigate("tarima-detalle", "qr");
  };

  async function classify(qrValue: string) {
    const qr = qrValue.trim();
    if (!qr || lock.current) return;
    lock.current = true;
    setWorking(true);
    setOutcome(null);
    setPendingTransition(null);
    stopScanning();
    try {
      if (!canQuery || warehouseIds.length === 0 || !services) {
        setOutcome({
          kind: "error",
          qr,
          message:
            "No tenés un almacén autorizado disponible para verificar esta tarima. Revisá tu acceso o pedí asistencia al responsable del almacén.",
        });
        return;
      }
      const matches = await services.pallets.getByQRMatches(qr, warehouseIds);
      if (matches.length === 0) {
        setOutcome({
          kind: "error",
          qr,
          message:
            "No encontramos este QR en los almacenes autorizados. Verificá el código o consultá el detalle/historial; no se realizó ningún cambio.",
        });
        return;
      }
      if (matches.length !== 1) {
        setOutcome({
          kind: "error",
          qr,
          message:
            "El QR coincide con más de una tarima autorizada. No podemos elegir una con seguridad; consultá el detalle o pedí revisión manual. No se realizó ningún cambio.",
        });
        return;
      }
      const pallet = matches[0];
      if (!warehouseIds.includes(pallet.warehouseId)) {
        setOutcome({
          kind: "error",
          qr,
          message:
            "La tarima pertenece a un almacén no autorizado. Solicitá acceso al responsable; no se realizó ningún cambio.",
          pallet,
        });
        return;
      }
      if (pallet.shipmentId) {
        setOutcome({
          kind: "error",
          qr,
          message:
            "Esta tarima ya está asociada a un embarque. Consultá su detalle/historial; no se puede iniciar otra acción desde este lector.",
          pallet,
        });
        return;
      }
      if (pallet.status === "DAMAGED") {
        setOutcome({
          kind: "error",
          qr,
          pallet,
          message:
            "Esta tarima está marcada como dañada. No puede etiquetarse ni agregarse a un embarque; consultá su detalle/historial.",
        });
        return;
      }
      if (pallet.status === "LABELED") {
        let productName = (pallet as any).productName as string | undefined;
        if (!productName && pallet.productId && services.products?.getById) {
          try {
            productName = (await services.products.getById(pallet.productId))?.name;
          } catch {
            productName = undefined;
          }
        }
        window.sessionStorage.setItem(
          "shipmentPalletPrefill",
          JSON.stringify({
            qrIdentifier: qr,
            palletId: pallet.id,
            productId: pallet.productId,
            productName: productName || pallet.productId,
            quantity: pallet.quantity,
            unit: pallet.unit,
            warehouseId: pallet.warehouseId,
          }),
        );
        navigate("embarques");
        return;
      }
      if (pallet.status === "IN_LABELING") {
        setOutcome({
          kind: "notice",
          qr,
          pallet,
          message: "Tarima en departamento de etiquetado.",
        });
        setPendingTransition({ pallet, targetStatus: "LABELED" });
        return;
      }
      if (pallet.status === "CREATED") {
        const activeReceptions = await services.receptions.getInProgressByPlannedQr(
          qr,
          pallet.warehouseId,
        );
        if (activeReceptions.length !== 1 || activeReceptions[0].id !== pallet.receptionId) {
          setOutcome({
            kind: "error",
            qr,
            message:
              "No encontramos una recepción activa y autorizada para esta tarima. Consultá el detalle/historial o solicitá revisión manual; no se realizó ningún cambio.",
            pallet,
          });
          return;
        }
        const reception = activeReceptions[0];
        const planned = (reception.plannedPallets || []).filter(
          (entry: any) => entry.qrIdentifier === qr,
        );
        if (planned.length !== 1 || !["PLANNED", "IN_CAPTURE"].includes(planned[0].status)) {
          setOutcome({
            kind: "error",
            qr,
            message:
              "La recepción activa no tiene una única tarima pendiente que coincida exactamente con este QR. Consultá el detalle o pedí revisión manual; no se realizó ningún cambio.",
            pallet,
            reception,
          });
          return;
        }
        setOutcome({
          kind: "validated",
          qr,
          message: "Recepción y tarima exactas confirmadas. Verificando el QR con la recepción…",
          pallet,
          reception,
        });
        let validation: Awaited<ReturnType<typeof services.receptions.validatePalletScan>>;
        try {
          validation = await services.receptions.validatePalletScan(
            reception.id,
            qr,
            pallet.warehouseId,
          );
        } catch (error) {
          setOutcome({
            kind: "error",
            qr,
            pallet,
            reception,
            message: validationErrorMessage(error),
          });
          return;
        }
        if (
          validation.receptionId !== reception.id ||
          validation.qrIdentifier !== qr ||
          validation.activated !== false ||
          !["PLANNED", "IN_CAPTURE"].includes(validation.status)
        ) {
          setOutcome({
            kind: "error",
            qr,
            pallet,
            reception,
            message:
              "La respuesta de validación no coincide con la recepción y el QR escaneados. No se abrió la captura; revisá el detalle o pedí revisión manual.",
          });
          return;
        }
        setCurrentReception(toReceptionData(reception));
        setScannedQrCode(qr);
        navigate("captura-tarima");
        return;
      }
      if (pallet.status === "RECEIVED" || pallet.status === "STORED") {
        setOutcome({
          kind: "notice",
          qr,
          message:
            "Tarima recibida y autorizada. Agregala a un lote de Etiquetado para enviarla; este lector no cambia su estado.",
          pallet,
        });
        return;
      }
      setOutcome({
        kind: "error",
        qr,
        message: `La tarima está en estado ${String(pallet.status || "desconocido")}; este lector no puede continuar esa acción. Consultá el detalle/historial o pedí revisión manual.`,
        pallet,
      });
    } catch (error) {
      console.error("Pallet QR lookup failed:", error);
      setOutcome({
        kind: "error",
        qr,
        message:
          "No se pudo verificar el QR. Revisá la conexión y volvé a intentar; no se realizó ningún cambio.",
      });
    } finally {
      setWorking(false);
      lock.current = false;
    }
  }

  async function transitionPallet(
    pallet: any,
    targetStatus: "IN_LABELING" | "LABELED" | "DAMAGED",
  ) {
    if (!services) return;
    lock.current = true;
    setWorking(true);
    setOutcome(null);
    try {
      const result = await services.pallets.transitionLifecycle(
        pallet.qrIdentifier,
        pallet.warehouseId,
        pallet.status,
        targetStatus,
      );
      if (
        result.qrIdentifier !== pallet.qrIdentifier ||
        result.warehouseId !== pallet.warehouseId ||
        result.status !== targetStatus
      ) {
        throw new Error("Lifecycle response did not match the requested pallet transition");
      }
      setOutcome({
        kind: targetStatus === "DAMAGED" ? "notice" : "success",
        qr: pallet.qrIdentifier,
        pallet: { ...pallet, status: targetStatus },
        message:
          targetStatus === "DAMAGED"
            ? "Daño registrado. La tarima queda bloqueada para etiquetado y embarque; el inventario no fue modificado."
            : `Estado ${targetStatus} confirmado para la tarima. El inventario no fue modificado.`,
      });
    } catch {
      setOutcome({
        kind: "error",
        qr: pallet.qrIdentifier,
        pallet,
        message:
          "No se pudo cambiar el estado de la tarima. Revisá el estado actual y la autorización del almacén antes de reintentar.",
      });
    } finally {
      setWorking(false);
      setPendingTransition(null);
      lock.current = false;
    }
  }

  function requestTransition(pallet: any, targetStatus: PendingPalletTransition["targetStatus"]) {
    setPendingTransition({ pallet, targetStatus });
  }

  function cancelPendingTransition() {
    setPendingTransition(null);
  }

  function confirmPendingTransition() {
    if (!pendingTransition) return;
    void transitionPallet(pendingTransition.pallet, pendingTransition.targetStatus);
  }

  const pendingTransitionMessage = pendingTransition
    ? {
        LABELED: "La tarima cambiará a Etiquetada.",
        DAMAGED: "La tarima será marcada como dañada.",
      }[pendingTransition.targetStatus]
    : "";

  function handleManualSubmit(event: React.FormEvent) {
    event.preventDefault();
    void classify(manualId);
  }

  function startCamera() {
    setOutcome(null);
    void startScanning((code) => void classify(code));
  }

  const validateDraftPallet = useCallback(
    async (qrValue: string): Promise<CapturedPallet | null> => {
      const qr = qrValue.trim();
      if (!qr || !canQuery || warehouseIds.length === 0 || !services) return null;

      try {
        const matches = await services.pallets.getByQRMatches(qr, warehouseIds);
        if (matches.length !== 1) return null;

        const pallet = matches[0];
        if (!warehouseIds.includes(pallet.warehouseId)) return null;

        const product =
          pallet.productId && services.products?.getById
            ? await services.products.getById(pallet.productId).catch(() => null)
            : null;
        return {
          qr: pallet.qrIdentifier,
          palletId: pallet.id,
          productId: pallet.productId,
          productName: (pallet as any).productName || pallet.productId,
          sku: (pallet as any).sku || product?.sku,
          lot: pallet.lot || "",
          expiryDate: toDateOnly(pallet.expiryDate),
          boxes: Number(pallet.quantity) || 0,
          warehouseId: pallet.warehouseId,
          status: "VALID",
          isDuplicate: false,
        };
      } catch {
        return null;
      }
    },
    [canQuery, services, warehouseIds],
  );

  function buildDraftLines() {
    const grouped = new Map<string, CapturedPallet[]>();
    for (const pallet of capturedPallets) {
      const key = `${pallet.productId}|${pallet.lot}|${pallet.expiryDate || ""}`;
      grouped.set(key, [...(grouped.get(key) || []), pallet]);
    }
    return [...grouped.entries()].map(([trackingKey, pallets]) => {
      const first = pallets[0];
      if (!first.sku || !first.expiryDate) {
        throw new Error(`Falta SKU o caducidad para ${first.productName}`);
      }
      return {
        trackingKey,
        productId: first.productId,
        productSnapshot: { id: first.productId, sku: first.sku, name: first.productName },
        lotKey: first.lot,
        lotSnapshot: first.lot,
        expiryKey: first.expiryDate,
        expiryDate: first.expiryDate,
        estimatedBoxes: pallets.reduce((sum, pallet) => sum + pallet.boxes, 0),
        estimatedPallets: pallets.length,
        sourcePallets: pallets.map((pallet) => ({
          palletId: pallet.palletId,
          qrIdentifier: pallet.qr,
          boxes: pallet.boxes,
          productId: pallet.productId,
          lot: pallet.lot,
          expiryDate: pallet.expiryDate ?? "",
        })),
      };
    });
  }

  async function saveLabelingDraft() {
    if (!primaryWarehouseId || capturedPallets.length === 0) {
      setOutcome({
        kind: "error",
        qr: "",
        message: "Seleccioná un almacén activo y capturá al menos una tarima.",
      });
      return;
    }
    if (!labelingCompanyName.trim() || !receiverName.trim() || !deliveredByName.trim()) {
      setOutcome({
        kind: "error",
        qr: "",
        message: "Completá empresa etiquetadora, responsable que recibe y responsable que entrega.",
      });
      return;
    }
    try {
      const lines = buildDraftLines();
      const payload = {
        warehouseId: primaryWarehouseId,
        labelingCompanyId: `manual-${labelingCompanyName.trim().toLowerCase().replace(/\s+/g, "-")}`,
        labelingCompanyName: labelingCompanyName.trim(),
        receiverName: receiverName.trim(),
        deliveredByName: deliveredByName.trim(),
        lines,
      };
      const fingerprint = JSON.stringify(payload);
      if (persistedDraft?.fingerprint === fingerprint) {
        setOutcome({
          kind: "success",
          qr: "",
          message: `Borrador ${persistedDraft.batchId} ya está guardado en Firebase.`,
        });
        return;
      }
      if (draftOperation.current?.fingerprint !== fingerprint) {
        draftOperation.current = { fingerprint, idempotencyKey: globalThis.crypto.randomUUID() };
      }
      const result = await createBatch({
        ...payload,
        idempotencyKey: draftOperation.current.idempotencyKey,
      });
      setPersistedDraft({
        batchId: result.batchId,
        version: result.version,
        fingerprint,
        submitOperationId: globalThis.crypto.randomUUID(),
      });
      setOutcome({
        kind: "success",
        qr: "",
        message: `Borrador ${result.batchId} guardado en Firebase. No se modificó el inventario ni el estado de las tarimas.`,
      });
    } catch (error) {
      setOutcome({
        kind: "error",
        qr: "",
        message: error instanceof Error ? error.message : "No se pudo validar el borrador.",
      });
    }
  }

  async function submitLabelingDraft() {
    if (!primaryWarehouseId || !persistedDraft) {
      setOutcome({
        kind: "error",
        qr: "",
        message: "Guardá el borrador en Firebase antes de enviarlo.",
      });
      return;
    }
    try {
      const lines = buildDraftLines();
      const fingerprint = JSON.stringify({
        warehouseId: primaryWarehouseId,
        labelingCompanyId: `manual-${labelingCompanyName.trim().toLowerCase().replace(/\s+/g, "-")}`,
        labelingCompanyName: labelingCompanyName.trim(),
        receiverName: receiverName.trim(),
        deliveredByName: deliveredByName.trim(),
        lines,
      });
      if (fingerprint !== persistedDraft.fingerprint) {
        setOutcome({
          kind: "error",
          qr: "",
          message: "El borrador cambió. Guardalo nuevamente antes de enviarlo a Etiquetado.",
        });
        return;
      }
      setWorking(true);
      const result = await submitLabelingBatchToLabeling({
        batchId: persistedDraft.batchId,
        warehouseId: primaryWarehouseId,
        expectedVersion: persistedDraft.version,
        operationId: persistedDraft.submitOperationId,
        pallets: capturedPallets.map((pallet) => ({
          palletId: pallet.palletId,
          sourceQr: pallet.qr,
          confirmedBoxes: pallet.boxes,
        })),
      });
      setPersistedDraft((current) => (current ? { ...current, version: result.version } : current));
      setOutcome({
        kind: "success",
        qr: "",
        message: `Lote ${result.batchId} enviado a Etiquetado. ${result.assignmentIds.length} tarima(s) quedaron en IN_LABELING.`,
      });
    } catch {
      setOutcome({
        kind: "error",
        qr: "",
        message: "No se pudo enviar el lote. Ninguna tarima fue modificada.",
      });
    } finally {
      setWorking(false);
    }
  }

  return (
    <main className="mx-auto flex w-full max-w-lg flex-col gap-5 p-6" aria-busy={working}>
      <header>
        <h1 className="text-2xl font-extrabold text-[#172126]">Escanear código QR</h1>
        <p className="mt-1 text-sm text-[#607078]">
          Escaneá una tarima para consultar su estado y abrir solo acciones habilitadas.
        </p>
      </header>
      <label className="flex flex-col gap-1 rounded-lg border border-[#dce4e7] p-3 text-sm font-semibold text-[#172126]">
        Modo de escaneo
        <select
          aria-label="Modo de escaneo"
          value={scanMode}
          onChange={(event) => {
            stopScanning();
            setOutcome(null);
            setPendingTransition(null);
            setScanMode(event.target.value as ScanMode);
          }}
          className="rounded-lg border border-[#dce4e7] bg-white px-3 py-2 text-sm font-medium"
        >
          <option value="history">Consultar historial</option>
          <option value="batch-labelling">Crear lote para etiquetado</option>
          <option value="transfer">Transferir mercancía entre almacenes</option>
        </select>
      </label>
      {scanMode === "history" && (
        <>
          <div className="relative aspect-square w-full overflow-hidden rounded-2xl bg-[#172126]">
            <video
              ref={qrReaderRef}
              className="size-full object-cover"
              muted
              playsInline
              autoPlay
              onError={(e) => {
                // Handle video element "Unable to play media" error
                console.error("[QR Scanner] Video element error:", e);
                stopScanning();
                if (!scanError) {
                  setScanError(
                    "No se pudo iniciar la cámara. Verifica que el dispositivo tenga cámara disponible y no esté bloqueada por otra aplicación.",
                  );
                }
              }}
            />
            {scanError && (
              <p
                role="alert"
                className="absolute inset-0 grid place-items-center p-6 text-center text-white"
              >
                {scanError}
              </p>
            )}
          </div>
          <button
            type="button"
            disabled={isScanning || working}
            onClick={startCamera}
            className="rounded-xl bg-[#16343f] px-5 py-3 font-bold text-white disabled:opacity-60"
          >
            {isScanning ? "Cámara activa" : "Iniciar cámara"}
          </button>
          <form onSubmit={handleManualSubmit} className="flex gap-2">
            <input
              aria-label="Código QR"
              value={manualId}
              onChange={(event) => setManualId(event.target.value)}
              placeholder="TQR-24891-003"
              className="min-w-0 flex-1 rounded-lg border border-[#dce4e7] px-3"
            />
            <button
              type="submit"
              disabled={working || !manualId.trim()}
              className="rounded-lg bg-[#f2b84b] px-4 font-bold text-[#16343f] disabled:opacity-60"
            >
              Buscar
            </button>
          </form>
          {working && (
            <p role="status" className="text-sm text-[#3276a8]">
              Verificando tarima y QR con la recepción…
            </p>
          )}
          {outcome && (
            <section className="rounded-xl border border-[#dce4e7] bg-white p-4" aria-live="polite">
              <p
                role={outcome.kind === "error" ? "alert" : "status"}
                className="text-sm text-[#172126]"
              >
                {outcome.message}
              </p>
              {outcome.kind === "validated" && (
                <p className="mt-3 text-sm font-semibold text-[#3276a8]">
                  Validación de solo lectura en curso…
                </p>
              )}
              {outcome.kind === "notice" &&
                ["RECEIVED", "STORED"].includes(outcome.pallet?.status) && (
                  <div className="mt-3 flex flex-col gap-2">
                    <button
                      type="button"
                      disabled={working}
                      onClick={() => outcome.pallet && requestTransition(outcome.pallet, "DAMAGED")}
                      className="rounded-lg border border-[#dce4e7] px-4 py-2 font-bold"
                    >
                      Marcar como dañada
                    </button>
                  </div>
                )}
              <div className="mt-3 flex gap-2">
                <button
                  type="button"
                  onClick={() => showDetail(outcome.qr)}
                  className="flex-1 rounded-lg border border-[#dce4e7] px-3 py-2 text-sm font-semibold"
                >
                  Ver detalle / historial
                </button>
                {outcome.kind !== "validated" && (
                  <button
                    type="button"
                    onClick={() => setOutcome(null)}
                    className="rounded-lg border border-[#dce4e7] px-3 py-2 text-sm font-semibold"
                  >
                    Cerrar aviso
                  </button>
                )}
              </div>
            </section>
          )}
          {pendingTransition && (
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="pallet-transition-title"
              className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4"
            >
              <section className="w-full max-w-sm rounded-xl bg-white p-5 shadow-xl">
                <h2 id="pallet-transition-title" className="text-lg font-bold text-[#172126]">
                  Confirmar cambio de estado
                </h2>
                <p className="mt-2 text-sm text-[#40545c]">{pendingTransitionMessage}</p>
                <div className="mt-5 flex justify-end gap-2">
                  <button
                    type="button"
                    disabled={working}
                    onClick={cancelPendingTransition}
                    className="rounded-lg border border-[#dce4e7] px-4 py-2 font-semibold"
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    disabled={working}
                    onClick={confirmPendingTransition}
                    className="rounded-lg bg-[#16343f] px-4 py-2 font-bold text-white disabled:opacity-60"
                  >
                    {working ? "Guardando…" : "OK"}
                  </button>
                </div>
              </section>
            </div>
          )}
        </>
      )}
      {scanMode === "batch-labelling" && (
        <section className="rounded-xl border border-[#dce4e7] bg-white p-4">
          <h2 className="text-lg font-bold text-[#172126]">Crear lote para etiquetado</h2>
          <p className="mt-1 text-sm text-[#607078]">
            La captura se guarda como borrador en Firebase. No cambia inventario ni estado de las
            tarimas hasta el envío definitivo.
          </p>
          <div className="mt-4 grid gap-3">
            <input
              aria-label="Empresa etiquetadora"
              value={labelingCompanyName}
              onChange={(event) => setLabelingCompanyName(event.target.value)}
              placeholder="Empresa etiquetadora"
              className="rounded-lg border border-[#dce4e7] px-3 py-2"
            />
            <input
              aria-label="Responsable que recibe"
              value={receiverName}
              onChange={(event) => setReceiverName(event.target.value)}
              placeholder="Responsable que recibe"
              className="rounded-lg border border-[#dce4e7] px-3 py-2"
            />
            <input
              aria-label="Responsable que entrega"
              value={deliveredByName}
              onChange={(event) => setDeliveredByName(event.target.value)}
              placeholder="Responsable que entrega"
              className="rounded-lg border border-[#dce4e7] px-3 py-2"
            />
          </div>
          <div className="mt-4">
            <PalletCapture onChange={setCapturedPallets} onScanSuccess={validateDraftPallet} />
          </div>
          {capturedPallets.length > 0 && (
            <p className="mt-3 text-sm text-[#40545c]">
              {capturedPallets.length} tarima(s) capturada(s).
            </p>
          )}
          <div className="mt-4 grid gap-2">
            <button
              type="button"
              onClick={saveLabelingDraft}
              className="rounded-lg bg-[#16343f] px-4 py-3 font-bold text-white"
            >
              Guardar borrador
            </button>
            <button
              type="button"
              onClick={submitLabelingDraft}
              disabled={working || !persistedDraft}
              className="rounded-lg bg-[#3276a8] px-4 py-3 font-bold text-white disabled:cursor-not-allowed disabled:opacity-60"
            >
              Enviar lote a Etiquetado
            </button>
          </div>
          {outcome && (
            <p
              role={outcome.kind === "error" ? "alert" : "status"}
              className="mt-3 text-sm text-[#172126]"
            >
              {outcome.message}
            </p>
          )}
        </section>
      )}
      {scanMode === "transfer" && (
        <section className="rounded-xl border border-[#dce4e7] bg-white p-4" role="status">
          <h2 className="text-lg font-bold text-[#172126]">Transferir mercancía entre almacenes</h2>
          <p className="mt-1 text-sm text-[#607078]">
            Transferir mercancía entre almacenes estará disponible próximamente. Esta opción no
            realiza cambios en esta entrega.
          </p>
        </section>
      )}
      <button
        type="button"
        onClick={() => {
          stopScanning();
          navigate("home");
        }}
        className="rounded-lg border border-[#dce4e7] px-4 py-3 font-bold"
      >
        Cancelar
      </button>
    </main>
  );
}
