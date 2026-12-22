/**
 * LabelingCatalogContext — Labeling Module Phase 2
 *
 * Catalogs loading/sync with Firestore: labeling companies, tarimas disponibles para etiquetado.
 * Consulta tarimas en estado IN_LABELING (fuente real), no flags de producto.
 * Agrupa por trackingKey (productId|lote|expiry) y suma cajas disponibles.
 * Uses useReducer for state management.
 */

import {
  createContext,
  useContext,
  useReducer,
  useCallback,
  useMemo,
  useEffect,
  useRef,
  ReactNode,
} from "react";
import type { LabelingCompany, LabelingAvailablePallet } from "@/types/labeling";
import { createFirestoreServices } from "@/services/firestore";
import { db } from "@/lib/firebase";
import { isFeatureEnabled } from "@/config/featureFlags";
import { ORGANIZATION_ID } from "@/config/organization";

// ============================================
// State & Action Types
// ============================================

interface LabelingCatalogState {
  labelingCompanies: any[];
  availablePallets: LabelingAvailablePallet[];
  catalogosLoading: boolean;
  catalogosError: Error | null;
}

type LabelingCatalogAction =
  | { type: "SET_LOADING"; payload: boolean }
  | { type: "SET_ERROR"; payload: Error | null }
  | { type: "SET_COMPANIES"; payload: any[] }
  | { type: "SET_AVAILABLE_PALLETS"; payload: LabelingAvailablePallet[] }
  | { type: "RESET_ALL" };

const initialState: LabelingCatalogState = {
  labelingCompanies: [],
  availablePallets: [],
  catalogosLoading: false,
  catalogosError: null,
};

function labelingCatalogReducer(
  state: LabelingCatalogState,
  action: LabelingCatalogAction,
): LabelingCatalogState {
  switch (action.type) {
    case "SET_LOADING":
      return { ...state, catalogosLoading: action.payload };
    case "SET_ERROR":
      return { ...state, catalogosError: action.payload };
    case "SET_COMPANIES":
      return { ...state, labelingCompanies: action.payload };
    case "SET_AVAILABLE_PALLETS":
      return { ...state, availablePallets: action.payload };
    case "RESET_ALL":
      return initialState;
    default:
      return state;
  }
}

// ============================================
// Context & Provider
// ============================================

interface LabelingCatalogContextValue extends LabelingCatalogState {
  loadCatalogs: (warehouseId?: string) => Promise<void>;
  refreshCatalogs: () => Promise<void>;
  activatePalletForLabeling: (qrIdentifier: string) => Promise<any>;
}

const LabelingCatalogContext = createContext<LabelingCatalogContextValue | null>(null);

type CatalogQueryMode = "DRAFT" | "DELIVERY";

interface LabelingCatalogProviderProps {
  children: ReactNode;
  canQuery: boolean;
  warehouseId?: string | null;
  queryMode?: CatalogQueryMode;
}

export function LabelingCatalogProvider({
  children,
  canQuery,
  warehouseId,
  queryMode = "DELIVERY",
}: LabelingCatalogProviderProps) {
  const [state, dispatch] = useReducer(labelingCatalogReducer, initialState);
  const loadingRequestRef = useRef<Promise<void> | null>(null);
  const activeWarehouseId = warehouseId?.trim() || "piloto-1";

  // Helper: timeout wrapper for promises
  function withTimeout<T>(promise: Promise<T>, ms: number, timeoutError: string): Promise<T> {
    return Promise.race([
      promise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(timeoutError)), ms)),
    ]);
  }

  // Build trackingKey from pallet data - uses same format as trackingKey.ts (productId|lot|expiryDateString)
  function buildTrackingKey(pallet: any): string {
    let expiryKey = "";
    if (pallet.expiryDate) {
      if (typeof pallet.expiryDate === "object" && "toDate" in pallet.expiryDate) {
        // Firestore Timestamp
        expiryKey = pallet.expiryDate.toDate().toISOString().split("T")[0];
      } else if (typeof pallet.expiryDate === "object" && "seconds" in pallet.expiryDate) {
        // Firestore Timestamp (seconds)
        expiryKey = new Date(pallet.expiryDate.seconds * 1000).toISOString().split("T")[0];
      } else if (typeof pallet.expiryDate === "string") {
        // Already a string (YYYY-MM-DD or ISO)
        expiryKey = pallet.expiryDate.split("T")[0];
      } else if (pallet.expiryDate instanceof Date) {
        expiryKey = pallet.expiryDate.toISOString().split("T")[0];
      }
    }
    return `${pallet.productId}|${pallet.lot ?? ""}|${expiryKey}`;
  }

  const loadCatalogs = useCallback(
    async (warehouseId?: string) => {
      // The provider owns the initial load. Keep concurrent callers (including
      // React StrictMode's effect replay) on the same request rather than
      // allowing empty catalogs to trigger an endless retry loop.
      if (loadingRequestRef.current) {
        console.log("[LabelingCatalog] loadCatalogs: reusing existing request");
        return loadingRequestRef.current;
      }

      console.log("[LabelingCatalog] loadCatalogs: starting", { canQuery, warehouseId, activeWarehouseId, queryMode });

      if (!canQuery || !isFeatureEnabled("USE_FIRESTORE_LABELING_CATALOGOS") || !db) {
        console.log("[LabelingCatalog] loadCatalogs: early return", { canQuery, featureEnabled: isFeatureEnabled("USE_FIRESTORE_LABELING_CATALOGOS"), db: !!db });
        return;
      }

      const targetWarehouseId = warehouseId?.trim() || activeWarehouseId;
      
      // Defensive: ensure targetWarehouseId is valid
      if (!targetWarehouseId || targetWarehouseId.trim() === "") {
        console.error("[LabelingCatalog] loadCatalogs: empty targetWarehouseId, aborting");
        dispatch({ type: "SET_ERROR", payload: new Error("Almacén no válido para consultar catálogos") });
        dispatch({ type: "SET_LOADING", payload: false });
        return;
      }
      
      console.log("[LabelingCatalog] loadCatalogs: targetWarehouseId", targetWarehouseId, "queryMode", queryMode);

      const request = (async () => {
        dispatch({ type: "SET_LOADING", payload: true });
        dispatch({ type: "SET_ERROR", payload: null });

        try {
          const services = createFirestoreServices(db, ORGANIZATION_ID);

          // Determine pallet status based on queryMode
          // DRAFT mode: show RECEIVED/STORED pallets available for labeling
          // DELIVERY mode: show IN_LABELING pallets for delivery/return
          const isDraftMode = queryMode === "DRAFT";

          // Load labeling companies (if collection exists) + available pallets
          const [companiesResult, palletsResult] = await Promise.allSettled([
            // Try to get labeling companies - may not exist yet
            Promise.resolve({ data: [] }),
            // Get tarimas according to queryMode
            withTimeout(
              (async () => {
                if (isDraftMode) {
                  // For DRAFT mode, query both RECEIVED and STORED pallets
                  const [receivedResult, storedResult] = await Promise.all([
                    services.pallets.getByWarehouse(targetWarehouseId, "RECEIVED", 43),
                    services.pallets.getByWarehouse(targetWarehouseId, "STORED", 43),
                  ]);
                  return [...receivedResult, ...storedResult];
                } else {
                  // DELIVERY mode: query IN_LABELING pallets
                  return services.pallets.getByWarehouse(targetWarehouseId, "IN_LABELING", 43);
                }
              })(),
              10000,
              "Timeout loading available pallets",
            ),
          ]);
          
          console.log("[LabelingCatalog] loadCatalogs: results", { 
            companiesStatus: companiesResult.status, 
            palletsStatus: palletsResult.status,
            palletsValue: palletsResult.status === "fulfilled" ? palletsResult.value?.length : undefined,
            palletsReason: palletsResult.status === "rejected" ? palletsResult.reason : undefined
          });

          if (palletsResult.status === "fulfilled") {
            const pallets = palletsResult.value;

            // Agrupar por trackingKey (productId|lote|expiry)
            interface TrackingGroup {
              productId: string;
              productName: string;
              sku: string;
              lot: string;
              expiryDate: any;
              availableBoxes: number;
              sourcePallets: Array<{ palletId: string; qrIdentifier: string; boxes: number }>;
            }

            const byTrackingKey = new Map<string, TrackingGroup>();

            for (const pallet of pallets) {
              const trackingKey = buildTrackingKey(pallet);
              const existing = byTrackingKey.get(trackingKey) || {
                productId: pallet.productId,
                productName: (pallet as any).productName ?? pallet.productId,
                sku: (pallet as any).sku ?? "",
                lot: pallet.lot ?? "",
                expiryDate: pallet.expiryDate,
                availableBoxes: 0,
                sourcePallets: [] as Array<{
                  palletId: string;
                  qrIdentifier: string;
                  boxes: number;
                }>,
              };
              existing.availableBoxes += pallet.quantity;
              existing.sourcePallets.push({
                palletId: pallet.id,
                qrIdentifier: pallet.qrIdentifier,
                boxes: pallet.quantity,
              });
              byTrackingKey.set(trackingKey, existing);
            }

            const availablePallets: LabelingAvailablePallet[] = Array.from(
              byTrackingKey.entries(),
            ).map(([trackingKey, data]) => ({
              trackingKey,
              productId: data.productId,
              productName: data.productName,
              sku: data.sku,
              lot: data.lot,
              expiryDate: data.expiryDate,
              availableBoxes: data.availableBoxes,
              sourcePallets: data.sourcePallets,
            }));

            dispatch({
              type: "SET_AVAILABLE_PALLETS",
              payload: availablePallets,
            });
          } else {
            console.error("Failed to load available pallets:", palletsResult.reason);
            dispatch({
              type: "SET_ERROR",
              payload:
                palletsResult.reason instanceof Error
                  ? palletsResult.reason
                  : new Error("Error loading available pallets"),
            });
            dispatch({
              type: "SET_AVAILABLE_PALLETS",
              payload: [],
            });
          }

          // For now, return empty companies (can be extended later)
          dispatch({
            type: "SET_COMPANIES",
            payload: [],
          });
        } catch (error) {
          dispatch({
            type: "SET_ERROR",
            payload: error instanceof Error ? error : new Error("Error loading labeling catalogs"),
          });
        } finally {
          dispatch({ type: "SET_LOADING", payload: false });
        }
      })();

      loadingRequestRef.current = request;
      try {
        await request;
      } finally {
        loadingRequestRef.current = null;
      }
    },
    [activeWarehouseId, canQuery],
  );

  const refreshCatalogs = useCallback(async () => {
    await loadCatalogs();
  }, [loadCatalogs]);

  const activatePalletForLabeling = useCallback(
    async (rawQrIdentifier: string) => {
      const qrIdentifier = rawQrIdentifier.trim();
      if (!qrIdentifier) throw new Error("Pallet QR is required");
      if (!canQuery || !db) throw new Error("Pallet catalog is not available");

      const services = createFirestoreServices(db, ORGANIZATION_ID);
      const matches = await services.pallets.getByQRMatches(qrIdentifier, [activeWarehouseId]);
      if (matches.length !== 1) {
        throw new Error(
          matches.length === 0
            ? "Pallet not found in the active warehouse"
            : "Pallet QR is ambiguous in the active warehouse",
        );
      }

      const pallet = matches[0];
      if (pallet.status === "RECEIVED" || pallet.status === "STORED") {
        await services.pallets.transitionLifecycle(
          qrIdentifier,
          activeWarehouseId,
          pallet.status,
          "IN_LABELING",
        );
      } else if (pallet.status !== "IN_LABELING") {
        throw new Error(`Pallet status ${pallet.status} is not eligible for labeling`);
      }

      await loadCatalogs(activeWarehouseId);
      return { ...pallet, status: "IN_LABELING" };
    },
    [activeWarehouseId, canQuery, loadCatalogs],
  );

  useEffect(() => {
    loadCatalogs();
  }, [loadCatalogs]);

  const value = useMemo<LabelingCatalogContextValue>(
    () => ({
      ...state,
      loadCatalogs,
      refreshCatalogs,
      activatePalletForLabeling,
    }),
    [state, loadCatalogs, refreshCatalogs, activatePalletForLabeling],
  );

  return (
    <LabelingCatalogContext.Provider value={value}>{children}</LabelingCatalogContext.Provider>
  );
}

export function useLabelingCatalogContext(): LabelingCatalogContextValue {
  const context = useContext(LabelingCatalogContext);
  if (!context) {
    throw new Error("useLabelingCatalogContext must be used within a LabelingCatalogProvider");
  }
  return context;
}

export default LabelingCatalogContext;
