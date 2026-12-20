/**
 * useLabelingCatalog — Hook for labeling catalog operations
 *
 * Provides access to labeling companies and tarimas disponibles para etiquetado.
 * Delegates to LabelingCatalogContext.
 */

import { useCallback } from "react";
import { useLabelingCatalogContext } from "@/context/LabelingCatalogContext";
import type { LabelingCompany, LabelingAvailablePallet } from "@/types/labeling";

export function useLabelingCatalog() {
  const {
    labelingCompanies,
    availablePallets,
    catalogosLoading,
    catalogosError,
    loadCatalogs,
    refreshCatalogs,
    activatePalletForLabeling,
  } = useLabelingCatalogContext();

  return {
    labelingCompanies: labelingCompanies as LabelingCompany[],
    availablePallets: availablePallets as LabelingAvailablePallet[],
    catalogosLoading,
    catalogosError,
    loadCatalogs: useCallback((warehouseId?: string) => loadCatalogs(warehouseId), [loadCatalogs]),
    refreshCatalogs,
    activatePalletForLabeling,
  };
}

export default useLabelingCatalog;
