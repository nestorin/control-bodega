/**
 * BatchForm — Formulario para crear/planificar un lote de etiquetado
 *
 * Permite:
 * - Seleccionar empresa etiquetadora + nombre receptor
 * - Agregar líneas: producto (filtrado por lotControlled/expiryControlled), lote, caducidad, cajas/pallets estimados
 * - Guardar borrador o Planificar (valida que todas las líneas tengan campos requeridos)
 */

import { useState, useCallback, useMemo, useEffect, type ReactNode } from "react";
import { useLabelingCatalog } from "@/hooks/useLabelingCatalog";
import { useLabelingBatch } from "@/hooks/useLabelingBatch";
import { useLabelingBatchCallables } from "@/hooks/useLabelingBatchCallables";
import type { CapturedPallet, DraftSourcePallet } from "@/types/labeling";
import { buildTrackingKey } from "@/services/labeling/trackingKey";

interface LineFormData {
  trackingKey: string;
  productId: string;
  lot: string;
  expiry: string; // YYYY-MM-DD
  estimatedBoxes: number;
  estimatedPallets: number;
}

export interface BatchFormProps {
  onClose?: () => void;
  initialBatchId?: string; // for editing existing batch
  /** Authorized active warehouse for this draft. */
  warehouseId?: string | null;
  /** Optional shared capture UI used by the new-labeling draft flow. */
  captureSection?: ReactNode;
  /** Draft-only captures are converted into the existing batch-line shape on save. */
  capturedPallets?: readonly CapturedPallet[];
  /** Callback to update capturedPallets in parent (used when hydrating from existing batch). */
  onCapturedPalletsChange?: (pallets: CapturedPallet[]) => void;
  /** Module C must not move a captured batch beyond draft status. */
  draftOnly?: boolean;
  /** Batch data passed via URL query params (fallback when backend doesn't return all fields). */
  batchDataFromUrl?: {
    companyId?: string;
    companyName?: string;
    scheduledDate?: string;
    estimatedDeliveryTime?: string;
    receiverName?: string;
    deliveredByName?: string;
  };
}

export function BatchForm({
  onClose,
  warehouseId,
  captureSection,
  capturedPallets: capturedPalletsProp = [],
  draftOnly = false,
  initialBatchId,
  batchDataFromUrl,
  onCapturedPalletsChange,
}: BatchFormProps) {
  // Catalog data
  const { labelingCompanies, availablePallets, catalogosLoading } = useLabelingCatalog();

  // Batch operations
  const { loadBatchDetail, setError } = useLabelingBatch();
  const { createBatch: persistBatch, planLabelingBatch: persistPlanBatch } =
    useLabelingBatchCallables();

  // Local form state
  const [companyId, setCompanyId] = useState<string>("");
  const [companyName, setCompanyName] = useState<string>("");
  const [scheduledDate, setScheduledDate] = useState<string>(() =>
    new Date().toISOString().slice(0, 10),
  );
  const [estimatedDeliveryTime, setEstimatedDeliveryTime] = useState<string>("");
  const [receiverName, setReceiverName] = useState<string>("");
  const [deliveredByName, setDeliveredByName] = useState<string>("");
  const [lineForms, setLineForms] = useState<LineFormData[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Local state for captured pallets - initialized from prop, updated via callback
  const [capturedPallets, setCapturedPallets] = useState<CapturedPallet[]>(() => [...capturedPalletsProp]);

  // Sync internal state with prop changes (e.g., when parent passes new initial value)
  useEffect(() => {
    setCapturedPallets([...capturedPalletsProp]);
  }, [capturedPalletsProp]);

  const activeWarehouseId = warehouseId?.trim() ?? "";

  // Wrapper to update both internal state and notify parent
  const handleCapturedPalletsChange = useCallback((pallets: CapturedPallet[]) => {
    setCapturedPallets(pallets);
    onCapturedPalletsChange?.(pallets);
  }, []);

  // Load existing batch for editing
  useEffect(() => {
    if (initialBatchId) {
      loadBatchDetail!(initialBatchId);
    }
  }, [initialBatchId, loadBatchDetail]);

  // Hydrate form state when editing existing batch
  const { currentBatch, lines, status } = useLabelingBatch();
  useEffect(() => {
    if (initialBatchId && currentBatch && currentBatch.batchId === initialBatchId) {
      // Hydrate company fields - prefer backend data, fallback to URL params
      if (currentBatch.labelingCompanyId) {
        setCompanyId(currentBatch.labelingCompanyId);
        setCompanyName(currentBatch.labelingCompanyName || "");
      } else if (batchDataFromUrl?.companyId) {
        setCompanyId(batchDataFromUrl.companyId);
        setCompanyName(batchDataFromUrl.companyName || "");
      }
      if (currentBatch.scheduledDate) {
        setScheduledDate(currentBatch.scheduledDate.split("T")[0]);
      } else if (batchDataFromUrl?.scheduledDate) {
        setScheduledDate(batchDataFromUrl.scheduledDate);
      }
      if (currentBatch.estimatedDeliveryTime) {
        setEstimatedDeliveryTime(currentBatch.estimatedDeliveryTime);
      } else if (batchDataFromUrl?.estimatedDeliveryTime) {
        setEstimatedDeliveryTime(batchDataFromUrl.estimatedDeliveryTime);
      }
      if (currentBatch.receiverName) {
        setReceiverName(currentBatch.receiverName);
      } else if (batchDataFromUrl?.receiverName) {
        setReceiverName(batchDataFromUrl.receiverName);
      }
      if (currentBatch.deliveredByName) {
        setDeliveredByName(currentBatch.deliveredByName);
      } else if (batchDataFromUrl?.deliveredByName) {
        setDeliveredByName(batchDataFromUrl.deliveredByName);
      }

      // Hydrate lines from the batch
      if (lines.size > 0) {
        const hydratedLines: LineFormData[] = [];
        const hydratedCapturedPallets: CapturedPallet[] = [];
        for (const line of lines.values()) {
          const typedLine = line as any;
          hydratedLines.push({
            trackingKey: typedLine.trackingKey || "",
            productId: typedLine.productId || "",
            lot: typedLine.lotSnapshot || typedLine.lotKey || "",
            expiry: typedLine.expiryKey || typedLine.expiryDate || "",
            estimatedBoxes: typedLine.estimatedBoxes || 0,
            estimatedPallets: typedLine.estimatedPallets || 0,
          });
          // Restore captured pallets from sourcePallets in the batch lines
          if (typedLine.sourcePallets && Array.isArray(typedLine.sourcePallets)) {
            for (const sp of typedLine.sourcePallets) {
              hydratedCapturedPallets.push({
                qr: sp.qrIdentifier,
                palletId: sp.palletId,
                productId: sp.productId,
                productName: typedLine.productSnapshot?.name || "",
                lot: sp.lot,
                expiryDate: sp.expiryDate,
                boxes: sp.boxes,
                warehouseId: "", // Will be set from context
                status: "VALID",
                isDuplicate: false,
              });
            }
          }
        }
        setLineForms(hydratedLines);
        // Also restore capturedPallets from the batch's sourcePallets
        if (hydratedCapturedPallets.length > 0) {
          setCapturedPallets(hydratedCapturedPallets);
        }
      }
    }
  }, [initialBatchId, currentBatch, lines, batchDataFromUrl]);

  // Computed: available pallets for selection (grouped by trackingKey)
  const availablePalletsForSelect = useMemo(() => availablePallets, [availablePallets]);

  const capturedLineForms = useMemo<LineFormData[]>(() => {
    const grouped = new Map<string, LineFormData>();

    for (const pallet of capturedPallets) {
      const expiry = pallet.expiryDate ?? "";
      const trackingKey = buildTrackingKey(pallet.productId, pallet.lot, expiry);
      const existing = grouped.get(trackingKey);
      if (existing) {
        existing.estimatedBoxes += pallet.boxes;
        existing.estimatedPallets += 1;
      } else {
        grouped.set(trackingKey, {
          trackingKey,
          productId: pallet.productId,
          lot: pallet.lot,
          expiry,
          estimatedBoxes: pallet.boxes,
          estimatedPallets: 1,
        });
      }
    }

    return [...grouped.values()];
  }, [capturedPallets]);

  // Manual lines retain their existing behavior. Captured lines are only an
  // adapter into the existing draft-line save path; they do not reserve stock.
  // Deduplicate by trackingKey: captured lines should merge with existing lines
  // instead of doubling the box counts (fixes 48->96 regression).
  const draftLineForms = useMemo(() => {
    const merged = new Map<string, LineFormData>();
    
    // First, add all manual lines (from backend hydration or user input)
    for (const line of lineForms) {
      merged.set(line.trackingKey, { ...line });
    }
    
    // Then merge captured lines, adding boxes to existing or creating new
    for (const captured of capturedLineForms) {
      const existing = merged.get(captured.trackingKey);
      if (existing) {
        existing.estimatedBoxes += captured.estimatedBoxes;
        existing.estimatedPallets += captured.estimatedPallets;
      } else {
        merged.set(captured.trackingKey, { ...captured });
      }
    }
    
    return [...merged.values()];
  }, [capturedLineForms, lineForms]);

  // Validation helpers
  const validateLine = useCallback((line: LineFormData): string[] => {
    const errors: string[] = [];
    if (!line.trackingKey) errors.push("Producto (trackingKey) es requerido");
    if (!line.lot.trim()) errors.push("Lote es requerido");
    if (!line.expiry) errors.push("Fecha de caducidad es requerida");
    if (line.estimatedBoxes <= 0) errors.push("Cajas estimadas debe ser > 0");
    if (line.estimatedPallets <= 0) errors.push("Pallets estimados debe ser > 0");
    return errors;
  }, []);

  const validateBatch = useCallback((): string[] => {
    const errors: string[] = [];
    if (!companyId && !companyName.trim()) errors.push("Empresa etiquetadora es requerida");
    if (!activeWarehouseId) errors.push("Debe seleccionar un almacén activo antes de guardar");
    if (!scheduledDate) errors.push("Fecha de entrega es requerida");
    if (!estimatedDeliveryTime) errors.push("Tiempo estimado de entrega es requerido");
    if (!receiverName.trim()) errors.push("Nombre del receptor es requerido");
    if (!deliveredByName.trim()) errors.push("Nombre de quien entrega es requerido");
    if (draftLineForms.length === 0) errors.push("Debe agregar al menos una línea");
    draftLineForms.forEach((line, i) => {
      const lineErrors = validateLine(line);
      lineErrors.forEach((e) => errors.push(`Línea ${i + 1}: ${e}`));
    });
    return errors;
  }, [
    activeWarehouseId,
    companyId,
    companyName,
    scheduledDate,
    estimatedDeliveryTime,
    receiverName,
    deliveredByName,
    draftLineForms,
    validateLine,
  ]);

  const selectedCompany = labelingCompanies.find((company) => company.id === companyId);
  const resolvedCompanyName = selectedCompany?.name || companyName.trim();
  const resolvedCompanyId =
    companyId ||
    `manual-${resolvedCompanyName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 80)}`;

  // Handlers
  const handleAddLine = useCallback(() => {
    setLineForms((prev) => [
      ...prev,
      {
        trackingKey: "",
        productId: "",
        lot: "",
        expiry: "",
        estimatedBoxes: 1,
        estimatedPallets: 1,
      },
    ]);
  }, []);

  const handleUpdateLine = useCallback((index: number, field: keyof LineFormData, value: any) => {
    setLineForms((prev) =>
      prev.map((line, i) => {
        if (i !== index) return line;
        const updated = { ...line, [field]: value };
        // Auto-fill lot and expiry from trackingKey when it changes
        if (field === "trackingKey" && value) {
          const parts = value.split("|");
          if (parts.length >= 3) {
            updated.lot = parts[1] || "";
            updated.expiry = parts[2] || "";
          }
        }
        return updated;
      }),
    );
  }, []);

  const handleRemoveLine = useCallback((index: number) => {
    setLineForms((prev) => prev.filter((_, i) => i !== index));
  }, []);

  // Build a map of trackingKey -> sourcePallets from capturedPallets for persistence
  // Use a placeholder expiry date for pallets without expiry to maintain valid trackingKey format
  const capturedPalletsByTrackingKey = useMemo(() => {
    const map = new Map<string, DraftSourcePallet[]>();
    for (const pallet of capturedPallets) {
      const expiryForKey = pallet.expiryDate || "0000-00-00"; // Placeholder for missing expiry
      const trackingKey = buildTrackingKey(pallet.productId, pallet.lot, expiryForKey);
      const existing = map.get(trackingKey) || [];
      existing.push({
        palletId: pallet.palletId,
        qrIdentifier: pallet.qr,
        boxes: pallet.boxes,
        productId: pallet.productId,
        lot: pallet.lot,
        expiryDate: pallet.expiryDate || "0000-00-00",
      });
      map.set(trackingKey, existing);
    }
    return map;
  }, [capturedPallets]);

  const buildPersistedLines = useCallback(() => {
    return draftLineForms.map((line) => {
      const trackingKey = buildTrackingKey(
        line.productId || line.trackingKey.split("|")[0],
        line.lot,
        line.expiry,
      );
      const pallet = availablePalletsForSelect.find(
        (candidate) => candidate.trackingKey === trackingKey,
      );

      if (!pallet) {
        throw new Error("La línea no coincide con una tarima disponible");
      }

      // Include sourcePallets from captured pallets for this trackingKey
      const sourcePallets = capturedPalletsByTrackingKey.get(trackingKey) || [];

      return {
        trackingKey,
        productId: line.productId || line.trackingKey.split("|")[0],
        productSnapshot: {
          id: line.productId || line.trackingKey.split("|")[0],
          sku: pallet.sku,
          name: pallet.productName,
        },
        lotKey: line.lot.trim().toUpperCase(),
        lotSnapshot: line.lot.trim(),
        expiryKey: line.expiry,
        expiryDate: line.expiry,
        estimatedBoxes: line.estimatedBoxes,
        estimatedPallets: line.estimatedPallets,
        // Include sourcePallets for draft persistence - preserves captured tarimas
        sourcePallets: sourcePallets.map((sp) => ({
          palletId: sp.palletId,
          qrIdentifier: sp.qrIdentifier,
          boxes: sp.boxes,
          productId: sp.productId,
          lot: sp.lot,
          expiryDate: sp.expiryDate,
        })),
      };
    });
  }, [availablePalletsForSelect, draftLineForms, capturedPalletsByTrackingKey]);

  const persistDraft = useCallback(async () => {
    const result = await persistBatch({
      warehouseId: activeWarehouseId,
      labelingCompanyId: resolvedCompanyId,
      labelingCompanyName: resolvedCompanyName,
      scheduledDate,
      estimatedDeliveryTime,
      receiverName,
      deliveredByName,
      lines: buildPersistedLines(),
    });

    // Hydrate from the server only after its create transaction succeeds. This
    // keeps the screen state aligned with the durable batch rather than an
    // optimistic, local-only draft.
    await loadBatchDetail(result.batchId);
    return result;
  }, [
    activeWarehouseId,
    buildPersistedLines,
    deliveredByName,
    loadBatchDetail,
    persistBatch,
    receiverName,
    resolvedCompanyId,
    resolvedCompanyName,
    scheduledDate,
    estimatedDeliveryTime,
  ]);

  const handleSaveDraft = useCallback(async () => {
    const errors = validateBatch();
    if (errors.length > 0) {
      setError(errors.join("; "));
      return;
    }

    setIsSubmitting(true);
    try {
      await persistDraft();

      if (onClose) onClose();
    } catch {
      setError("Error al guardar borrador");
    } finally {
      setIsSubmitting(false);
    }
  }, [setError, onClose, persistDraft]);

  const handlePlan = useCallback(async () => {
    const errors = validateBatch();
    if (errors.length > 0) {
      setError(errors.join("; "));
      return;
    }

    setIsSubmitting(true);
    try {
      if (initialBatchId) {
        // Editing existing batch: plan directly
        await persistPlanBatch({ batchId: initialBatchId, expectedVersion: currentBatch?.version || 1 });
        await loadBatchDetail(initialBatchId);
      } else {
        // Creating new batch: save draft then plan
        const draft = await persistDraft();
        await persistPlanBatch({ batchId: draft.batchId, expectedVersion: draft.version });
        await loadBatchDetail(draft.batchId);
      }

      if (onClose) onClose();
    } catch {
      setError("Error al planificar lote");
    } finally {
      setIsSubmitting(false);
    }
  }, [initialBatchId, currentBatch, loadBatchDetail, persistDraft, persistPlanBatch, setError, onClose]);

  // Render
  console.log("[BatchForm] Render", { catalogosLoading, isSubmitting });

  if (catalogosLoading) {
    console.log("[BatchForm] Showing catalogosLoading spinner");
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="animate-spin rounded-full h-12 w-12 border-4 border-blue-600 border-t-transparent"></div>
        <p className="mt-4 text-gray-600">Cargando catálogos...</p>
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">
            {initialBatchId ? "Editar Lote de Etiquetado" : "Nuevo Lote de Etiquetado"}
          </h1>
          <p className="text-gray-600 mt-1">
            {initialBatchId
              ? "Complete los datos del lote y planifique para enviar a etiquetado"
              : "Complete los datos del lote y agregue las líneas de producto"}
          </p>
        </div>
        <div className="flex gap-3">
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors"
            disabled={isSubmitting}
          >
            Cancelar
          </button>
        </div>
      </div>

      {/* Error display */}
      {isSubmitting && (
        <div className="mb-4 p-3 bg-blue-50 border border-blue-200 text-blue-700 rounded-lg text-sm">
          Guardando lote...
        </div>
      )}

      {/* Section 1: Datos del Lote */}
      <section className="bg-white rounded-xl border border-gray-200 p-6 space-y-4">
        <h2 className="text-lg font-semibold text-gray-900 flex items-center gap-2">
          <svg
            className="w-5 h-5 text-blue-600"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"
            />
          </svg>
          Datos del Lote
        </h2>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Empresa Etiquetadora */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Empresa Etiquetadora <span className="text-red-500">*</span>
            </label>
            {labelingCompanies.length > 0 ? (
              <select
                value={companyId}
                onChange={(e) => setCompanyId(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
                required
              >
                <option value="">Seleccionar empresa...</option>
                {labelingCompanies.map((company) => (
                  <option key={company.id} value={company.id}>
                    {company.name}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                value={companyName}
                onChange={(e) => setCompanyName(e.target.value)}
                placeholder="Nombre de la empresa etiquetadora"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
                required
              />
            )}
          </div>

          {/* Fecha programada */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Fecha de entrega <span className="text-red-500">*</span>
            </label>
            <input
              type="date"
              aria-label="Fecha de entrega"
              value={scheduledDate}
              onChange={(e) => setScheduledDate(e.target.value)}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
              required
            />
          </div>

          {/* Tiempo estimado */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Tiempo estimado de entrega <span className="text-red-500">*</span>
            </label>
            <input
              type="time"
              aria-label="Tiempo estimado de entrega"
              value={estimatedDeliveryTime}
              onChange={(e) => setEstimatedDeliveryTime(e.target.value)}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
              required
            />
          </div>

          {/* Nombre del Receptor */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Nombre de quien recibe <span className="text-red-500">*</span>
            </label>
            <input
              type="text"
              value={receiverName}
              onChange={(e) => setReceiverName(e.target.value)}
              placeholder="Nombre de la persona que recibe en etiquetado"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
              required
            />
          </div>

          {/* Nombre de quien Entrega */}
          <div className="md:col-span-2">
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Nombre de quien entrega <span className="text-red-500">*</span>
            </label>
            <input
              type="text"
              value={deliveredByName}
              onChange={(e) => setDeliveredByName(e.target.value)}
              placeholder="Nombre de la persona que entrega desde bodega"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
              required
            />
          </div>
        </div>
      </section>

      {captureSection && (
        <section className="bg-white rounded-xl border border-gray-200 p-6 space-y-4">
          <div>
            <h2 className="text-lg font-semibold text-gray-900">Captura de mercancía</h2>
            <p className="mt-1 text-sm text-gray-600">
              Las tarimas capturadas se agregan al borrador como líneas estimadas. Su asignación
              definitiva se revalidará en el envío.
            </p>
          </div>
          {captureSection}
        </section>
      )}

      {/* Section 2: Líneas de Producto */}
      <section className="bg-white rounded-xl border border-gray-200 p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold text-gray-900 flex items-center gap-2">
            <svg
              className="w-5 h-5 text-blue-600"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"
              />
            </svg>
            Líneas de Producto
          </h2>
          <button
            onClick={handleAddLine}
            className="px-3 py-1.5 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors"
          >
            <svg
              className="inline w-4 h-4 mr-1"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 4v16m8-8H4"
              />
            </svg>
            Agregar línea
          </button>
        </div>

        {lineForms.length === 0 ? (
          <div className="text-center py-12">
            <svg
              className="mx-auto h-12 w-12 text-gray-400"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"
              />
            </svg>
            <p className="mt-2 text-gray-500">
              No hay líneas agregadas. Haga clic en "Agregar línea" para comenzar.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {lineForms.map((line, index) => (
              <div
                key={index}
                className="bg-gray-50 rounded-lg p-4 space-y-4 border border-gray-100"
              >
                <div className="flex items-center justify-between">
                  <h3 className="font-medium text-gray-900">Línea {index + 1}</h3>
                  <button
                    onClick={() => handleRemoveLine(index)}
                    className="text-gray-400 hover:text-red-500 transition-colors"
                    aria-label={`Eliminar línea ${index + 1}`}
                  >
                    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M6 18L18 6M6 6l12 12"
                      />
                    </svg>
                  </button>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-4">
                  {/* Producto (trackingKey = productId|lote|expiry) */}
                  <div className="md:col-span-2">
                    <label className="block text-sm font-medium text-gray-700 mb-1">
                      Producto / Lote / Caducidad <span className="text-red-500">*</span>
                    </label>
                    <select
                      value={line.trackingKey}
                      onChange={(e) => handleUpdateLine(index, "trackingKey", e.target.value)}
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
                      required
                    >
                      <option value="">Seleccionar producto/lote/caducidad...</option>
                      {availablePalletsForSelect.map((pallet) => {
                        let expiryStr = "—";
                        if (pallet.expiryDate) {
                          if (
                            typeof pallet.expiryDate === "object" &&
                            "toDate" in pallet.expiryDate
                          ) {
                            expiryStr = pallet.expiryDate.toDate().toISOString().split("T")[0];
                          } else if (typeof pallet.expiryDate === "string") {
                            expiryStr = pallet.expiryDate.split("T")[0];
                          } else if (pallet.expiryDate instanceof Date) {
                            expiryStr = pallet.expiryDate.toISOString().split("T")[0];
                          }
                        }
                        return (
                          <option key={pallet.trackingKey} value={pallet.trackingKey}>
                            {pallet.productName} (Lote: {pallet.lot || "—"}, Cad: {expiryStr}) —{" "}
                            {pallet.availableBoxes} cajas disp.
                          </option>
                        );
                      })}
                    </select>
                  </div>

                  {/* Lote (auto-filled from trackingKey) */}
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">
                      Lote <span className="text-red-500">*</span>
                    </label>
                    <input
                      type="text"
                      value={line.lot}
                      readOnly
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg bg-gray-100 text-gray-700"
                    />
                  </div>

                  {/* Caducidad (auto-filled from trackingKey) */}
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">
                      Caducidad <span className="text-red-500">*</span>
                    </label>
                    <input
                      type="text"
                      value={line.expiry}
                      readOnly
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg bg-gray-100 text-gray-700"
                    />
                  </div>

                  {/* Cajas estimadas */}
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">
                      Cajas est. <span className="text-red-500">*</span>
                    </label>
                    <input
                      type="number"
                      min="1"
                      value={line.estimatedBoxes}
                      onChange={(e) =>
                        handleUpdateLine(index, "estimatedBoxes", parseInt(e.target.value) || 0)
                      }
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
                      required
                    />
                  </div>

                  {/* Pallets estimados */}
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">
                      Pallets est. <span className="text-red-500">*</span>
                    </label>
                    <input
                      type="number"
                      min="1"
                      value={line.estimatedPallets}
                      onChange={(e) =>
                        handleUpdateLine(index, "estimatedPallets", parseInt(e.target.value) || 0)
                      }
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
                      required
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        {draftLineForms.length > 0 && (
          <div className="pt-4 border-t border-gray-200">
            <p className="text-sm text-gray-600">
              Total: <span className="font-medium">{draftLineForms.length}</span> línea(s) •
              <span className="font-medium ml-4">
                {draftLineForms.reduce((sum, l) => sum + l.estimatedBoxes, 0)} cajas est. •
              </span>
              <span className="font-medium ml-4">
                {draftLineForms.reduce((sum, l) => sum + l.estimatedPallets, 0)} pallets est.
              </span>
            </p>
          </div>
        )}
      </section>

      {/* Actions */}
      <div className="flex justify-end gap-3 pt-4 border-t border-gray-200">
        <button
          onClick={onClose}
          className="px-6 py-2.5 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors"
          disabled={isSubmitting}
        >
          Cancelar
        </button>
        <button
          onClick={handleSaveDraft}
          className="px-6 py-2.5 text-sm font-medium text-white bg-gray-600 rounded-lg hover:bg-gray-700 transition-colors"
          disabled={isSubmitting || draftLineForms.length === 0}
        >
          <svg
            className="inline w-4 h-4 mr-1"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M8 7H5a2 2 0 00-2 2v9a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-3m-1 4l-3 3m0 0l-3-3m3 3V4"
            />
          </svg>
          Guardar borrador
        </button>
        {!draftOnly && (
          <button
            onClick={handlePlan}
            className="px-6 py-2.5 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors"
            disabled={isSubmitting || draftLineForms.length === 0}
          >
            <svg
              className="inline w-4 h-4 mr-1"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2"
              />
            </svg>
            Planificar
          </button>
        )}
      </div>
    </div>
  );
}

export default BatchForm;
