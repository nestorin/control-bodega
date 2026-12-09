import { useMemo, useRef, useState } from "react";
import { createFirestoreServices } from "@/services/firestore";
import { db } from "@/lib/firebase";
import { useAuthorization } from "@/hooks/useAuthorization";
import { useReceptionFlow } from "@/hooks/useReceptionFlow";
import { useQrScanner } from "@/hooks/useQrScanner";
import type { ReceptionData } from "@/types";

const ORG_ID = "org_exepa_001";
type ScanOutcome = {
  kind: "error" | "notice" | "validated";
  message: string;
  qr: string;
  pallet?: any;
  reception?: any;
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

export default function EscanearQR() {
  const { canQuery, warehouseIds } = useAuthorization();
  const services = useMemo(() => (db ? createFirestoreServices(db, ORG_ID) : null), []);
  const { navigate, setCurrentReception, setScannedQrCode } = useReceptionFlow();
  const { qrReaderRef, isScanning, scanError, startScanning, stopScanning } = useQrScanner();
  const [manualId, setManualId] = useState("");
  const [readOnly, setReadOnly] = useState(false);
  const [outcome, setOutcome] = useState<ScanOutcome | null>(null);
  const [working, setWorking] = useState(false);
  const lock = useRef(false);

  const showDetail = (qr: string) => {
    setScannedQrCode(qr);
    navigate("tarima-detalle", "qr");
  };

  async function classify(qrValue: string) {
    const qr = qrValue.trim();
    if (!qr || lock.current) return;
    if (readOnly) {
      stopScanning();
      showDetail(qr);
      return;
    }
    lock.current = true;
    setWorking(true);
    setOutcome(null);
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
            "El estado de etiquetado no está disponible para verificarse. Módulo aún no terminado; no inferimos que esté etiquetada ni iniciamos un embarque.",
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

  function unavailableAction(label: string) {
    if (!outcome) return;
    setOutcome({
      ...outcome,
      kind: "notice",
      message: `${label}: Módulo aún no terminado. No se modificó la tarima ni el inventario. Consultá el detalle/historial o continuá manualmente con el responsable.`,
    });
  }

  function handleManualSubmit(event: React.FormEvent) {
    event.preventDefault();
    void classify(manualId);
  }

  function startCamera() {
    setOutcome(null);
    void startScanning((code) => void classify(code));
  }

  return (
    <main className="mx-auto flex w-full max-w-lg flex-col gap-5 p-6" aria-busy={working}>
      <header>
        <h1 className="text-2xl font-extrabold text-[#172126]">Escanear código QR</h1>
        <p className="mt-1 text-sm text-[#607078]">
          Escaneá una tarima para consultar su estado y abrir solo acciones habilitadas.
        </p>
      </header>
      <label className="flex items-center gap-3 rounded-lg border border-[#dce4e7] p-3 text-sm font-semibold text-[#172126]">
        <input
          type="checkbox"
          checked={readOnly}
          onChange={(event) => setReadOnly(event.target.checked)}
        />
        Solo lectura: consultar detalle e historial
      </label>
      <div className="relative aspect-square w-full overflow-hidden rounded-2xl bg-[#172126]">
        <video ref={qrReaderRef} className="size-full object-cover" muted playsInline autoPlay />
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
          {outcome.kind === "notice" && (
            <div className="mt-3 flex flex-col gap-2">
              <button
                type="button"
                onClick={() => unavailableAction("Enviar a etiquetado")}
                className="rounded-lg bg-[#16343f] px-4 py-2 font-bold text-white"
              >
                Enviar a etiquetado
              </button>
              <button
                type="button"
                onClick={() => unavailableAction("Marcar como dañada")}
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
