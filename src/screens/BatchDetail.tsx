/**
 * BatchDetail — Pantalla de detalle de lote de etiquetado
 *
 * Muestra información completa del batch: datos del lote, líneas, progreso,
 * estado actual y botones para continuar al flujo de etiquetado.
 *
 * Rutas: /etiquetado/[batchId]?warehouseId=X (el warehouseId viene del batch, no del URL)
 */

import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useParams, useNavigate } from "react-router-dom";
import { useLabelingBatch } from "@/hooks/useLabelingBatch";
import { useWarehouseScope } from "@/hooks/useWarehouseScope";
import { getWarehouseName } from "@/config/warehouses";
import { useAuthorization } from "@/hooks/useAuthorization";
import type { BatchStatus } from "@/types/labeling";

function formatDate(dateString: string | null | undefined | Date): string {
  if (!dateString) return "—";
  const date = dateString instanceof Date ? dateString : new Date(dateString);
  return date.toLocaleString("es-ES", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatStatus(status: string): string {
  const labels: Record<string, string> = {
    draft: "Borrador",
    planned: "Planificado",
    in_progress: "En progreso",
    reconciling: "Conciliando",
    closed_reconciled: "Cerrado reconciliado",
    closed_with_discrepancy: "Cerrado con discrep.",
    cancelled: "Cancelado",
    cancelled_with_reversal: "Cancelado c/ reversión",
  };
  return labels[status] || status;
}

function getStatusColor(status: string): string {
  const colors: Record<string, string> = {
    draft: "bg-gray-100 text-gray-700",
    planned: "bg-blue-100 text-blue-700",
    in_progress: "bg-green-100 text-green-700",
    reconciling: "bg-yellow-100 text-yellow-700",
    closed_reconciled: "bg-green-100 text-green-700",
    closed_with_discrepancy: "bg-orange-100 text-orange-700",
    cancelled: "bg-red-100 text-red-700",
    cancelled_with_reversal: "bg-red-100 text-red-700",
  };
  return colors[status] || "bg-gray-100 text-gray-700";
}

export function BatchDetail() {
  const { batchId } = useParams<{ batchId: string }>();
  const navigate = useNavigate();

  const { loadBatchDetail, currentBatch, status, lines, isLoading, error, submitToLabeling } = useLabelingBatch();

  const { primaryWarehouseId } = useWarehouseScope();
  // canQuery: membership resolution completed with an ACTIVE profile. The
  // denial screen must never render before the access scope is known.
  const { canQuery, canAccessWarehouse } = useAuthorization();

  const [localLoading, setLocalLoading] = useState(true);

  useEffect(() => {
    console.log("[BatchDetail] useEffect triggered", { batchId });
    if (!batchId) {
      console.log("[BatchDetail] No batchId, navigating to /etiquetado");
      navigate("/etiquetado", { replace: true });
      return;
    }

    const load = async () => {
      console.log("[BatchDetail] Loading batch detail", { batchId });
      setLocalLoading(true);
      try {
        await loadBatchDetail!(batchId);
        console.log("[BatchDetail] Batch detail loaded", { currentBatch: !!currentBatch });
      } catch (e) {
        console.error("[BatchDetail] Error loading batch detail:", e);
      } finally {
        setLocalLoading(false);
      }
    };

    load();
  }, [batchId, loadBatchDetail, navigate]);

  // Verify warehouse access using canonical policy (global roles + membership scope)
  // Only allow access if user has permission for the batch's warehouse
  const batchWarehouseId = currentBatch?.warehouseId;
  const hasWarehouseAccess =
    !batchWarehouseId || // Allow draft batches without warehouseId assigned yet
    canAccessWarehouse(batchWarehouseId);

  console.log("[BatchDetail] Render", { 
    batchId, 
    localLoading, 
    isLoading, 
    error, 
    hasCurrentBatch: !!currentBatch, 
    currentBatchWarehouse: currentBatch?.warehouseId,
    hasWarehouseAccess,
    status,
    linesSize: lines?.size
  });

  // Compute derived metrics
  const totalEstimated = useMemo(() => {
    let sum = 0;
    for (const line of lines.values()) {
      sum += line.estimatedBoxes;
    }
    return sum;
  }, [lines]);

  const totalAssigned = useMemo(() => {
    let sum = 0;
    for (const line of lines.values()) {
      sum += line.assignedBoxes;
    }
    return sum;
  }, [lines]);

  const totalReturned = useMemo(() => {
    let sum = 0;
    for (const line of lines.values()) {
      sum += line.returnedBoxes;
    }
    return sum;
  }, [lines]);

  const totalLoss = useMemo(() => {
    let sum = 0;
    for (const line of lines.values()) {
      sum += line.approvedLossBoxes;
    }
    return sum;
  }, [lines]);

  const totalOutput = useMemo(() => {
    let sum = 0;
    for (const line of lines.values()) {
      sum += line.outputBoxes;
    }
    return sum;
  }, [lines]);

  const totalPending = useMemo(() => {
    let sum = 0;
    for (const line of lines.values()) {
      const pending = line.assignedBoxes - line.returnedBoxes - line.approvedLossBoxes;
      sum += pending > 0 ? pending : 0;
    }
    return sum;
  }, [lines]);

  const progressPercent = totalAssigned > 0 ? (totalOutput / totalAssigned) * 100 : 0;

  const handleNavigateToConciliar = useCallback(() => {
    navigate("/etiquetado/conciliar");
  }, [navigate]);

  const handleNavigateToEntregar = useCallback(() => {
    navigate("/etiquetado/entregar");
  }, [navigate]);

  const handleNavigateToRecibir = useCallback(() => {
    navigate("/etiquetado/recibir");
  }, [navigate]);

  const handleNavigateBack = useCallback(() => {
    navigate("/etiquetado");
  }, [navigate]);

  // Loading state (batch load, in-flight operations, or membership still
  // resolving — a direct URL open must wait for the scope, never deny)
  if (localLoading || isLoading || !canQuery) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-4 border-blue-600 border-t-transparent mx-auto"></div>
          <p className="mt-4 text-gray-600">Cargando detalles del lote...</p>
        </div>
      </div>
    );
  }

  // Error state
  if (error) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50">
        <div className="text-center max-w-md">
          <h3 className="text-lg font-medium text-gray-900 mb-2">Error</h3>
          <p className="text-gray-600 mb-4">{error}</p>
          <button
            onClick={handleNavigateBack}
            className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700"
          >
            Volver al Dashboard
          </button>
        </div>
      </div>
    );
  }

  // No batch found
  if (!currentBatch) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50">
        <div className="text-center max-w-md">
          <h3 className="text-lg font-medium text-gray-900 mb-2">Lote no encontrado</h3>
          <p className="text-gray-600 mb-4">
            No se pudo cargar el lote solicitado. Puede que haya sido eliminado o que no tenga
            acceso a él.
          </p>
          <button
            onClick={handleNavigateBack}
            className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700"
          >
            Volver al Dashboard
          </button>
        </div>
      </div>
    );
  }

  // Forbidden warehouse access
  if (!hasWarehouseAccess) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50">
        <div className="text-center max-w-md">
          <h3 className="text-lg font-medium text-gray-900 mb-2">Acceso denegado</h3>
          <p className="text-gray-600 mb-4">
            No tiene permiso para ver este lote. El lote pertenece a otro almacén.
          </p>
          <button
            onClick={handleNavigateBack}
            className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700"
          >
            Volver al Dashboard
          </button>
        </div>
      </div>
    );
  }

  // Status badge logic
  const statusBadge = () => {
    let bgClass = "bg-gray-100 text-gray-700";
    let label = formatStatus(status || "draft");

    switch (status) {
      case "draft":
        bgClass = "bg-gray-100 text-gray-700";
        break;
      case "planned":
        bgClass = "bg-blue-100 text-blue-700";
        break;
      case "in_progress":
        bgClass = "bg-green-100 text-green-700";
        break;
      case "reconciling":
        bgClass = "bg-yellow-100 text-yellow-700";
        break;
      case "closed_reconciled":
        bgClass = "bg-green-100 text-green-700";
        break;
      case "closed_with_discrepancy":
        bgClass = "bg-orange-100 text-orange-700";
        break;
      case "cancelled":
      case "cancelled_with_reversal":
        bgClass = "bg-red-100 text-red-700";
        break;
    }

    return (
      <span className={`inline-flex px-3 py-1 text-sm font-medium rounded-full ${bgClass}`}>
        {label}
      </span>
    );
  };

  // Action buttons based on status
  const renderStatusActions = () => {
    if (status === "draft") {
      return (
        <button
          onClick={() => navigate(`/etiquetado/nuevo?batchId=${currentBatch?.batchId}`)}
          className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700"
        >
          Planificar lote
        </button>
      );
    }
    if (status === "planned") {
      return (
        <button
          onClick={submitToLabeling}
          disabled={isLoading}
          className="px-4 py-2 text-sm font-medium text-white bg-green-600 rounded-lg hover:bg-green-700 disabled:opacity-50"
        >
          {isLoading ? "Enviando..." : "Enviar a Etiquetado"}
        </button>
      );
    }
    if (status === "in_progress") {
      return (
        <div className="flex gap-2">
          <button
            onClick={handleNavigateToConciliar}
            className="px-4 py-2 text-sm font-medium text-white bg-yellow-600 rounded-lg hover:bg-yellow-700"
          >
            Conciliar
          </button>
          <button
            onClick={handleNavigateToRecibir}
            className="px-4 py-2 text-sm font-medium text-white bg-green-600 rounded-lg hover:bg-green-700"
          >
            Recibir devoluciones
          </button>
        </div>
      );
    }
    if (status === "reconciling") {
      return (
        <button
          onClick={handleNavigateToConciliar}
          className="px-4 py-2 text-sm font-medium text-white bg-yellow-600 rounded-lg hover:bg-yellow-700"
        >
          Continuar conciliación
        </button>
      );
    }
    return null;
  };

  return (
    <div className="min-h-screen bg-gray-50">
      {/* Header */}
      <header className="bg-white border-b border-gray-200 sticky top-0 z-40">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex items-center justify-between h-16">
            <div className="flex items-center gap-4">
              <button
                onClick={handleNavigateBack}
                className="p-2 text-gray-500 hover:text-gray-700 rounded-lg hover:bg-gray-100"
                aria-label="Volver"
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M15 19l-7-7 7-7"
                  />
                </svg>
              </button>
              <div>
                <h1 className="text-xl font-bold text-gray-900">Detalle del Lote</h1>
                <p className="text-sm text-gray-500">
                  Lote: <span className="font-mono text-gray-800">{currentBatch.batchId}</span>
                </p>
              </div>
            </div>
            <div className="flex items-center gap-3">{statusBadge()}</div>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6">
        {/* Batch Overview */}
        <section className="bg-white rounded-xl border border-gray-200 p-6 mb-6">
          <h2 className="text-lg font-semibold text-gray-900 mb-4">Resumen del lote</h2>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-6">
            <div>
              <p className="text-sm text-gray-500">Empresa Etiquetadora</p>
              <p className="font-medium text-gray-900">{currentBatch.labelingCompanyName || "—"}</p>
            </div>
            <div>
              <p className="text-sm text-gray-500">Almacén</p>
              <p className="font-medium text-gray-900">
                {currentBatch.warehouseId ? getWarehouseName(currentBatch.warehouseId) : "—"}
              </p>
            </div>
            <div>
              <p className="text-sm text-gray-500"> Responsable que recibe</p>
              <p className="font-medium text-gray-900">{currentBatch.receiverName || "—"}</p>
            </div>
            <div>
              <p className="text-sm text-gray-500">Entregado por</p>
              <p className="font-medium text-gray-900">{currentBatch.deliveredByName || "—"}</p>
            </div>
          </div>

          {/* Progreso */}
          <div className="mt-6">
            <div className="flex items-center justify-between mb-2">
              <p className="text-sm text-gray-600">Progreso de etiquetado</p>
              <p className="text-sm font-medium text-gray-700">{Math.round(progressPercent)}%</p>
            </div>
            <div className="w-full bg-gray-200 rounded-full h-2.5">
              <div
                className="h-full bg-blue-600 rounded-full transition-all"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
          </div>

          {/* Totals */}
          <div className="mt-6 grid grid-cols-2 md:grid-cols-6 gap-4 text-sm">
            <div>
              <p className="text-gray-500">Estimado</p>
              <p className="font-bold text-gray-900">{totalEstimated} cajas</p>
            </div>
            <div>
              <p className="text-gray-500">Asignado</p>
              <p className="font-bold text-blue-700">{totalAssigned} cajas</p>
            </div>
            <div>
              <p className="text-gray-500">Devuelto</p>
              <p className="font-bold text-gray-900">{totalReturned} cajas</p>
            </div>
            <div>
              <p className="text-gray-500">Pérdida aprob.</p>
              <p className="font-bold text-orange-600">{totalLoss} cajas</p>
            </div>
            <div>
              <p className="text-gray-500">Salida</p>
              <p className="font-bold text-green-600">{totalOutput} cajas</p>
            </div>
            <div>
              <p className="text-gray-500">Pendiente</p>
              <p className="font-bold text-red-600">{totalPending} cajas</p>
            </div>
          </div>

          {/* Dates */}
          <div className="mt-6 grid grid-cols-2 gap-4 text-sm">
            <div>
              <p className="text-gray-500">Creado</p>
              <p className="font-medium text-gray-900">
                {formatDate(currentBatch.createdAt || currentBatch.openedAt)}
              </p>
            </div>
            <div>
              <p className="text-gray-500">Cerrado</p>
              <p className="font-medium text-gray-900">{formatDate(currentBatch.closedAt)}</p>
            </div>
          </div>

          {/* Actions */}
          {renderStatusActions() && (
            <div className="mt-6 pt-4 border-t border-gray-200 flex justify-end gap-3">
              <button
                onClick={handleNavigateBack}
                className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50"
              >
                Volver
              </button>
              {renderStatusActions()}
            </div>
          )}
        </section>

        {/* Lines Table */}
        {lines.size > 0 && (
          <section className="bg-white rounded-xl border border-gray-200 overflow-hidden">
            <div className="p-4 border-b border-gray-200 bg-gray-50">
              <h2 className="text-lg font-semibold text-gray-900">Líneas ({lines.size})</h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-gray-100">
                  <tr>
                    <th className="text-left p-3 font-medium">Producto / Lote</th>
                    <th className="text-right p-3 font-medium">Estimado</th>
                    <th className="text-right p-3 font-medium">Asignado</th>
                    <th className="text-right p-3 font-medium">Devuelto</th>
                    <th className="text-right p-3 font-medium">Pérdida</th>
                    <th className="text-right p-3 font-medium">Salida</th>
                    <th className="text-right p-3 font-medium">Pendiente</th>
                    <th className="text-center p-3 font-medium">Diferencia</th>
                  </tr>
                </thead>
                <tbody>
                  {Array.from(lines.values()).map((line) => {
                    const typedLine = line as any;
                    const pending = Math.max(
                      0,
                      typedLine.assignedBoxes -
                        typedLine.returnedBoxes -
                        typedLine.approvedLossBoxes,
                    );
                    const diff = typedLine.assignedBoxes - typedLine.estimatedBoxes;

                    return (
                      <tr
                        key={typedLine.lineId || typedLine.trackingKey}
                        className="border-t border-gray-100 hover:bg-gray-50"
                      >
                        <td className="p-3">
                          <div className="font-medium text-gray-900">
                            {typedLine.productSnapshot?.name || typedLine.productId || "—"}
                          </div>
                          <div className="text-xs text-gray-500 font-mono">
                            Lote: {typedLine.lotSnapshot || typedLine.lotKey || "—"}
                          </div>
                          <div className="text-xs text-gray-500">
                            Cad:{" "}
                            {typedLine.expiryDate
                              ? new Date(typedLine.expiryDate).toLocaleDateString("es-ES")
                              : "—"}
                          </div>
                        </td>
                        <td className="p-3 text-right font-medium">{typedLine.estimatedBoxes}</td>
                        <td className="p-3 text-right text-blue-700">{typedLine.assignedBoxes}</td>
                        <td className="p-3 text-right">{typedLine.returnedBoxes}</td>
                        <td className="p-3 text-right text-orange-600">
                          {typedLine.approvedLossBoxes}
                        </td>
                        <td className="p-3 text-right text-green-600">{typedLine.outputBoxes}</td>
                        <td className="p-3 text-right font-bold">
                          <span
                            className={
                              pending === 0
                                ? "text-green-600"
                                : pending > 0
                                  ? "text-red-600"
                                  : "text-gray-600"
                            }
                          >
                            {pending}
                          </span>
                        </td>
                        <td className="p-3 text-center">
                          <span
                            className={`inline-flex px-2 py-0.5 text-xs font-medium rounded-full ${
                              diff === 0
                                ? "bg-green-100 text-green-700"
                                : diff > 0
                                  ? "bg-red-100 text-red-700"
                                  : "bg-blue-100 text-blue-700"
                            }`}
                          >
                            {diff !== 0 ? (diff > 0 ? `+${diff}` : `${diff}`) : "0"}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}

export default BatchDetail;
