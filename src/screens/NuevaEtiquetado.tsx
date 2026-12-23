/**
 * NuevaEtiquetado — Confirmar lote a etiquetado tras captura de tarimas
 *
 * Flujo simplificado: las tarimas ya fueron capturadas via PalletCapture.
 * Aquí solo se muestran las tarimas capturadas y se confirma el lote a etiquetado.
 */

import { useCallback, useState, useEffect, useMemo } from "react";
import { useSearchParams } from "react-router-dom";
import { BatchForm } from "@/components/labeling/BatchForm";
import { PalletCapture } from "@/components/labeling/PalletCapture";
import { useLabelingBatch } from "@/hooks/useLabelingBatch";
import { useLabelingCatalog } from "@/hooks/useLabelingCatalog";
import { useWarehouseScope } from "@/hooks/useWarehouseScope";
import { resolveDraftCapturedPallet } from "@/screens/nuevaEtiquetadoCapture";
import type { CapturedPallet } from "@/types/labeling";

export function NuevaEtiquetado() {
  const [searchParams] = useSearchParams();
  const batchIdFromUrl = searchParams.get("batchId");
  const { status, isLoading, error, loadBatchDetail, planBatch, currentBatch, lines } = useLabelingBatch();
  const { availablePallets, catalogosLoading } = useLabelingCatalog();
  const { primaryWarehouseId } = useWarehouseScope();
  const [capturedPallets, setCapturedPallets] = useState<CapturedPallet[]>([]);

  // Extract batch data from query params for editing (fallback)
  const urlBatchData = {
    companyId: searchParams.get("companyId") || undefined,
    companyName: searchParams.get("companyName") || undefined,
    scheduledDate: searchParams.get("scheduledDate") || undefined,
    estimatedDeliveryTime: searchParams.get("estimatedDeliveryTime") || undefined,
    receiverName: searchParams.get("receiverName") || undefined,
    deliveredByName: searchParams.get("deliveredByName") || undefined,
  };

  // Compute batchDataFromUrl: prefer currentBatch data when editing, fallback to URL params
  const batchDataFromUrl = useMemo(() => {
    if (currentBatch && currentBatch.batchId === batchIdFromUrl) {
      return {
        companyId: currentBatch.labelingCompanyId || urlBatchData.companyId,
        companyName: currentBatch.labelingCompanyName || urlBatchData.companyName,
        scheduledDate: currentBatch.scheduledDate?.split("T")[0] || urlBatchData.scheduledDate,
        estimatedDeliveryTime: currentBatch.estimatedDeliveryTime || urlBatchData.estimatedDeliveryTime,
        receiverName: currentBatch.receiverName || urlBatchData.receiverName,
        deliveredByName: currentBatch.deliveredByName || urlBatchData.deliveredByName,
      };
    }
    return urlBatchData;
  }, [currentBatch, batchIdFromUrl, urlBatchData]);

  // Load existing batch if batchId is provided in URL
  useEffect(() => {
    if (batchIdFromUrl) {
      loadBatchDetail!(batchIdFromUrl);
    }
  }, [batchIdFromUrl, loadBatchDetail]);

  // Hydrate capturedPallets from batch lines when editing existing batch
  useEffect(() => {
    if (batchIdFromUrl && currentBatch && currentBatch.batchId === batchIdFromUrl && lines.size > 0) {
      const restoredPallets: CapturedPallet[] = [];
      for (const line of lines.values()) {
        const typedLine = line as any;
        if (typedLine.sourcePallets && Array.isArray(typedLine.sourcePallets)) {
          for (const sp of typedLine.sourcePallets) {
            restoredPallets.push({
              qr: sp.qrIdentifier,
              palletId: sp.palletId,
              productId: sp.productId,
              productName: typedLine.productSnapshot?.name || "",
              lot: sp.lot,
              expiryDate: sp.expiryDate,
              boxes: sp.boxes,
              warehouseId: primaryWarehouseId || "",
              status: "VALID",
              isDuplicate: false,
            });
          }
        }
      }
      if (restoredPallets.length > 0) {
        setCapturedPallets(restoredPallets);
      }
    }
  }, [batchIdFromUrl, currentBatch, lines, primaryWarehouseId]);

  const handleScanSuccess = useCallback(
    async (qr: string): Promise<CapturedPallet | null> => {
      if (!primaryWarehouseId) return null;
      return resolveDraftCapturedPallet(qr, availablePallets, primaryWarehouseId);
    },
    [availablePallets, primaryWarehouseId],
  );

  const handleConfirmBatch = useCallback(async () => {
    if (!batchIdFromUrl) return;
    try {
      await planBatch(batchIdFromUrl);
    } catch (err) {
      console.error("Error confirming batch:", err);
    }
  }, [batchIdFromUrl, planBatch]);

  console.log("[NuevaEtiquetado] Render", {
    status,
    isLoading,
    error,
    catalogosLoading,
    availablePalletsCount: availablePallets?.length,
    primaryWarehouseId,
    capturedPalletsCount: capturedPallets.length,
    batchIdFromUrl,
  });

  if (catalogosLoading) {
    console.log("[NuevaEtiquetado] Showing catalogosLoading spinner");
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-4 border-blue-600 border-t-transparent mx-auto" />
          <p className="mt-4 text-gray-600">Cargando catálogos...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-50">
      <header className="bg-white border-b border-gray-200 sticky top-0 z-40">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex items-center justify-between h-16">
            <div className="flex items-center gap-4">
              <button
                onClick={() => window.history.back()}
                className="p-2 text-gray-500 hover:text-gray-700 rounded-lg hover:bg-gray-100 transition-colors"
                aria-label="Volver"
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
                </svg>
              </button>
              <div>
                <h1 className="text-xl font-bold text-gray-900">Confirmar lote a etiquetado</h1>
                <p className="text-sm text-gray-500">Revisa las tarimas capturadas y confirma el envío a etiquetado</p>
              </div>
            </div>
            <span
              className={`inline-flex px-3 py-1 text-sm font-medium rounded-full ${
                status === "draft"
                  ? "bg-gray-100 text-gray-700"
                  : status === "planned"
                  ? "bg-blue-100 text-blue-700"
                  : "bg-green-100 text-green-700"
              }`}
            >
              {status === "draft"
                ? "Borrador"
                : status === "planned"
                ? "Planificado"
                : "En proceso"}
            </span>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6">
        {error && (
          <div className="mb-6 p-3 bg-red-50 border border-red-200 text-red-700 rounded-lg text-sm">
            {error}
          </div>
        )}
        {isLoading && (
          <div className="mb-6 p-3 bg-blue-50 border border-blue-200 text-blue-700 rounded-lg text-sm">
            Guardando lote...
          </div>
        )}

        <BatchForm
          onClose={() => window.history.back()}
          initialBatchId={batchIdFromUrl || undefined}
          warehouseId={primaryWarehouseId}
          capturedPallets={capturedPallets}
          onCapturedPalletsChange={setCapturedPallets}
          draftOnly={!batchIdFromUrl}
          batchDataFromUrl={batchDataFromUrl}
          captureSection={
            <PalletCapture onChange={setCapturedPallets} onScanSuccess={handleScanSuccess} />
          }
        />
      </main>
    </div>
  );
}

export default NuevaEtiquetado;