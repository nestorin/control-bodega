/**
 * LabelingCatalogContext — Labeling Module Phase 2
 *
 * Catalogs loading/sync with Firestore: labeling companies, products eligible for labeling.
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
import type { LabelingCompany, LabelingEligibleProduct } from "@/types/labeling";
import { createFirestoreServices } from "@/services/firestore";
import { db } from "@/lib/firebase";
import { isFeatureEnabled } from "@/config/featureFlags";
import { ORGANIZATION_ID } from "@/config/organization";

// ============================================
// State & Action Types
// ============================================

interface LabelingCatalogState {
  labelingCompanies: any[];
  eligibleProducts: LabelingEligibleProduct[];
  catalogosLoading: boolean;
  catalogosError: Error | null;
}

type LabelingCatalogAction =
  | { type: "SET_LOADING"; payload: boolean }
  | { type: "SET_ERROR"; payload: Error | null }
  | { type: "SET_COMPANIES"; payload: any[] }
  | { type: "SET_ELIGIBLE_PRODUCTS"; payload: any[] }
  | { type: "RESET_ALL" };

const initialState: LabelingCatalogState = {
  labelingCompanies: [],
  eligibleProducts: [],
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
    case "SET_ELIGIBLE_PRODUCTS":
      return { ...state, eligibleProducts: action.payload };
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
  loadCatalogs: (warehouseId: string) => Promise<void>;
  refreshCatalogs: () => Promise<void>;
}

const LabelingCatalogContext = createContext<LabelingCatalogContextValue | null>(null);

interface LabelingCatalogProviderProps {
  children: ReactNode;
  canQuery: boolean;
}

export function LabelingCatalogProvider({ children, canQuery }: LabelingCatalogProviderProps) {
  const [state, dispatch] = useReducer(labelingCatalogReducer, initialState);
  const loadingRequestRef = useRef<Promise<void> | null>(null);

  // Helper: timeout wrapper for promises
  function withTimeout<T>(promise: Promise<T>, ms: number, timeoutError: string): Promise<T> {
    return Promise.race([
      promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(timeoutError)), ms)
      ),
    ]);
  }

  const loadCatalogs = useCallback(async () => {
    // The provider owns the initial load. Keep concurrent callers (including
    // React StrictMode's effect replay) on the same request rather than
    // allowing empty catalogs to trigger an endless retry loop.
    if (loadingRequestRef.current) {
      return loadingRequestRef.current;
    }

    if (!canQuery || !isFeatureEnabled("USE_FIRESTORE_LABELING_CATALOGOS") || !db) {
      return;
    }

    const request = (async () => {
      dispatch({ type: "SET_LOADING", payload: true });
      dispatch({ type: "SET_ERROR", payload: null });

      try {
        const services = createFirestoreServices(db, ORGANIZATION_ID);

        // Load labeling companies (if collection exists)
        const [companiesResult, productsResult] = await Promise.allSettled([
          // Try to get labeling companies - may not exist yet
          Promise.resolve({ data: [] }),
          // Get products that are lotControlled AND expiryControlled (eligible for labeling)
          withTimeout(
            services.products.getAll({
              where: [
                ["lotControlled", "==", true],
                ["expiryControlled", "==", true],
              ],
              orderBy: ["name", "asc"],
            }),
            10000,
            "Timeout loading eligible products",
          ),
        ]);

        if (productsResult.status === "fulfilled") {
          dispatch({
            type: "SET_ELIGIBLE_PRODUCTS",
            payload: productsResult.value.data.map((p: any) => ({
              id: p.id,
              name: p.name,
              sku: p.sku,
              lotControlled: p.lotControlled,
              expiryControlled: p.expiryControlled,
            })),
          });
        } else {
          console.error("Failed to load eligible products:", productsResult.reason);
          dispatch({
            type: "SET_ERROR",
            payload:
              productsResult.reason instanceof Error
                ? productsResult.reason
                : new Error("Error loading eligible products"),
          });
          dispatch({
            type: "SET_ELIGIBLE_PRODUCTS",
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
  }, [canQuery]);

  const refreshCatalogs = useCallback(async () => {
    await loadCatalogs();
  }, [loadCatalogs]);

  useEffect(() => {
    loadCatalogs();
  }, [loadCatalogs]);

  const value = useMemo<LabelingCatalogContextValue>(
    () => ({
      ...state,
      loadCatalogs,
      refreshCatalogs,
    }),
    [state, loadCatalogs, refreshCatalogs],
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
