/**
 * PalletCapture — Componente compartido para captura de tarimas en lote de etiquetado
 *
 * Reutilizable entre:
 * - EscaniarQR (modo "Crear lote para etiquetado")
 * - NuevoEtiquetado (desde formulario de creación)
 *
 * Mantiene:
 * - Cámara con QR scanner
 * - Input manual de QR
 * - Tabla acumulada tipo caja registradora
 * - Cálculo de totales
 * - Notificación FEFO no bloqueante
 *
 * NO muta inventario ni cambia estados de tarimas.
 */

import { useState, useCallback, useMemo, type ReactNode } from "react";
import { useAuthorization, isPermissionDenied } from "@/hooks/useAuthorization";
import { useWarehouseScope } from "@/hooks/useWarehouseScope";
import { db } from "@/lib/firebase";
import { isFeatureEnabled } from "@/config/featureFlags";
import type { CapturedPallet, FefoNotification } from "@/types/labeling";
import { QRScanner } from "@/components/labeling/QRScanner";
import { getWarehouseName } from "@/config/warehouses";

interface PalletCaptureProps {
  onChange: (pallets: CapturedPallet[]) => void;
  onScanSuccess: (qr: string) => Promise<CapturedPallet | null>;
  maxBoxesPerPallet?: number;
  className?: string;
  children?: React.ReactNode;
}

export function PalletCapture({
  onChange,
  onScanSuccess,
  maxBoxesPerPallet = 100,
  className = "",
  children,
}: PalletCaptureProps) {
  const { user, canQuery } = useAuthorization();
  const { accessibleWarehouseIds } = useWarehouseScope();
  const useFirestore = isFeatureEnabled("USE_FIRESTORE_LOTES") && !!db && canQuery;

  const [pallets, setPallets] = useState<CapturedPallet[]>([]);
  const [scanError, setScanError] = useState<string | null>(null);
  const [showingScanner, setShowingScanner] = useState(false);

  // Warehouse selection
  const defaultWarehouse = accessibleWarehouseIds[0] ?? "unknown";

  // Add pallet to accumulation
  const handleAddPallet = useCallback(
    (pallet: CapturedPallet) => {
      setPallets((prev) => {
        const isDuplicate = prev.some((p) => p.palletId === pallet.palletId || p.qr === pallet.qr);
        if (isDuplicate) {
          setScanError(`QR ${pallet.qr} ya está agregado al lote`);
          return prev;
        }
        const updated = [...prev, { ...pallet, isDuplicate: false }];
        onChange(updated);
        return updated;
      });
    },
    [onChange],
  );

  // Handle QR scan success from scanner
  const handleQRScan = useCallback(
    async (qr: string): Promise<void> => {
      const result = await onScanSuccess(qr);
      if (result) {
        await handleAddPallet(result);
        setScanError(null);
      } else {
        setScanError(`No se pudo validar QR ${qr}`);
      }
      setShowingScanner(false);
    },
    [onScanSuccess, handleAddPallet],
  );

  // Handle manual QR entry
  const handleManualSubmit = useCallback(
    async (qr: string): Promise<void> => {
      const trimmed = qr.trim();
      if (!trimmed.startsWith("TQR-")) {
        setScanError("El código debe empezar con TQR-");
        return;
      }
      await handleQRScan(trimmed);
    },
    [handleQRScan],
  );

  // Remove pallet from accumulation
  const handleRemovePallet = useCallback(
    (index: number) => {
      setPallets((prev) => {
        const updated = prev.filter((_, i) => i !== index);
        onChange(updated);
        return updated;
      });
    },
    [onChange],
  );

  // Calculate FEFO notification
  const fefoNotification: FefoNotification | null = useMemo(() => {
    const grouped = pallets.reduce<Record<string, CapturedPallet[]>>((acc, pallet) => {
      if (!pallet.productId) return acc;
      if (!acc[pallet.productId]) acc[pallet.productId] = [];
      acc[pallet.productId].push(pallet);
      return acc;
    }, {});

    for (const productId of Object.keys(grouped)) {
      const palletsForProduct = grouped[productId];
      if (palletsForProduct.length < 2) continue;

      const withExpiry = palletsForProduct.filter((p) => p.expiryDate);
      if (withExpiry.length < 2) continue;

      const sorted = [...withExpiry].sort((a, b) => {
        const dateA = new Date(a.expiryDate ?? "").getTime();
        const dateB = new Date(b.expiryDate ?? "").getTime();
        return dateA - dateB;
      });

      const earliest = sorted[0];
      const later = sorted.find((p) => p.expiryDate && p.expiryDate > (earliest.expiryDate ?? ""));

      if (later && earliest.expiryDate) {
        return {
          productId,
          productName: palletsForProduct[0].productName,
          comparedPallets: [
            { qr: earliest.qr, lot: earliest.lot, expiryDate: earliest.expiryDate ?? "" },
            { qr: later.qr, lot: later.lot, expiryDate: later.expiryDate ?? "" },
          ],
          earliestExpiry: earliest.expiryDate ?? "",
          latestExpiry: later.expiryDate ?? "",
        };
      }
    }

    return null;
  }, [pallets]);

  // Calculate totals
  const totals = useMemo(() => {
    return {
      totalPallets: pallets.length,
      totalBoxes: pallets.reduce((sum, p) => sum + (p.boxes || 0), 0),
    };
  }, [pallets]);

  // Products breakdown
  const productBreakdown = useMemo(() => {
    const grouped = pallets.reduce<
      Record<
        string,
        {
          productId: string;
          productName: string;
          boxes: number;
          pallets: number;
        }
      >
    >((acc, pallet) => {
      const key = `${pallet.productId}|${pallet.lot}|${pallet.expiryDate}`;
      if (!acc[key]) {
        acc[key] = {
          productId: pallet.productId,
          productName: pallet.productName,
          boxes: 0,
          pallets: 0,
        };
      }
      acc[key].boxes += pallet.boxes || 0;
      acc[key].pallets += 1;
      return acc;
    }, {});
    return Object.values(grouped);
  }, [pallets]);

  return (
    <div className={`flex flex-col gap-4 ${className}`}>
      {/* FEFO Notification */}
      {fefoNotification && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-3">
          <div className="flex items-start gap-2">
            <svg
              className="w-5 h-5 text-amber-600 mt-0.5"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.73 4c-.366-1.242-1.84-1.242-2.208 0L6.232 16c-.77.775.192 1.732 1.732 1.732z"
              />
            </svg>
            <div>
              <p className="text-sm font-medium text-amber-800">
                Producto con caducidad más próxima
              </p>
              <p className="text-xs text-amber-700">
                <span className="font-medium">{fefoNotification.productName}</span>: caducidad más
                temprana ({fefoNotification.earliestExpiry}) vs otras tarimas (
                {fefoNotification.latestExpiry})
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Scan Controls */}
      <div className="flex items-center gap-2">
        <button
          onClick={() => setShowingScanner(true)}
          className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors"
        >
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M3 9a2 2 0 012-2h1.93a2 2 0 011.664.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664-.89l.812 1.22A2 2 0 0118.07 7h1a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z"
            />
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M15 13a3 3 0 01-6 0 3 3 0 016 0z"
            />
          </svg>
          Escanear QR
        </button>

        {/* Manual QR Input */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const input = e.currentTarget.elements.namedItem("qr") as HTMLInputElement;
            handleManualSubmit(input.value);
            input.value = "";
          }}
          className="flex-1 flex gap-2"
        >
          <input
            type="text"
            name="qr"
            placeholder="Pegar código QR manualmente (TQR-...)"
            className="flex-1 px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500"
          />
          <button
            type="submit"
            className="px-4 py-2 text-sm font-medium text-white bg-gray-600 rounded-lg hover:bg-gray-700 transition-colors"
          >
            Agregar
          </button>
        </form>
      </div>

      {/* Scan Error */}
      {scanError && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-sm text-red-700">
          {scanError}
        </div>
      )}

      {/* Summary Totals */}
      <div className="bg-gray-50 rounded-lg p-3 text-sm">
        <div className="flex gap-6">
          <span>
            <span className="font-medium">{totals.totalPallets}</span> tarimas
          </span>
          <span>
            <span className="font-medium">{totals.totalBoxes}</span> cajas
          </span>
        </div>
      </div>

      {/* Product Breakdown */}
      {productBreakdown.length > 0 && (
        <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-gray-100">
                <th className="px-3 py-2 text-left">Producto</th>
                <th className="px-3 py-2 text-right">Cajas</th>
                <th className="px-3 py-2 text-right">Tarimas</th>
              </tr>
            </thead>
            <tbody>
              {productBreakdown.map((product, i) => (
                <tr key={i} className="border-t border-gray-100">
                  <td className="px-3 py-2">{product.productName || product.productId}</td>
                  <td className="px-3 py-2 text-right">{product.boxes}</td>
                  <td className="px-3 py-2 text-right">{product.pallets}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* QR Scanner Modal */}
      {showingScanner && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-50 p-4">
          <div className="bg-white rounded-xl max-w-md w-full max-h-[90vh] overflow-y-auto">
            <div className="p-4 border-b border-gray-200 flex items-center justify-between">
              <h2 className="text-lg font-semibold text-gray-900">Escanear Código QR</h2>
              <button
                onClick={() => setShowingScanner(false)}
                className="p-2 text-gray-500 hover:text-gray-700 rounded-lg hover:bg-gray-100"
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
            <div className="p-4">
              <QRScanner onScanSuccess={handleQRScan} onError={(err) => setScanError(err)} />
            </div>
          </div>
        </div>
      )}

      {/* Children (for slots/extension) */}
      {children}
    </div>
  );
}
