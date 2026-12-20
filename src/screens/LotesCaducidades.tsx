/**
 * LotesCaducidades — Migrated to new architecture (God Component Refactor Phase 7)
 *
 * Uses hooks directly instead of props:
 * - useAuthorization for auth state
 * - useInventory for inventory operations
 * - useUIContext for UI state
 */

import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { useSearchParams, useNavigate } from "react-router-dom";
import { isFeatureEnabled } from "@/config/featureFlags";
import { db } from "@/lib/firebase";
import { createFirestoreServices } from "@/services/firestore";
import { useAuthorization, isPermissionDenied } from "@/hooks/useAuthorization";
import { useWarehouseScope } from "@/hooks/useWarehouseScope";
import { useUIContext } from "@/context";
import { defaultWorkingWarehouseId } from "@/context/CatalogosContext";
import { InventoryGridTab } from "@/components/inventario/InventoryGridTab";
import { WarehouseSelector } from "@/components/inventario/WarehouseSelector";
import type { LotCaducidadDoc } from "@/services/firestore/types";
import { getWarehouseName } from "@/config/warehouses";
import {
  buildInventoryImportRows,
  parseInventoryImport,
  type InventoryImportPreview,
} from "@/services/inventoryImport";
import { aggregateMonthlyExpiries, expiryYears, MONTH_LABELS_ES } from "@/services/monthlyExpiry";
import { mergeById } from "@/utils/mergeById";

const ORG_ID = "org_exepa_001";

type MesKey = string; // "Dec-26"
type SortField = "productName" | "lot" | "expiryDate" | "cajas" | "monthKey";
type SortDir = "asc" | "desc";

interface LoteRow extends LotCaducidadDoc {
  diasParaCaducar: number;
  status: "ok" | "proximo" | "vencido";
}

const MESES_LABELS: Record<number, string> = {
  0: "Ene",
  1: "Feb",
  2: "Mar",
  3: "Abr",
  4: "May",
  5: "Jun",
  6: "Jul",
  7: "Ago",
  8: "Sep",
  9: "Oct",
  10: "Nov",
  11: "Dic",
};

function formatMonthKey(ts: any): MesKey {
  if (!ts) return "";
  const d = ts.toDate ? ts.toDate() : new Date(ts);
  return `${MESES_LABELS[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
}

function parseMonthKey(key: MesKey): Date | null {
  const [mes, year] = key.split("-");
  const mesNum = Object.entries(MESES_LABELS).find(([, v]) => v === mes)?.[0];
  if (mesNum === undefined) return null;
  return new Date(2000 + parseInt(year), parseInt(mesNum), 1);
}

function getStatus(expiryDate: any): "ok" | "proximo" | "vencido" {
  if (!expiryDate) return "ok";
  const exp = expiryDate.toDate ? expiryDate.toDate() : new Date(expiryDate);
  const hoy = new Date();
  hoy.setHours(0, 0, 0, 0);
  const diff = Math.ceil((exp.getTime() - hoy.getTime()) / (1000 * 60 * 60 * 24));
  if (diff < 0) return "vencido";
  if (diff <= 30) return "proximo";
  return "ok";
}

function getDiasParaCaducar(expiryDate: any): number {
  if (!expiryDate) return 9999;
  const exp = expiryDate.toDate ? expiryDate.toDate() : new Date(expiryDate);
  const hoy = new Date();
  hoy.setHours(0, 0, 0, 0);
  return Math.ceil((exp.getTime() - hoy.getTime()) / (1000 * 60 * 60 * 24));
}

const assetPathPrefix = "/assets";
const imgWarehouse = `${assetPathPrefix}/66fcc.svg`;
const imgAlert = `${assetPathPrefix}/c542a.svg`;
const imgCalendar = `${assetPathPrefix}/ba9e1.svg`;
const imgDownload = `${assetPathPrefix}/8a4b5.svg`;
const imgFilter = `${assetPathPrefix}/7f3a2.svg`;

export default function LotesCaducidades() {
  // ============================================
  // New Architecture Hooks
  // ============================================
  const { user, canQuery } = useAuthorization();
  const { accessibleWarehouseIds, warehouseScopeKey, catalogWarehouseIds } = useWarehouseScope();
  const { closeSidebarOnMobile } = useUIContext();

  // The selector lives at screen level so it is visible on both tabs.
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();

  // Filter state persisted in URL for reload resilience
  const getUrlFilterStatus = () => {
    const status = searchParams.get("status");
    if (status === "ok" || status === "proximo" || status === "vencido") return status;
    return "all";
  };
  const getUrlFilterMonth = () => {
    const month = searchParams.get("month");
    return month || "all";
  };
  const getUrlSearch = () => {
    return searchParams.get("search") || "";
  };
  const getUrlWarehouse = () => {
    const wh = searchParams.get("warehouse");
    return wh || "all";
  };

  const [selectedWarehouse, setSelectedWarehouse] = useState<string>(getUrlWarehouse());
  const [search, setSearch] = useState<string>(getUrlSearch());
  const [filterStatus, setFilterStatus] = useState<"all" | "ok" | "proximo" | "vencido">(
    getUrlFilterStatus(),
  );
  const [filterMonth, setFilterMonth] = useState<MesKey>(getUrlFilterMonth() as MesKey);

  const scopedSelection =
    selectedWarehouse !== "all" && accessibleWarehouseIds.includes(selectedWarehouse)
      ? selectedWarehouse
      : null;

  const queryWarehouseIds = useMemo(() => {
    if (selectedWarehouse === "all") return accessibleWarehouseIds;
    return scopedSelection ? [scopedSelection] : [];
    // `warehouseScopeKey` is the content key of the scope: it keeps this memo
    // stable when the scope array is rebuilt with the same values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedWarehouse, scopedSelection, warehouseScopeKey]);

  // Default target of the inventory import: the WORKING warehouse.
  //
  // The default is only set when the working context is unambiguous - exactly
  // one active catalog warehouse the operator may access. With several active
  // warehouses there is no honest default and the operator must choose: the
  // permission record never decides where the stock lands, and neither does
  // the membership order.
  const importDefaultWarehouseId = useMemo(
    () => defaultWorkingWarehouseId(catalogWarehouseIds, accessibleWarehouseIds),
    [catalogWarehouseIds, accessibleWarehouseIds],
  );

  const scopeLabel =
    selectedWarehouse === "all"
      ? "Todos los almacenes"
      : (getWarehouseName(selectedWarehouse) ?? selectedWarehouse);

  const [lotes, setLotes] = useState<LoteRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<"lots" | "monthly">("lots");
  const [selectedYear, setSelectedYear] = useState<number | null>(null);
  const [sortField, setSortField] = useState<SortField>("expiryDate");
  const [sortDir, setSortDir] = useState<SortDir>("asc");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editCajas, setEditCajas] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [lastSync, setLastSync] = useState<Date | null>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const [importPreview, setImportPreview] = useState<InventoryImportPreview | null>(null);
  const [importFileName, setImportFileName] = useState("");
  const [importBuffer, setImportBuffer] = useState<ArrayBuffer | null>(null);
  const [importWarehouseId, setImportWarehouseId] = useState<string>(importDefaultWarehouseId);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  // Tab state
  const [activeTab, setActiveTab] = useState<"lotes" | "grid">("lotes");

  // Sync local state to URL when filters change (prevents reset on reload)
  useEffect(() => {
    const params: Record<string, string> = {};
    if (filterStatus !== "all") params.status = filterStatus;
    if (filterMonth !== "all" && filterMonth) params.month = filterMonth;
    if (search.trim()) params.search = search.trim();
    if (selectedWarehouse !== "all") params.warehouse = selectedWarehouse;
    setSearchParams(params, { replace: true });
  }, [filterStatus, filterMonth, search, selectedWarehouse, setSearchParams]);

  // Restore from URL on initial load (handles reload case)
  useEffect(() => {
    const urlStatus = getUrlFilterStatus();
    const urlMonth = getUrlFilterMonth();
    const urlSearch = getUrlSearch();
    const urlWarehouse = getUrlWarehouse();

    setFilterStatus(urlStatus);
    setFilterMonth(urlMonth as MesKey);
    setSearch(urlSearch);
    setSelectedWarehouse(urlWarehouse);
    // Only set if not already initialized from URL params
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const useFirestore = isFeatureEnabled("USE_FIRESTORE_LOTES") && !!db && canQuery;
  const [fsServices, setFsServices] = useState<ReturnType<typeof createFirestoreServices> | null>(
    null,
  );

  useEffect(() => {
    if (useFirestore && db) {
      const services = createFirestoreServices(db, ORG_ID);
      setFsServices(services);
    }
  }, [useFirestore, db]);

  const loadLotes = useCallback(async () => {
    if (!fsServices) {
      setLotes([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      if (queryWarehouseIds.length === 0) {
        // No accessible warehouse: there is nothing to query.
        setLotes([]);
        setLoading(false);
        return;
      }

      const results = await Promise.allSettled(
        queryWarehouseIds.map((warehouseId) =>
          fsServices.lotesCaducidades.getByWarehouse(warehouseId),
        ),
      );

      const fulfilled = results.filter(
        (result): result is PromiseFulfilledResult<LotCaducidadDoc[]> =>
          result.status === "fulfilled",
      );

      if (fulfilled.length === 0) {
        const rejection = results.find((result) => result.status === "rejected");
        const reason = rejection && rejection.status === "rejected" ? rejection.reason : null;
        throw reason instanceof Error ? reason : new Error("Error al cargar lotes");
      }

      // Partial failures keep the successful warehouses visible.
      const mapped: LoteRow[] = mergeById(fulfilled.flatMap((result) => result.value)).map((l) => ({
        ...l,
        diasParaCaducar: getDiasParaCaducar(l.expiryDate),
        status: getStatus(l.expiryDate),
      }));
      setLotes(mapped);
      setLastSync(new Date());
    } catch (err) {
      setError(
        isPermissionDenied(err)
          ? "No tenés permisos para consultar lotes de este almacén."
          : err instanceof Error
            ? err.message
            : "Error al cargar lotes",
      );
      console.error(err);
    } finally {
      setLoading(false);
    }
    // `queryWarehouseIds` is content-keyed through the scope key, so a fresh
    // array identity with the same content does not retrigger the read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fsServices, warehouseScopeKey, selectedWarehouse]);

  useEffect(() => {
    setImportWarehouseId(importDefaultWarehouseId);
  }, [importDefaultWarehouseId]);

  useEffect(() => {
    loadLotes();
  }, [loadLotes]);

  const filteredLotes = lotes
    .filter((l) => {
      if (filterStatus !== "all" && l.status !== filterStatus) return false;
      if (filterMonth !== "all" && l.monthKey !== filterMonth) return false;
      if (search) {
        const s = search.toLowerCase();
        if (
          !l.productName.toLowerCase().includes(s) &&
          !l.lot.toLowerCase().includes(s) &&
          !l.monthKey.toLowerCase().includes(s)
        )
          return false;
      }
      return true;
    })
    .sort((a, b) => {
      let av: any = a[sortField];
      let bv: any = b[sortField];
      if (sortField === "expiryDate") {
        av = av?.toDate?.()?.getTime?.() ?? 0;
        bv = bv?.toDate?.()?.getTime?.() ?? 0;
      }
      if (typeof av === "string") av = av.toLowerCase();
      if (typeof bv === "string") bv = bv.toLowerCase();
      if (av < bv) return sortDir === "asc" ? -1 : 1;
      if (av > bv) return sortDir === "asc" ? 1 : -1;
      return 0;
    });

  const monthsAvailable = Array.from(new Set(lotes.map((l) => l.monthKey))).sort((a, b) => {
    const da = parseMonthKey(a)?.getTime() ?? 0;
    const db = parseMonthKey(b)?.getTime() ?? 0;
    return da - db;
  });
  const availableYears = expiryYears(lotes);
  const currentYear = new Date().getFullYear();
  const activeYear =
    selectedYear !== null && availableYears.includes(selectedYear)
      ? selectedYear
      : availableYears.includes(currentYear)
        ? currentYear
        : (availableYears[0] ?? currentYear);
  const monthlyRows = aggregateMonthlyExpiries(filteredLotes, activeYear);
  const monthlyTotals = MONTH_LABELS_ES.map((_, month) =>
    monthlyRows.reduce((sum, row) => sum + row.months[month], 0),
  );
  const annualTotal = monthlyRows.reduce((sum, row) => sum + row.total, 0);

  const handleEdit = (lote: LoteRow) => {
    setEditingId(lote.id);
    setEditCajas(String(lote.cajas));
  };

  const handleSave = async (lote: LoteRow) => {
    if (!fsServices || !user) return;
    const nuevasCajas = parseInt(editCajas, 10);
    if (isNaN(nuevasCajas) || nuevasCajas < 0) return;
    setSyncing(true);
    try {
      await fsServices.lotesCaducidades.update(
        lote.id,
        { cajas: nuevasCajas },
        user.uid,
        `edit-${Date.now()}`,
      );
      setLotes((prev) => prev.map((l) => (l.id === lote.id ? { ...l, cajas: nuevasCajas } : l)));
      setEditingId(null);
      setEditCajas("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Error al guardar");
    } finally {
      setSyncing(false);
    }
  };

  const handleCancel = () => {
    setEditingId(null);
    setEditCajas("");
  };

  const handleSync = async () => {
    await loadLotes();
  };

  const handleImportFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setImportError(null);
    setImportFileName(file.name);
    try {
      const buffer = await file.arrayBuffer();
      setImportBuffer(buffer);
      setImportPreview(parseInventoryImport(buffer, file.name, importWarehouseId));
    } catch {
      setImportPreview(null);
      setImportBuffer(null);
      setImportError("No se pudo leer el archivo. Usa XLS, XLSX o CSV.");
    }
  };

  const handleImportWarehouseChange = (newWarehouseId: string) => {
    if (!newWarehouseId) return;
    setImportWarehouseId(newWarehouseId);
    if (importBuffer && importFileName) {
      setImportPreview(parseInventoryImport(importBuffer, importFileName, newWarehouseId));
    }
  };

  const handleImportAction = async (mode: "REPLACE" | "ADD" | "DISCARD") => {
    if (mode === "DISCARD") {
      setImportPreview(null);
      setImportFileName("");
      setImportBuffer(null);
      return;
    }
    if (!importPreview || !fsServices || !user) return;
    // No target to write into: either the operator has no accessible
    // warehouse, or the working context is ambiguous and nobody chose.
    if (!importWarehouseId) {
      setImportError(
        accessibleWarehouseIds.length === 0
          ? "No tenés almacenes disponibles para importar el inventario. Asigná un almacén o activá uno en Configuración."
          : "Elegí el almacén de destino antes de importar el inventario.",
      );
      return;
    }
    const rows = buildInventoryImportRows(importPreview);
    if (!rows.length) return;
    setImporting(true);
    setImportError(null);
    try {
      await fsServices.inventory.importInventory(
        rows,
        mode,
        `inventory-import-${crypto.randomUUID()}`,
      );
      setImportPreview(null);
      setImportFileName("");
      setImportBuffer(null);
      await loadLotes();
    } catch (err) {
      setImportError(err instanceof Error ? err.message : "No se pudo importar el inventario.");
    } finally {
      setImporting(false);
    }
  };

  const exportCSV = () => {
    const headers = ["Producto", "Lote", "Caducidad", "Mes", "Cajas", "Estado", "Días"];
    const rows = filteredLotes.map((l) => [
      l.productName,
      l.lot,
      l.expiryDate?.toDate?.().toLocaleDateString("es-MX") ?? "",
      l.monthKey,
      String(l.cajas),
      l.status === "vencido" ? "VENCIDO" : l.status === "proximo" ? "PRÓXIMO" : "OK",
      String(l.diasParaCaducar),
    ]);
    const csv = [headers.join(","), ...rows.map((r) => r.join(","))].join("\n");
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `lotes-caducidades-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const getStatusBadge = (status: LoteRow["status"]) => {
    switch (status) {
      case "vencido":
        return (
          <span
            className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-[#fee2e2] text-[#b91c1c] text-[11px] font-bold"
            style={{ fontFamily: "'Inter',sans-serif" }}
          >
            <svg
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
            VENCIDO
          </span>
        );
      case "proximo":
        return (
          <span
            className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-[#fef3c7] text-[#92400e] text-[11px] font-bold"
            style={{ fontFamily: "'Inter',sans-serif" }}
          >
            <svg
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
              <line x1="12" y1="9" x2="12" y2="13" />
              <line x1="12" y1="17" x2="12.01" y2="17" />
            </svg>
            PRÓXIMO
          </span>
        );
      default:
        return (
          <span
            className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-[#dcfce7] text-[#166534] text-[11px] font-bold"
            style={{ fontFamily: "'Inter',sans-serif" }}
          >
            <svg
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
              <polyline points="22 4 12 14.01 9 11.01" />
            </svg>
            OK
          </span>
        );
    }
  };

  const getStatusColor = (status: LoteRow["status"]) => {
    switch (status) {
      case "vencido":
        return "bg-[#fee2e2] text-[#b91c1c]";
      case "proximo":
        return "bg-[#fef3c7] text-[#92400e]";
      default:
        return "bg-[#dcfce7] text-[#166534]";
    }
  };

  return (
    <div className="flex flex-col size-full overflow-hidden bg-[#edf1f3]">
      {/* Header */}
      <header className="bg-white border-b border-[#dce4e7] px-4 md:px-6 py-3 flex items-center justify-between gap-4 flex-wrap">
        <div className="flex items-center gap-3">
          <img src={imgWarehouse} alt="" className="size-8" />
          <div>
            <h1
              className="font-extrabold text-[#16343f] text-xl md:text-2xl"
              style={{ fontFamily: "'Inter',sans-serif", fontWeight: 800 }}
            >
              Inventario
            </h1>
            <p className="text-[12px] text-[#607078]" style={{ fontFamily: "'Inter',sans-serif" }}>
              Control de inventario por lote · {scopeLabel}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <WarehouseSelector
            value={selectedWarehouse}
            onChange={setSelectedWarehouse}
            disabled={!useFirestore || !canQuery}
          />
          <input
            ref={importInputRef}
            type="file"
            accept=".xls,.xlsx,.csv"
            onChange={handleImportFile}
            className="hidden"
            aria-label="Archivo de inventario"
          />
          <button
            onClick={() => importInputRef.current?.click()}
            disabled={!fsServices || importing}
            className="bg-[#f2b84b] hover:bg-[#e0a83f] disabled:opacity-50 text-[#16343f] font-bold h-10 px-4 rounded-[10px] transition-colors"
          >
            Importar inventario
          </button>
          <button
            onClick={handleSync}
            disabled={syncing || loading}
            className="bg-[#16343f] hover:bg-[#1e4456] disabled:opacity-50 text-white font-bold h-10 px-4 rounded-[10px] transition-colors flex items-center gap-2"
            style={{ fontFamily: "'Inter',sans-serif", fontWeight: 700 }}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              className={syncing ? "animate-spin" : ""}
            >
              <path d="M23 4v6h-6" />
              <path d="M1 20v-6h6" />
              <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
            </svg>
            {syncing ? "Sincronizando..." : "Sincronizar"}
          </button>
          <button
            onClick={exportCSV}
            className="bg-white border border-[#dce4e7] hover:bg-[#f4f7f8] text-[#16343f] font-bold h-10 px-4 rounded-[10px] transition-colors flex items-center gap-2"
            style={{ fontFamily: "'Inter',sans-serif", fontWeight: 700 }}
          >
            <img src={imgDownload} alt="" className="size-4" />
            Exportar CSV
          </button>
        </div>
      </header>

      {/* Tabs */}
      <div className="bg-white border-b border-[#dce4e7] px-4 md:px-6">
        <nav
          className="flex gap-1 md:gap-2 pb-3"
          role="tablist"
          aria-label="Secciones de inventario"
        >
          <button
            role="tab"
            aria-selected={activeTab === "lotes"}
            onClick={() => setActiveTab("lotes")}
            className={`px-4 py-2 rounded-[10px] text-[12px] font-bold transition-colors whitespace-nowrap ${
              activeTab === "lotes"
                ? "bg-[#16343f] text-white"
                : "text-[#607078] hover:bg-[#f4f7f8]"
            }`}
            style={{ fontFamily: "'Inter',sans-serif", fontWeight: 700 }}
          >
            Lotes y Caducidades
          </button>
          <button
            role="tab"
            aria-selected={activeTab === "grid"}
            onClick={() => setActiveTab("grid")}
            className={`px-4 py-2 rounded-[10px] text-[12px] font-bold transition-colors whitespace-nowrap ${
              activeTab === "grid" ? "bg-[#16343f] text-white" : "text-[#607078] hover:bg-[#f4f7f8]"
            }`}
            style={{ fontFamily: "'Inter',sans-serif", fontWeight: 700 }}
          >
            Vista Grid
          </button>
        </nav>
      </div>

      {importPreview && (
        <section
          className="bg-white border-b border-[#dce4e7] px-4 md:px-6 py-4 space-y-3"
          aria-label="Vista previa de importación"
        >
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div>
              <h2 className="font-bold text-[#16343f]">Vista previa: {importFileName}</h2>
              <p className="text-sm text-[#607078]">
                {importWarehouseId
                  ? `${importPreview.validRows.length} filas válidas · ${importPreview.errors.length} con error`
                  : "Elegí el almacén de destino para validar las filas del archivo."}
              </p>
            </div>
            <div className="flex gap-2">
              <button
                disabled={importing}
                onClick={() => handleImportAction("REPLACE")}
                className="px-3 py-2 rounded bg-[#16343f] text-white font-bold"
              >
                Sustituir
              </button>
              <button
                disabled={importing}
                onClick={() => handleImportAction("ADD")}
                className="px-3 py-2 rounded bg-[#16845b] text-white font-bold"
              >
                Sumar
              </button>
              <button
                disabled={importing}
                onClick={() => handleImportAction("DISCARD")}
                className="px-3 py-2 rounded border border-[#dce4e7] font-bold"
              >
                Descartar
              </button>
            </div>
          </div>
          {importError && (
            <p role="alert" className="text-sm text-[#b91c1c]">
              {importError}
            </p>
          )}
          {importWarehouseId && importPreview.errors.length > 0 && (
            <ul className="text-sm text-[#b91c1c] max-h-24 overflow-auto">
              {importPreview.errors.slice(0, 20).map((error) => (
                <li key={error.rowNumber}>
                  Fila {error.rowNumber}: {error.message}
                </li>
              ))}
            </ul>
          )}
          <div className="overflow-auto max-h-48">
            <table className="w-full text-sm">
              <thead>
                <tr>
                  <th className="text-left">Fila</th>
                  <th className="text-left">Almacén</th>
                  <th className="text-left">Producto</th>
                  <th className="text-right">Cantidad</th>
                </tr>
              </thead>
              <tbody>
                {importPreview.validRows.slice(0, 100).map((row) => (
                  <tr key={row.rowNumber}>
                    <td>{row.rowNumber}</td>
                    <td>{row.warehouseId}</td>
                    <td>{row.productName || row.productId}</td>
                    <td className="text-right">{row.quantity}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Toolbar */}
      <div className="bg-white border-b border-[#dce4e7] px-4 md:px-6 py-3 flex flex-col md:flex-row md:items-center gap-3">
        <div
          className="flex rounded-lg border border-[#dce4e7] bg-[#f4f7f8] p-1"
          role="group"
          aria-label="Vista de inventario"
        >
          <button
            type="button"
            onClick={() => setView("lots")}
            aria-pressed={view === "lots"}
            className={`rounded-md px-3 py-2 text-xs font-bold ${view === "lots" ? "bg-[#16343f] text-white" : "text-[#607078]"}`}
          >
            Por lote
          </button>
          <button
            type="button"
            onClick={() => {
              setFilterMonth("all");
              setView("monthly");
            }}
            aria-pressed={view === "monthly"}
            className={`rounded-md px-3 py-2 text-xs font-bold ${view === "monthly" ? "bg-[#16343f] text-white" : "text-[#607078]"}`}
          >
            Por mes
          </button>
        </div>
        <div className="relative flex-1 max-w-xs">
          <svg
            className="absolute left-3 top-1/2 -translate-y-1/2 text-[#607078]"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
          <input
            type="text"
            placeholder="Buscar producto, lote, mes..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full pl-10 pr-4 py-2 bg-[#f4f7f8] border border-[#dce4e7] rounded-[10px] text-[13px] placeholder:text-[#99aab5] focus:border-[#f2b84b] focus:outline-none focus:ring-1 focus:ring-[#f2b84b]"
            style={{ fontFamily: "'Inter',sans-serif" }}
          />
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <select
            aria-label="Filtrar por estado"
            value={filterStatus}
            onChange={(e) => setFilterStatus(e.target.value as any)}
            className="px-3 py-2 bg-[#f4f7f8] border border-[#dce4e7] rounded-[10px] text-[12px] focus:border-[#f2b84b] focus:outline-none focus:ring-1 focus:ring-[#f2b84b]"
            style={{ fontFamily: "'Inter',sans-serif" }}
          >
            <option value="all">Todos los estados</option>
            <option value="ok">✓ OK</option>
            <option value="proximo">⚠ Próximo (≤30d)</option>
            <option value="vencido">✗ Vencido</option>
          </select>
          {view === "lots" ? (
            <select
              aria-label="Filtrar por mes"
              value={filterMonth}
              onChange={(e) => setFilterMonth(e.target.value)}
              className="px-3 py-2 bg-[#f4f7f8] border border-[#dce4e7] rounded-[10px] text-[12px] focus:border-[#f2b84b] focus:outline-none focus:ring-1 focus:ring-[#f2b84b]"
              style={{ fontFamily: "'Inter',sans-serif" }}
            >
              <option value="all">Todos los meses</option>
              {monthsAvailable.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          ) : (
            <select
              aria-label="Año de caducidad"
              value={activeYear}
              onChange={(event) => setSelectedYear(Number(event.target.value))}
              className="px-3 py-2 bg-[#f4f7f8] border border-[#dce4e7] rounded-[10px] text-[12px] focus:border-[#f2b84b] focus:outline-none"
            >
              {(availableYears.length ? availableYears : [currentYear]).map((year) => (
                <option key={year} value={year}>
                  {year}
                </option>
              ))}
            </select>
          )}
          {/* Warehouse selector for import */}
          {importPreview && (
            <select
              aria-label="Almacén destino para importación"
              value={importWarehouseId}
              onChange={(e) => handleImportWarehouseChange(e.target.value)}
              className="px-3 py-2 bg-[#f4f7f8] border border-[#dce4e7] rounded-[10px] text-[12px] focus:border-[#f2b84b] focus:outline-none focus:ring-1 focus:ring-[#f2b84b]"
              style={{ fontFamily: "'Inter',sans-serif", minWidth: "200px" }}
            >
              {accessibleWarehouseIds.length === 0 && (
                <option value="">Sin almacenes disponibles</option>
              )}
              {accessibleWarehouseIds.length > 0 && !importWarehouseId && (
                <option value="">Elegí el almacén de destino</option>
              )}
              {accessibleWarehouseIds.map((warehouseId) => (
                <option key={warehouseId} value={warehouseId}>
                  {getWarehouseName(warehouseId) ?? warehouseId}
                </option>
              ))}
            </select>
          )}
        </div>
      </div>

      {/* Stats bar */}
      <div
        className="bg-white border-b border-[#dce4e7] px-4 md:px-6 py-2 flex flex-wrap gap-4 text-[12px]"
        style={{ fontFamily: "'Inter',sans-serif" }}
      >
        <span className="flex items-center gap-1 px-2 py-1 rounded-full bg-[#dcfce7] text-[#166534]">
          <span className="w-1.5 h-1.5 rounded-full bg-[#166534]"></span> OK:{" "}
          {lotes.filter((l) => l.status === "ok").length}
        </span>
        <span className="flex items-center gap-1 px-2 py-1 rounded-full bg-[#fef3c7] text-[#92400e]">
          <span className="w-1.5 h-1.5 rounded-full bg-[#92400e]"></span> Próximos:{" "}
          {lotes.filter((l) => l.status === "proximo").length}
        </span>
        <span className="flex items-center gap-1 px-2 py-1 rounded-full bg-[#fee2e2] text-[#b91c1c]">
          <span className="w-1.5 h-1.5 rounded-full bg-[#b91c1c]"></span> Vencidos:{" "}
          {lotes.filter((l) => l.status === "vencido").length}
        </span>
        <span className="text-[#607078]">Total: {lotes.length} lotes</span>
        {lastSync && (
          <span className="text-[#99aab5] ml-auto">
            Última sync: {lastSync.toLocaleTimeString("es-MX")}
          </span>
        )}
      </div>

      {/* Table */}
      <div className="flex-1 overflow-auto p-4 md:p-6">
        {useFirestore && accessibleWarehouseIds.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-64 text-center gap-3">
            <img src={imgAlert} alt="" className="size-12 opacity-50" />
            <p className="text-[#607078] font-bold">No tienes almacenes asignados</p>
            <p className="text-[#99aab5] text-[12px] max-w-sm">
              Pide a un administrador que te asigne un almacén para ver el inventario.
            </p>
          </div>
        ) : loading ? (
          <div className="flex items-center justify-center h-64 text-[#607078]">
            <svg
              className="animate-spin h-8 w-8 text-[#16343f]"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
              <path d="M12 2a10 10 0 0 1 10 10" strokeOpacity="1" />
            </svg>
            <span className="ml-3">Cargando lotes...</span>
          </div>
        ) : error ? (
          <div className="flex flex-col items-center justify-center h-64 text-center gap-3">
            <img src={imgAlert} alt="" className="size-12 opacity-50" />
            <p className="text-[#c54b45] font-bold">{error}</p>
            <button
              onClick={loadLotes}
              className="bg-[#16343f] text-white px-4 py-2 rounded-[10px] font-bold"
              style={{ fontFamily: "'Inter',sans-serif" }}
            >
              Reintentar
            </button>
          </div>
        ) : view === "monthly" ? (
          <section
            className="min-w-0 rounded-[16px] bg-white shadow-[0px_4px_12px_rgba(22,52,63,0.07)]"
            aria-label={`Caducidades mensuales ${activeYear}`}
          >
            <div className="border-b border-[#dce4e7] px-4 py-3">
              <h2 className="font-bold text-[#16343f]">Caducidades por producto · {activeYear}</h2>
              <p className="text-xs text-[#607078]">
                Cajas por mes de caducidad. Deslizá la tabla para ver todos los meses.
              </p>
            </div>
            <div className="max-w-full overflow-x-auto overscroll-x-contain">
              <table className="min-w-[960px] w-full text-right text-sm">
                <thead className="bg-[#f8fafb] text-[11px] font-bold uppercase text-[#607078]">
                  <tr>
                    <th
                      scope="col"
                      className="sticky left-0 z-10 min-w-48 bg-[#f8fafb] px-4 py-3 text-left"
                    >
                      Producto
                    </th>
                    {MONTH_LABELS_ES.map((month) => (
                      <th key={month} scope="col" className="min-w-14 px-2 py-3">
                        {month}
                      </th>
                    ))}
                    <th scope="col" className="min-w-20 px-4 py-3 text-[#16343f]">
                      TOTAL
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {monthlyRows.length === 0 ? (
                    <tr>
                      <td colSpan={14} className="px-4 py-8 text-center text-[#607078]">
                        No hay caducidades para este año y filtros.
                      </td>
                    </tr>
                  ) : (
                    monthlyRows.map((row) => (
                      <tr
                        key={row.productId || row.productName}
                        className="border-t border-[#edf1f3]"
                      >
                        <th
                          scope="row"
                          className="sticky left-0 z-10 bg-white px-4 py-3 text-left font-semibold text-[#16343f]"
                        >
                          {row.productName}
                        </th>
                        {row.months.map((quantity, index) => (
                          <td
                            key={MONTH_LABELS_ES[index]}
                            className="px-2 py-3 tabular-nums text-[#36434a]"
                          >
                            {quantity ? quantity.toLocaleString("es-MX") : "—"}
                          </td>
                        ))}
                        <td className="px-4 py-3 font-bold tabular-nums text-[#16343f]">
                          {row.total.toLocaleString("es-MX")}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
                {monthlyRows.length > 0 && (
                  <tfoot className="border-t-2 border-[#dce4e7] bg-[#e7f0f2] font-bold text-[#16343f]">
                    <tr>
                      <th
                        scope="row"
                        className="sticky left-0 z-10 bg-[#e7f0f2] px-4 py-3 text-left"
                      >
                        TOTAL
                      </th>
                      {monthlyTotals.map((total, index) => (
                        <td key={MONTH_LABELS_ES[index]} className="px-2 py-3 tabular-nums">
                          {total.toLocaleString("es-MX")}
                        </td>
                      ))}
                      <td className="px-4 py-3 tabular-nums">
                        {annualTotal.toLocaleString("es-MX")}
                      </td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          </section>
        ) : filteredLotes.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-64 text-center gap-3 text-[#607078]">
            <img src={imgCalendar} alt="" className="size-16 opacity-30" />
            <p className="font-medium">No hay lotes que coincidan</p>
            <p className="text-[13px]">Ajusta los filtros o busca otro término</p>
          </div>
        ) : (
          <div className="rounded-[16px] bg-white shadow-[0px_4px_12px_rgba(22,52,63,0.07)] overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left" style={{ fontFamily: "'Inter',sans-serif" }}>
                <thead className="bg-[#f8fafb] border-b border-[#dce4e7]">
                  <tr>
                    {[
                      { key: "productName", label: "Producto" },
                      { key: "lot", label: "Lote" },
                      { key: "expiryDate", label: "Caducidad" },
                      { key: "monthKey", label: "Mes" },
                      { key: "cajas", label: "Cajas", align: "right" },
                      { key: "status", label: "Estado" },
                      { key: "diasParaCaducar", label: "Días", align: "right" },
                    ].map((col) => (
                      <th
                        key={col.key}
                        onClick={() => {
                          if (sortField === col.key)
                            setSortDir((d) => (d === "asc" ? "desc" : "asc"));
                          else {
                            setSortField(col.key as SortField);
                            setSortDir("asc");
                          }
                        }}
                        className={`px-4 py-3 text-[11px] font-bold uppercase text-[#607078] cursor-pointer select-none hover:bg-[#edf1f3] ${
                          col.align === "right" ? "text-right" : ""
                        }`}
                        style={{
                          fontFamily: "'Inter',sans-serif",
                          fontWeight: 700,
                        }}
                      >
                        <div className="flex items-center gap-1 justify-center">
                          {col.label}
                          {sortField === col.key && (
                            <svg
                              width="12"
                              height="12"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.5"
                            >
                              {sortDir === "asc" ? (
                                <path d="M18 15l-6-6-6 6" />
                              ) : (
                                <path d="M6 9l6 6 6-6" />
                              )}
                            </svg>
                          )}
                        </div>
                      </th>
                    ))}
                    <th
                      className="px-4 py-3 text-[11px] font-bold uppercase text-[#607078]"
                      style={{
                        fontFamily: "'Inter',sans-serif",
                        fontWeight: 700,
                      }}
                    >
                      Acciones
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {filteredLotes.map((lote) => (
                    <tr
                      key={lote.id}
                      className={`border-b border-[#edf1f3] hover:bg-[#f8fafb] transition-colors ${
                        lote.status === "vencido"
                          ? "bg-[#fffaf9]"
                          : lote.status === "proximo"
                            ? "bg-[#fffdf5]"
                            : ""
                      }`}
                    >
                      <td
                        className="px-4 py-3 text-[13px] text-[#16343f] font-medium"
                        style={{
                          fontFamily: "'Inter',sans-serif",
                          fontWeight: 500,
                        }}
                      >
                        {lote.productName}
                      </td>
                      <td className="px-4 py-3 text-[13px] text-[#36434a] font-mono">{lote.lot}</td>
                      <td className="px-4 py-3 text-[13px] text-[#36434a]">
                        {lote.expiryDate?.toDate?.().toLocaleDateString("es-MX", {
                          day: "2-digit",
                          month: "short",
                          year: "numeric",
                        }) ?? "—"}
                      </td>
                      <td className="px-4 py-3 text-[13px] text-[#36434a] font-medium">
                        {lote.monthKey}
                      </td>
                      <td className="px-4 py-3 text-right">
                        {editingId === lote.id ? (
                          <input
                            type="number"
                            min="0"
                            value={editCajas}
                            onChange={(e) => setEditCajas(e.target.value)}
                            onKeyDown={(e) => e.key === "Enter" && handleSave(lote)}
                            onBlur={() => handleCancel()}
                            autoFocus
                            className="w-20 px-2 py-1 border border-[#f2b84b] rounded-[6px] text-[13px] text-right focus:outline-none focus:ring-1 focus:ring-[#f2b84b]"
                            style={{ fontFamily: "'Inter',sans-serif" }}
                          />
                        ) : (
                          <span
                            className="font-medium text-[#16343f]"
                            style={{
                              fontFamily: "'Inter',sans-serif",
                              fontWeight: 600,
                            }}
                          >
                            {lote.cajas.toLocaleString("es-MX")}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3">{getStatusBadge(lote.status)}</td>
                      <td className="px-4 py-3 text-right">
                        <span
                          className={`font-mono text-[13px] font-bold ${getStatusColor(lote.status)}`}
                        >
                          {lote.diasParaCaducar >= 0
                            ? lote.diasParaCaducar
                            : Math.abs(lote.diasParaCaducar)}
                        </span>
                        <span className="ml-1 text-[11px] text-[#99aab5]">
                          {lote.diasParaCaducar >= 0 ? "días" : "vencido"}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-1 justify-end">
                          {editingId === lote.id ? (
                            <>
                              <button
                                onClick={() => handleSave(lote)}
                                disabled={syncing}
                                className="p-1.5 text-[#16845b] hover:bg-[#dcfce7] rounded-[6px] transition-colors"
                                title="Guardar"
                              >
                                <svg
                                  width="16"
                                  height="16"
                                  viewBox="0 0 24 24"
                                  fill="none"
                                  stroke="currentColor"
                                  strokeWidth="2"
                                >
                                  <polyline points="20 6 9 17 4 12" />
                                </svg>
                              </button>
                              <button
                                onClick={handleCancel}
                                className="p-1.5 text-[#607078] hover:bg-[#edf1f3] rounded-[6px] transition-colors"
                                title="Cancelar"
                              >
                                <svg
                                  width="16"
                                  height="16"
                                  viewBox="0 0 24 24"
                                  fill="none"
                                  stroke="currentColor"
                                  strokeWidth="2"
                                >
                                  <line x1="18" y1="6" x2="6" y2="18" />
                                  <line x1="6" y1="6" x2="18" y2="18" />
                                </svg>
                              </button>
                            </>
                          ) : (
                            <button
                              onClick={() => handleEdit(lote)}
                              className="p-1.5 text-[#16343f] hover:bg-[#edf1f3] rounded-[6px] transition-colors"
                              title="Editar cajas"
                            >
                              <svg
                                width="16"
                                height="16"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                              >
                                <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                                <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                              </svg>
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {filteredLotes.length > 50 && (
              <div
                className="px-4 py-3 border-t border-[#dce4e7] text-[12px] text-[#607078]"
                style={{ fontFamily: "'Inter',sans-serif" }}
              >
                Mostrando {filteredLotes.length} de {lotes.length} lotes
              </div>
            )}
          </div>
        )}
        {activeTab === "grid" && (
          <InventoryGridTab
            warehouseIds={queryWarehouseIds}
            selectedWarehouse={selectedWarehouse}
          />
        )}
      </div>
    </div>
  );
}
