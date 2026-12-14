/**
 * LineForm — Formulario para editar una línea de etiquetado
 *
 * Permite editar: producto (trackingKey), lote, caducidad, cajas/pallets estimados.
 * Se usa dentro de BatchForm para agregar/editar líneas.
 */

import { useCallback, useMemo, memo } from "react";
import { useLabelingCatalog } from "@/hooks/useLabelingCatalog";
import type { LabelingAvailablePallet } from "@/types/labeling";

interface LineFormData {
  trackingKey: string;
  productId: string;
  lot: string;
  expiry: string; // YYYY-MM-DD
  estimatedBoxes: number;
  estimatedPallets: number;
}

interface LineFormProps {
  line: LineFormData;
  availablePallets: LabelingAvailablePallet[];
  onUpdate: (field: keyof LineFormData, value: any) => void;
  onRemove: () => void;
  index: number;
  isLast: boolean;
}

function LineFormInner({
  line,
  availablePallets,
  onUpdate,
  onRemove,
  index,
  isLast,
}: LineFormProps) {
  const { availablePallets: catalogPallets } = useLabelingCatalog();

  // Use passed pallets or fallback to catalog
  const pallets = useMemo(
    () => (availablePallets.length > 0 ? availablePallets : catalogPallets),
    [availablePallets, catalogPallets],
  );

  const handleTrackingKeyChange = useCallback(
    (trackingKey: string) => {
      onUpdate("trackingKey", trackingKey);
      // Clear lot/expiry when trackingKey changes (will be auto-filled)
      onUpdate("lot", "");
      onUpdate("expiry", "");
    },
    [onUpdate],
  );

  return (
    <div className="bg-gray-50 rounded-lg p-4 space-y-4 border border-gray-100">
      <div className="flex items-center justify-between">
        <h3 className="font-medium text-gray-900">Línea {index + 1}</h3>
        {isLast && (
          <button
            onClick={onRemove}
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
        )}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-4">
        {/* Producto (trackingKey = productId|lote|expiry) */}
        <div className="md:col-span-2">
          <label className="block text-sm font-medium text-gray-700 mb-1">
            Producto / Lote / Caducidad <span className="text-red-500">*</span>
          </label>
          <select
            value={line.trackingKey}
            onChange={(e) => onUpdate("trackingKey", e.target.value)}
            className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
            required
          >
            <option value="">Seleccionar producto/lote/caducidad...</option>
            {pallets.map((pallet) => {
              let expiryStr = "—";
              if (pallet.expiryDate) {
                if (typeof pallet.expiryDate === "object" && "toDate" in pallet.expiryDate) {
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
            onChange={(e) => onUpdate("estimatedBoxes", parseInt(e.target.value) || 0)}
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
            onChange={(e) => onUpdate("estimatedPallets", parseInt(e.target.value) || 0)}
            className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
            required
          />
        </div>
      </div>
    </div>
  );
}

export const LineForm = memo(function LineForm({
  line,
  availablePallets = [],
  onUpdate,
  onRemove,
  index,
  isLast,
}: LineFormProps) {
  return <LineFormInner {...arguments[0]} />;
});

export type { LineFormData, LineFormProps };
export default LineForm;
