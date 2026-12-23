/**
 * CapturaTarima — Migrated to new architecture (God Component Refactor Phase 7)
 *
 * Uses hooks directly instead of props:
 * - useReceptionFlow for navigation and reception state
 * - useCatalogos for product catalog access
 * - useInventory for inventory operations
 * - useUIContext for UI state (mobile, sidebar)
 * - useQrScanner for typed QR scanning with AbortController
 */

import { useState, useEffect, useCallback, useRef } from "react";
import { isFeatureEnabled } from "@/config/featureFlags";
import { testDeepLinksEnabled } from "@/config/testMode";
import { createFirestoreServices } from "@/services/firestore";
import { db, storage } from "@/lib/firebase";
import { useAuthorization } from "@/hooks/useAuthorization";
import { Timestamp } from "firebase/firestore";
import { resolveCatalogProduct } from "@/services/domain/productMatching";
import { palletRegistrationErrorMessage } from "@/services/palletRegistrationError";
import { Panel } from "@/components/ui";
import { parseTarimaQR, buildTarimaQR, sameTarimaQr } from "@/types/qrcode";
import type { PlannedReceptionPallet } from "@/services/firestore/types";
import {
  getFirstIncompletePalletIndex,
  shouldReadLocalPalletCache,
} from "@/domains/reception/receptionLifecycle";
import {
  applyReceptionCaptureDefaults,
  receptionCaptureDefaults,
} from "@/domains/reception/captureDefaults";
import { useReceptionFlow } from "@/hooks/useReceptionFlow";
import { useCatalogos } from "@/hooks/useCatalogos";
import { useInventory } from "@/hooks/useInventory";
import { useUIContext } from "@/context";
import { useQrScanner } from "@/hooks/useQrScanner";
import type { Producto, ReceptionData } from "@/types";

const assetPathPrefix = "/assets";
const imgIndicador = `${assetPathPrefix}/08d70.svg`;
const imgIndicador1 = `${assetPathPrefix}/9d6fd.svg`;
const imgArrowRight = `${assetPathPrefix}/55de6.svg`;
const imgCheck = `${assetPathPrefix}/3eae4.svg`;
const imgWarehouse = `${assetPathPrefix}/ccb3f.svg`;
const imgKey = `${assetPathPrefix}/key.svg`;

const ORG_ID = "org_exepa_001";

function checkpointOperationId(receptionId: string, palletNumber: number): string {
  return `checkpoint-${receptionId.slice(-32)}-${palletNumber}-${Date.now()}`;
}

export function canCreateExtraPallet(accessStatus: string, role: string | undefined): boolean {
  return accessStatus === "ACTIVE" && (role === "ADMIN" || role === "SUPERVISOR");
}

/**
 * The code of a callable error.
 *
 * The Firebase JS SDK delivers a backend `HttpsError` code as
 * `functions/<code>`, so the code the backend raised is the LAST segment.
 */
function callableErrorCode(error: unknown): string {
  if (typeof error !== "object" || error === null || !("code" in error)) return "";
  const code = (error as { code?: unknown }).code;
  if (typeof code !== "string") return "";
  const segments = code.split("/");
  return segments[segments.length - 1] ?? "";
}

/** A local failure that already knows the message it must show. */
const QR_VALIDATION_MESSAGE = "qrValidationMessage";
const QR_VALIDATION_TIMEOUT_MS = 15_000;

function qrValidationFailure(message: string): Error {
  return Object.assign(new Error(message), { [QR_VALIDATION_MESSAGE]: message });
}

/**
 * The user-facing message for a failed QR validation.
 *
 * The backend names the real cause in its error code, so the UI must name it
 * too: a catch-all message sends the operator looking for an already used QR
 * when the reception actually belongs to another warehouse.
 */
export function qrValidationErrorMessage(error: unknown): string {
  const localMessage = (error as Record<string, unknown> | null | undefined)?.[
    QR_VALIDATION_MESSAGE
  ];
  if (typeof localMessage === "string") return localMessage;
  switch (callableErrorCode(error)) {
    case "permission-denied":
      return "Este QR pertenece a una recepción de otro almacén.";
    case "invalid-argument":
      return "Este QR no pertenece a esta recepción.";
    case "failed-precondition":
      return "Este QR ya fue activado o la recepción no admite más capturas.";
    case "not-found":
      return "No encontramos la recepción.";
    default:
      return "No se pudo validar el QR. Intentá de nuevo.";
  }
}

interface ConversionesTablaItem {
  producto: string;
  productId?: string | null;
  codigo: string;
  unidades: number;
  unidad: string;
  piezasPorCaja: number;
  cajasPorTarima: number;
  cajas: number;
  tarimas: number;
  stickers: number;
}

interface TarimaData {
  id: string;
  numero: number;
  total: number;
  ocFolio: string;
  fechaRecepcion: string;
  producto: string;
  productId?: string | null;
  codigo: string;
  caducidad: string;
  cajas: number;
  unidadesPorCaja: number;
  unidad: string;
  lote: string;
  observaciones: string;
  proveedor: string;
  proveedorLogistico: string;
  completed: boolean;
}

interface Props {
  onBack?: () => void;
  onFinish?: () => void;
  onAumentarInventario?: (
    almacenId: string,
    productos: Array<{ productoId: string; cajas: number }>,
  ) => void;
  catalogos?: { productos: Producto[] };
  currentReception?: ReceptionData | null;
}

export default function CapturaTarima({
  onBack: onBackProp,
  onFinish: onFinishProp,
  onAumentarInventario: onAumentarInventarioProp,
  catalogos: catalogosProp,
  currentReception: currentReceptionProp,
}: Props) {
  // ============================================
  // New Architecture Hooks (order matters - useAuthorization before useFirestore)
  // ============================================
  const {
    currentReception: ctxCurrentReception,
    scannedQrCode,
    setCurrentReception,
    setScannedQrCode,
    setTarimaActual,
    transition,
    navigate,
    completeReception,
  } = useReceptionFlow();

  const { catalogoProductos, catalogoConversiones, catalogosLoading, refreshCatalogos } =
    useCatalogos();

  const { aumentarInventario, getInventarioAlmacen, refreshInventarioAlmacen } = useInventory();

  const { closeSidebarOnMobile, isMobile } = useUIContext();

  // Authorization must come before useFirestore logic
  const { accessStatus, profile, canQuery } = useAuthorization();

  // ============================================
  // QR Scanner Hook (Phase 6)
  // ============================================
  const {
    qrReaderRef,
    isScanning,
    scanError,
    lastResult,
    startScanning,
    stopScanning,
    onScanSuccess: handleQrScanSuccess,
    clearError: clearScannerError,
  } = useQrScanner();

  // ============================================
  // Legacy Props Fallback (for migration period)
  // App renders this screen with no props, so context/hook state wins unless
  // a prop is explicitly provided.
  // ============================================
  const currentReception = currentReceptionProp ?? ctxCurrentReception;
  const catalogos = catalogosProp ?? { productos: catalogoProductos };
  const onAumentarInventario = onAumentarInventarioProp ?? aumentarInventario;
  const onBack = onBackProp ?? (() => navigate("home"));
  const onFinish = onFinishProp ?? (() => navigate("completada"));
  const conversionesTablaBase = (currentReception?.conversionesTabla ??
    []) as unknown as ConversionesTablaItem[];

  // ============================================
  // Local State
  // ============================================
  const [testModeKey, setTestModeKey] = useState(0);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (testDeepLinksEnabled && params.get("test") === "legacy-captura-tarima") {
      setTestModeKey((prev) => prev + 1);
    }
  }, []);

  // Use type assertion to handle the union of ConversionesTablaItem and ConversionTableRow
  const conversionesTabla =
    testModeKey > 0
      ? (JSON.parse(localStorage.getItem("conversionesTabla") || "[]") as ConversionesTablaItem[])
      : (conversionesTablaBase as unknown as ConversionesTablaItem[]);

  // ============================================
  // Firestore Services Init
  // ============================================
  const isTestMode =
    testDeepLinksEnabled &&
    new URLSearchParams(window.location.search).get("test") === "legacy-captura-tarima";
  const useFirestore =
    !isTestMode && isFeatureEnabled("USE_FIRESTORE_RECEPCIONES") && !!db && canQuery;
  const [fsServices, setFsServices] = useState<ReturnType<typeof createFirestoreServices> | null>(
    null,
  );
  const [firestoreReady, setFirestoreReady] = useState(false);
  const canAddExtraTarima = canCreateExtraPallet(accessStatus, profile?.role);

  // Initialize Firestore services
  useEffect(() => {
    if (useFirestore && db) {
      const services = createFirestoreServices(db, ORG_ID);
      setFsServices(services);
      setFirestoreReady(true);
    }
  }, [useFirestore]);

  // ============================================
  // ConversionesTabla - Test mode support
  // ============================================
  const [tarimasList, setTarimasList] = useState<TarimaData[]>(() => {
    // Guard: if no currentReception, return empty
    if (!currentReception) return [];

    // Use the PlannedReceptionPallet from firestore/types which has the correct fields
    const plannedPallets = currentReception.plannedPallets as
      | Array<{
          qrIdentifier: string;
          palletNumber: number;
          productId?: string;
          productName: string;
          quantity: number;
          receivedQuantity?: number;
          unit: string;
          status?: string;
          lot?: string;
          expiryDate?: string;
        }>
      | undefined;

    if (plannedPallets?.length) {
      const defaults = receptionCaptureDefaults(plannedPallets, {
        lot: currentReception.lote || "",
        expiryDate: currentReception.caducidad || "",
      });
      return plannedPallets.map((pallet) => ({
        id: pallet.qrIdentifier,
        numero: pallet.palletNumber,
        total: plannedPallets!.length,
        ocFolio: currentReception.ocFolio,
        fechaRecepcion: currentReception.fechaRecepcion || "",
        producto: pallet.productName,
        productId: pallet.productId,
        codigo: "",
        caducidad: pallet.expiryDate || defaults.expiryDate,
        cajas: pallet.receivedQuantity ?? pallet.quantity,
        unidadesPorCaja: 1,
        unidad: pallet.unit,
        lote: pallet.lot || defaults.lot,
        observaciones: "",
        proveedor: currentReception.proveedor,
        proveedorLogistico: currentReception.proveedorLogistico,
        completed: pallet.status === "ACTIVE" || pallet.status === "RECEIVED",
      }));
    }
    if (conversionesTablaBase.length === 0) return [];

    const ocNumber = currentReception.ocFolio.replace("OC-", "");
    const fechaHoy =
      new Date().toLocaleDateString("es-MX", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        timeZone: "America/Mexico_City",
      }) +
      ` · ${new Date().toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "America/Mexico_City" })}`;

    let numero = 1;
    return conversionesTablaBase.flatMap((conv: ConversionesTablaItem) =>
      Array.from({ length: conv.tarimas ?? 0 }, () => ({
        id: buildTarimaQR(ocNumber, numero++),
        numero: numero - 1,
        total: conversionesTablaBase.reduce(
          (a, b: ConversionesTablaItem) => a + (b.tarimas ?? 0),
          0,
        ),
        ocFolio: currentReception.ocFolio,
        fechaRecepcion: fechaHoy,
        producto: "producto" in conv ? conv.producto : "",
        productId: "productId" in conv ? conv.productId : undefined,
        codigo: "codigo" in conv ? conv.codigo : "",
        caducidad: currentReception.caducidad || "",
        cajas: "cajas" in conv && "tarimas" in conv ? Math.ceil(conv.cajas / conv.tarimas) : 0,
        unidadesPorCaja: "piezasPorCaja" in conv ? conv.piezasPorCaja : 1,
        unidad: "unidad" in conv ? conv.unidad : "cajas",
        lote: currentReception.lote || "",
        observaciones: "",
        proveedor: currentReception.proveedor,
        proveedorLogistico: currentReception.proveedorLogistico,
        completed: false,
      })),
    );
  });

  const [currentIndex, setCurrentIndex] = useState(0);
  const [showAdminModal, setShowAdminModal] = useState(false);
  const [manualPalletId, setManualPalletId] = useState("");
  const [isValidatingManualId, setIsValidatingManualId] = useState(false);
  const [showSuccess, setShowSuccess] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [confirmationError, setConfirmationError] = useState<string | null>(null);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const handlingScanRef = useRef(false);
  const scannerStartingRef = useRef(false);
  // Last QR validated for the current pallet (camera or manual entry).
  // Drives the "QR Detectado" banner and the save gate, mirroring the
  // pre-refactor `scannedCode` state.
  const [activeQr, setActiveQr] = useState<string | null>(null);
  useEffect(() => {
    if (scannedQrCode) {
      // EscanearQR already completed the read-only validation against the
      // authoritative reception. Keep that exact QR bound to the capture form
      // while leaving lot/expiry and the rest of capture manual.
      setManualPalletId(scannedQrCode);
      setActiveQr(scannedQrCode);
      setCaptureError(null);
    }
  }, [scannedQrCode]);
  const overlayClearTimerRef = useRef<number | null>(null);

  // Cleanup scanner on index change
  useEffect(() => {
    return () => stopScanning();
  }, [currentIndex, stopScanning]);

  // Clear the pending banner auto-clear timer on unmount
  useEffect(() => {
    return () => {
      if (overlayClearTimerRef.current !== null) {
        window.clearTimeout(overlayClearTimerRef.current);
      }
    };
  }, []);

  // ============================================
  // Atomic Save Pattern (Race Condition Fix)
  // ============================================
  const STORAGE_KEY = `recepcion_${currentReception?.ocFolio}_tarimas`;

  // Save to localStorage immediately (backup)
  useEffect(() => {
    if (tarimasList.length > 0) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(tarimasList));
    }
  }, [tarimasList, currentReception?.ocFolio]);

  // Load from localStorage on init
  useEffect(() => {
    if (currentReception?.ocFolio) {
      const canonicalPlan = currentReception.plannedPallets;
      if (!shouldReadLocalPalletCache(Boolean(canonicalPlan?.length), useFirestore)) {
        // Populate tarimasList from the canonical plan so scanned QR codes can
        // be matched against pallets of this reception. Without this, the list
        // stays empty (it was initialized on first render when currentReception
        // was still null) and no QR validates, blocking the capture flow.
        const defaults = receptionCaptureDefaults(canonicalPlan, {
          lot: currentReception.lote || "",
          expiryDate: currentReception.caducidad || "",
        });
        setTarimasList(
          (canonicalPlan ?? []).map((pallet, index) => ({
            id: pallet.qrIdentifier,
            numero: pallet.palletNumber ?? index + 1,
            total: (canonicalPlan ?? []).length,
            ocFolio: currentReception.ocFolio,
            fechaRecepcion: currentReception.fechaRecepcion || "",
            producto: pallet.productName,
            productId: pallet.productId ?? null,
            codigo: "",
            caducidad: pallet.expiryDate || defaults.expiryDate,
            cajas: pallet.receivedQuantity ?? pallet.quantity,
            unidadesPorCaja: 1,
            unidad: pallet.unit,
            lote: pallet.lot || defaults.lot,
            observaciones: "",
            proveedor: currentReception.proveedor,
            proveedorLogistico: currentReception.proveedorLogistico,
            completed: pallet.status === "ACTIVE" || pallet.status === "RECEIVED",
          })),
        );
        setCurrentIndex(
          getFirstIncompletePalletIndex((canonicalPlan || []) as Array<{ status?: string }>),
        );
        return;
      }
      const saved = localStorage.getItem(`recepcion_${currentReception.ocFolio}_tarimas`);
      if (saved) {
        try {
          const parsed = JSON.parse(saved);
          if (Array.isArray(parsed) && parsed.length > 0) {
            setTarimasList(parsed);
            // Find first incomplete
            const firstIncomplete = parsed.findIndex((t: TarimaData) => !t.completed);
            setCurrentIndex(firstIncomplete >= 0 ? firstIncomplete : parsed.length - 1);
          }
        } catch (e) {
          console.error("Error loading saved tarimas:", e);
        }
      }
    }
  }, [currentReception?.ocFolio, currentReception?.plannedPallets, useFirestore]);

  // Fallback: if tarimasList is empty but the canonical plan has pallets,
  // populate it so scanned QRs can be matched. This covers edge cases where
  // the load effect above did not run (e.g. currentReception set before first render).
  useEffect(() => {
    if (
      currentReception?.ocFolio &&
      currentReception.plannedPallets?.length &&
      tarimasList.length === 0
    ) {
      setTarimasList(
        (() => {
          const plan = currentReception.plannedPallets ?? [];
          const defaults = receptionCaptureDefaults(plan, {
            lot: currentReception.lote || "",
            expiryDate: currentReception.caducidad || "",
          });
          return plan.map((pallet, index) => ({
            id: pallet.qrIdentifier,
            numero: pallet.palletNumber ?? index + 1,
            total: (currentReception.plannedPallets ?? []).length,
            ocFolio: currentReception.ocFolio,
            fechaRecepcion: currentReception.fechaRecepcion || "",
            producto: pallet.productName,
            productId: pallet.productId ?? null,
            codigo: "",
            caducidad: pallet.expiryDate || defaults.expiryDate,
            cajas: pallet.receivedQuantity ?? pallet.quantity,
            unidadesPorCaja: 1,
            unidad: pallet.unit,
            lote: pallet.lot || defaults.lot,
            observaciones: "",
            proveedor: currentReception.proveedor,
            proveedorLogistico: currentReception.proveedorLogistico,
            completed: pallet.status === "ACTIVE" || pallet.status === "RECEIVED",
          }));
        })(),
      );
      setCurrentIndex(
        getFirstIncompletePalletIndex(
          (currentReception.plannedPallets ?? []) as Array<{ status?: string }>,
        ),
      );
    }
  }, [currentReception?.ocFolio, currentReception?.plannedPallets, tarimasList.length]);

  async function retryReceptionConfirmation() {
    if (!currentReception?.receptionId || !fsServices) return;
    setIsSaving(true);
    setConfirmationError(null);
    try {
      await fsServices.receptions.confirmReception(
        currentReception.receptionId,
        "user",
        `op-${Date.now()}-confirm`,
      );
      onFinish();
    } catch (error) {
      console.error("Reception confirmation retry failed:", error);
      setConfirmationError(
        "No se pudo confirmar; el progreso de tarimas quedó guardado. Reintentá.",
      );
    } finally {
      setIsSaving(false);
    }
  }

  // ============================================
  // QR Scanner Integration (useQrScanner hook)
  // ============================================
  const handleScannedCode = useCallback(
    async (code: string) => {
      if (handlingScanRef.current) return;
      handlingScanRef.current = true;
      const parsed = parseTarimaQR(code);
      if (!parsed) {
        alert(`Código QR inválido: ${code}\nFormato esperado: TQR-24891-001`);
        handlingScanRef.current = false;
        return;
      }

      // Trim whitespace so accidental spaces in the scanned code do not break
      // the match against the planned pallet identifiers.
      const normalizedCode = code.trim();

      // Guard: if tarimasList is empty but the canonical plan has pallets,
      // populate it now so the QR can be matched. This covers timing issues
      // where the load effect hasn't run yet when the operator scans.
      let workingList = tarimasList;
      if (workingList.length === 0 && currentReception?.plannedPallets?.length) {
        const plan = currentReception.plannedPallets ?? [];
        const defaults = receptionCaptureDefaults(plan, {
          lot: currentReception.lote || "",
          expiryDate: currentReception.caducidad || "",
        });
        workingList = plan.map((pallet, index) => ({
          id: pallet.qrIdentifier,
          numero: pallet.palletNumber ?? index + 1,
          total: (currentReception.plannedPallets ?? []).length,
          ocFolio: currentReception.ocFolio,
          fechaRecepcion: currentReception.fechaRecepcion || "",
          producto: pallet.productName,
          productId: pallet.productId ?? null,
          codigo: "",
          caducidad: pallet.expiryDate || defaults.expiryDate,
          cajas: pallet.receivedQuantity ?? pallet.quantity,
          unidadesPorCaja: 1,
          unidad: pallet.unit,
          lote: pallet.lot || defaults.lot,
          observaciones: "",
          proveedor: currentReception.proveedor,
          proveedorLogistico: currentReception.proveedorLogistico,
          completed: pallet.status === "ACTIVE" || pallet.status === "RECEIVED",
        }));
        setTarimasList(workingList);
      }

      const tarimaIndex = workingList.findIndex((pallet) =>
        sameTarimaQr(pallet.id, normalizedCode),
      );
      const tarimaNum = String(parsed.tarimaIndex).padStart(3, "0");

      if (tarimaIndex < 0) {
        alert(`Tarima ${tarimaNum} no existe en esta recepción (total: ${workingList.length})`);
        handlingScanRef.current = false;
        return;
      }

      if (workingList[tarimaIndex].completed) {
        alert(`El código ${tarimaNum} ya está activo y asociado a una tarima.`);
        handlingScanRef.current = false;
        return;
      }

      // The plan owns the identifier: send exactly the one the backend issued,
      // whatever the case the operator typed or the camera decoded. The
      // backend matches the identifier literally, so an uppercased copy of a
      // lowercase identifier would be rejected as "not in this reception".
      const validatedCode = workingList[tarimaIndex].id;
      try {
        if (useFirestore) {
          if (!fsServices || !currentReception?.receptionId) {
            throw qrValidationFailure(
              "La recepción todavía no está disponible para validar el QR.",
            );
          }
          // The scan is validated against the RECEPTION's warehouse. The
          // globally active warehouse is a display concern and can point at
          // another site: the backend rejects that mismatch, and the operator
          // would be told the QR was used. There is no safe fallback here.
          const receptionWarehouseId = currentReception.warehouseId;
          if (!receptionWarehouseId) {
            throw qrValidationFailure("La recepción no tiene almacén asignado.");
          }
          // A callable that never settles must not leave the operator trapped
          // behind an infinite "Validando..." state. Keep the capture screen
          // recoverable and let the operator retry after the connection or
          // function runtime recovers.
          const validation = fsServices.receptions.validatePalletScan(
            currentReception.receptionId,
            validatedCode,
            receptionWarehouseId,
          );
          const timeout = new Promise<never>((_, reject) => {
            window.setTimeout(
              () =>
                reject(
                  qrValidationFailure(
                    "La validación del QR tardó demasiado. Revisá la conexión y reintentá.",
                  ),
                ),
              QR_VALIDATION_TIMEOUT_MS,
            );
          });
          const validated = await Promise.race([validation, timeout]);
          // If we populated workingList from plannedPallets (because
          // tarimasList was empty), use it as the base for the map update.
          setTarimasList((prev) => {
            const base = prev.length > 0 ? prev : workingList;
            return base.map((pallet, index) =>
              index === tarimaIndex
                ? {
                    ...pallet,
                    lote: validated.lot ?? pallet.lote,
                    caducidad: validated.expiryDate ?? pallet.caducidad,
                  }
                : pallet,
            );
          });
        }
        setScannedQrCode(validatedCode);
        setActiveQr(validatedCode);
        setManualPalletId("");
        setCurrentIndex(tarimaIndex);
        stopScanning();
        setCaptureError(null);
      } catch (error) {
        console.error("Reception QR validation failed:", error);
        alert(qrValidationErrorMessage(error));
      } finally {
        handlingScanRef.current = false;
      }
    },
    [
      tarimasList,
      useFirestore,
      fsServices,
      currentReception?.receptionId,
      currentReception?.plannedPallets,
      currentReception?.warehouseId,
      setScannedQrCode,
      setCurrentIndex,
      stopScanning,
      setCaptureError,
    ],
  );

  /**
   * Jump to another pallet of the reception.
   *
   * The detected QR belongs to a single pallet, so it is dropped when the
   * operator moves to a different one: a QR scan must never unlock the
   * activation of a pallet it was not issued for.
   */
  function goToPallet(index: number) {
    const target = tarimasList[index];
    if (!target) return;
    if (activeQr !== target.id) {
      // The scanned QR belongs to a single pallet: dropping it keeps the
      // activation gate bound to the pallet the operator is working on.
      setActiveQr(null);
      setScannedQrCode(null);
    }
    setCurrentIndex(index);
  }

  async function handleManualPalletValidation() {
    const palletId = manualPalletId.trim();
    if (!palletId || isValidatingManualId) return;
    setIsValidatingManualId(true);
    try {
      await handleScannedCode(palletId);
    } finally {
      setIsValidatingManualId(false);
    }
  }

  async function persistCaptureCheckpoint(pallet: TarimaData) {
    if (!useFirestore) return;
    if (!fsServices || !currentReception?.receptionId) {
      setCaptureError("La conexión de recepción todavía no está lista; el avance no se guardó.");
      return;
    }
    try {
      await fsServices.receptions.savePalletCapture(
        currentReception.receptionId,
        pallet.id,
        pallet.lote.trim(),
        pallet.caducidad,
        checkpointOperationId(currentReception.receptionId, pallet.numero),
      );
      setCaptureError(null);
    } catch (error) {
      console.error("Pallet capture checkpoint failed:", error);
      setCaptureError(
        "No se pudo guardar el avance de esta tarima. Revisá la conexión y reintentá.",
      );
    }
  }

  async function handleSaveTarima() {
    if (!currentTarima) return;
    if (useFirestore && activeQr !== currentTarima.id) {
      alert("Escaneá el QR de esta tarima antes de activar su registro.");
      return;
    }

    if (
      !Number.isInteger(currentTarima.cajas) ||
      currentTarima.cajas < 1 ||
      currentTarima.cajas > 100000
    ) {
      alert("Ingresá una cantidad válida de cajas para esta tarima.");
      return;
    }

    // Validar campos requeridos
    const lotToSave = currentTarima.lote.trim() || autoLote.trim();
    const expiryToSave = currentTarima.caducidad || autoCaducidad;
    if (!lotToSave) {
      alert("El lote es obligatorio");
      return;
    }
    if (!expiryToSave.trim()) {
      alert("La fecha de caducidad es obligatoria");
      return;
    }

    // Save to localStorage first (atomic pattern)
    setIsSaving(true);
    setCaptureError(null);

    try {
      // Update tarima with lote/caducidad
      const updatedTarima: TarimaData = {
        ...currentTarima,
        lote: lotToSave,
        caducidad: expiryToSave,
        completed: true,
      };

      setTarimasList((prev) =>
        prev.map((pallet, index) => (index === currentIndex ? updatedTarima : pallet)),
      );

      // ── Inventory ownership ────────────────────────────────────────────────
      // The backend owns the inventory movement exactly when it owns the
      // capture write: `createPalletsForReception` commits the RECEIPT
      // movement, the lot projection and the pallet document in ONE Firestore
      // transaction. The inventory ledger is the SUM of its movements, so a
      // SECOND movement written by the client would count the same physical
      // boxes twice: the stock would read 12 boxes while the lot projection
      // (written by the same backend transaction) reads 6.
      // When the backend owns the write, the client only refreshes its cache
      // from the ledger. The client-side increase stays for the local-only
      // path, where no backend wrote anything and the client owns the stock.
      // The ownership is resolved ONCE, so the persist block and the inventory
      // block can never disagree about who writes the movement.
      const backendCapture =
        useFirestore && fsServices && currentReception?.receptionId
          ? {
              services: fsServices,
              reception: currentReception,
              receptionId: currentReception.receptionId,
            }
          : null;

      // Persist to Firestore
      if (backendCapture) {
        const { services, reception, receptionId } = backendCapture;
        const operationId = checkpointOperationId(receptionId, currentTarima.numero);
        await services.receptions.savePalletCapture(
          receptionId,
          currentTarima.id,
          lotToSave,
          expiryToSave,
          operationId,
        );

        // The client must not write plannedPallets after a checkpoint: it races
        // with the server-owned capture state and is rejected for legacy docs by
        // Firestore Rules. Activate the validated checkpoint through the callable
        // that atomically updates the plan, pallet, inventory movement and lot.
        if (!profile?.userId || !currentTarima.productId || !reception.warehouseId) {
          throw new Error(
            "No se pudo identificar la tarima, el usuario o el almacén de la recepción.",
          );
        }
        await services.pallets.createPalletsForReception(
          receptionId,
          [
            {
              warehouseId: reception.warehouseId,
              productId: currentTarima.productId,
              qrIdentifier: currentTarima.id,
              quantity: currentTarima.cajas,
              unit: currentTarima.unidad,
              lot: lotToSave,
              expiryDate: new Date(`${expiryToSave}T00:00:00.000Z`),
              status: "CREATED",
              // New required fields for PalletDoc lineage
              palletKind: "STANDARD",
              createdFrom: "RECEPTION",
              sourcePalletIds: [],
              originProcessId: receptionId,
            },
          ],
          profile.userId,
          `${operationId}-activate`,
        );
        const updatedPlannedPallets = (reception.plannedPallets ?? []).map((pallet) =>
          pallet.qrIdentifier === currentTarima.id
            ? {
                ...pallet,
                status: "RECEIVED" as const,
                activated: true,
                receivedQuantity: currentTarima.cajas,
                lot: lotToSave,
                expiryDate: expiryToSave,
              }
            : pallet,
        );
        setCurrentReception({ ...reception, plannedPallets: updatedPlannedPallets });
      } else if (currentReception) {
        const updatedPlannedPallets = (currentReception.plannedPallets ?? []).map((pallet) =>
          pallet.qrIdentifier === currentTarima.id
            ? {
                ...pallet,
                status: "RECEIVED" as const,
                activated: true,
                receivedQuantity: currentTarima.cajas,
                lot: lotToSave,
                expiryDate: expiryToSave,
              }
            : pallet,
        );
        setCurrentReception({ ...currentReception, plannedPallets: updatedPlannedPallets });
      }

      // Update inventory. The stock belongs to the RECEPTION's warehouse: the
      // globally active warehouse can point at another site, and adding the
      // stock there would corrupt the inventory of both warehouses.
      const receptionWarehouseId = currentReception?.warehouseId;
      if (currentReception?.productos) {
        const producto = currentReception.productos.find(
          (p) => p.nombre === currentTarima.producto,
        );
        if (producto?.productId) {
          if (receptionWarehouseId) {
            if (backendCapture) {
              // The backend already committed the RECEIPT movement, so the
              // client must NOT write another one: the ledger is a sum and a
              // second movement would double count the stock. The cache is
              // stale instead, so it is re-read from the ledger.
              await refreshInventarioAlmacen(receptionWarehouseId);
            } else {
              // Local-only path: no backend wrote anything, so the client
              // owns the stock and must record it. Fire-and-forget, as before.
              onAumentarInventario(receptionWarehouseId, [
                { productoId: producto.productId, cajas: currentTarima.cajas },
              ]);
            }
          } else {
            setCaptureError(
              "No se pudo actualizar el inventario: la recepción no tiene almacén asignado.",
            );
          }
        }
      }

      // Move to next or complete
      if (isLastTarima) {
        // The phase machine only accepts "pallets" -> "finalDocument" -> "completed".
        // Transition to finalDocument so the user captures the signed document,
        // then RecepcionCompletada will handle the actual confirmation.
        transition("finalDocument");
        onFinish(); // default: navigate to "captura-documento-final"
      } else {
        // Apply the persisted first capture as the default for every remaining
        // pallet. Per-pallet values are never overwritten, so an operator can
        // still correct a genuinely different lot or expiry date.
        setTarimasList((prev) =>
          applyReceptionCaptureDefaults(prev, {
            lot: lotToSave,
            expiryDate: expiryToSave,
          }),
        );

        // Keep the "QR Detectado" banner visible for a beat after advancing,
        // then auto-clear it (pre-refactor 1500ms behavior). Only clear if the
        // operator has not already validated the next pallet.
        const validatedQr = currentTarima.id;
        if (overlayClearTimerRef.current !== null) {
          window.clearTimeout(overlayClearTimerRef.current);
        }
        overlayClearTimerRef.current = window.setTimeout(() => {
          setActiveQr((prev) => (prev === validatedQr ? null : prev));
        }, 1500);
        setCurrentIndex((prev) => prev + 1);
        setScannedQrCode(null);
      }
    } catch (error) {
      console.error("Save tarima failed:", error);
      setCaptureError("No se pudo guardar la tarima. Reintentá.");
    } finally {
      setIsSaving(false);
    }
  }

  // Auto-fill lote/caducidad from previous tarima
  const autoLote = tarimasList[currentIndex]?.lote || "";
  const autoCaducidad = tarimasList[currentIndex]?.caducidad || "";

  // ============================================
  // Derived state for render
  // ============================================
  const currentTarima = tarimasList[currentIndex];
  const isLastTarima = currentIndex >= tarimasList.length - 1;
  const completedCount = tarimasList.filter((t) => t.completed).length;
  // SAFETY NET: every planned pallet is already captured, so the capture
  // screen has nothing left to do. Without this the screen is a dead end:
  // "Guardar y siguiente" is disabled and no other action exists.
  const everyPalletCompleted = tarimasList.length > 0 && tarimasList.every((t) => t.completed);

  function finishCapture() {
    // The phase machine only accepts "pallets" -> "finalDocument" ->
    // "completed".
    transition("finalDocument");
    transition("completed");
    onFinish();
  }

  // ============================================
  // Render
  // ============================================
  if (!currentReception) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50">
        <div className="text-center p-8">
          <h2 className="text-xl font-semibold text-gray-900 mb-2">Sin recepción activa</h2>
          <p className="text-gray-600">Iniciá una nueva recepción desde el inicio.</p>
          <button
            onClick={onBack}
            className="mt-4 px-6 py-2 bg-[#16343f] text-white rounded-lg hover:bg-[#1e4456] transition-colors"
          >
            Volver al inicio
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-50 pb-24">
      {/* Progress indicator */}
      <div className="sticky top-16 z-20 bg-white border-b border-gray-200 px-4 py-3">
        <div className="max-w-4xl mx-auto">
          <div className="flex items-center justify-between mb-2">
            <span className="text-sm font-medium text-gray-600">
              {currentReception.ocFolio} · {currentReception.proveedor}
            </span>
            <span className="text-sm font-medium text-gray-900">
              Tarima {currentIndex + 1} de {tarimasList.length}
            </span>
          </div>
          <div className="h-2 bg-gray-200 rounded-full overflow-hidden">
            <div
              className="h-full bg-[#16343f] transition-all duration-300"
              style={{
                width: `${((currentIndex + (currentTarima?.completed ? 1 : 0)) / tarimasList.length) * 100}%`,
              }}
            />
          </div>
          <div className="flex justify-between text-xs text-gray-500 mt-1">
            <span>0%</span>
            <span>
              {completedCount}/{tarimasList.length}
            </span>
            <span>100%</span>
          </div>
        </div>
      </div>

      {/* Current Tarima Card */}
      <div className="max-w-4xl mx-auto px-4 py-4">
        <Panel className="mb-4">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-lg font-semibold text-gray-900">{currentTarima.producto}</h3>
            <span
              className={`px-3 py-1 rounded-full text-sm font-medium ${
                currentTarima.completed
                  ? "bg-green-100 text-green-800"
                  : "bg-amber-100 text-amber-800"
              }`}
            >
              {currentTarima.completed ? "Completada" : "Pendiente"}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-3 text-sm">
            <div>
              <p className="text-gray-500">Código QR</p>
              <p className="font-mono text-gray-900">{currentTarima.id}</p>
            </div>
            <div>
              <p className="text-gray-500">Cajas</p>
              <p className="font-semibold text-gray-900">{currentTarima.cajas}</p>
            </div>
            <div>
              <p className="text-gray-500">Unidad</p>
              <p className="text-gray-900">{currentTarima.unidad}</p>
            </div>
            <div>
              <p className="text-gray-500">Proveedor</p>
              <p className="text-gray-900">{currentTarima.proveedor}</p>
            </div>
          </div>
        </Panel>

        {/* QR Scanner */}
        <Panel className="mb-4">
          <p className="mb-3 text-sm text-gray-600">
            {currentTarima
              ? `ID: ${currentTarima.id} · ${currentTarima.producto}`
              : "Preparando..."}
          </p>
          <div className="relative aspect-video bg-gray-100 rounded-xl overflow-hidden">
            <video ref={qrReaderRef} className="w-full h-full object-cover" playsInline muted />
            {scanError && (
              <div className="absolute inset-0 flex items-center justify-center bg-red-50 p-4">
                <div className="text-center">
                  <p className="text-red-700 mb-2">{scanError}</p>
                  <button
                    onClick={() => {
                      clearScannerError();
                      startScanning(handleScannedCode);
                    }}
                    className="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 transition-colors"
                  >
                    Reintentar
                  </button>
                </div>
              </div>
            )}
            {!isScanning && !scanError && (
              <div className="absolute inset-0 flex items-center justify-center bg-black/50">
                <button
                  onClick={() => startScanning(handleScannedCode)}
                  className="px-6 py-3 bg-white rounded-xl shadow-lg text-gray-900 font-medium hover:bg-gray-100 transition-colors"
                >
                  Activar cámara
                </button>
              </div>
            )}
          </div>
          {activeQr && !currentTarima.completed && (
            <div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-green-200 bg-green-50 p-3">
              <span className="font-medium text-green-800">✓ QR Detectado</span>
              <span className="font-mono text-sm text-green-700">{activeQr}</span>
            </div>
          )}
        </Panel>

        {/* Manual Input */}
        <Panel className="mb-4">
          <label
            htmlFor="manual-pallet-id"
            className="mb-3 block text-sm font-medium text-gray-700"
          >
            Ingresar ID de tarima manualmente
          </label>
          <div className="flex gap-2">
            <input
              id="manual-pallet-id"
              type="text"
              value={manualPalletId}
              // The identifier is kept verbatim: the backend issued it with a
              // lowercase suffix, so rewriting its case breaks the match.
              onChange={(e) => setManualPalletId(e.target.value)}
              placeholder="TQR-24891-001"
              className="flex-1 px-4 py-3 border border-gray-300 rounded-lg text-lg font-mono focus:ring-2 focus:ring-[#16343f] focus:border-transparent"
              disabled={isValidatingManualId}
            />
            <button
              onClick={handleManualPalletValidation}
              disabled={isValidatingManualId || !manualPalletId.trim()}
              className="px-6 py-3 bg-[#16343f] text-white rounded-lg hover:bg-[#1e4456] disabled:opacity-50 transition-colors font-medium"
            >
              {isValidatingManualId ? "Validando..." : "Validar ID"}
            </button>
          </div>
        </Panel>

        {/* Lote & Caducidad */}
        <Panel className="mb-4">
          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2">
              <label htmlFor="captura-tarima-cajas" className="block text-sm text-gray-500 mb-1">
                Cajas recibidas *
              </label>
              <input
                id="captura-tarima-cajas"
                type="number"
                min={1}
                max={100000}
                step={1}
                value={currentTarima.cajas}
                onChange={(e) => {
                  const value = e.target.value === "" ? 0 : Number(e.target.value);
                  setTarimasList((prev) =>
                    prev.map((pallet, index) =>
                      index === currentIndex ? { ...pallet, cajas: value } : pallet,
                    ),
                  );
                }}
                className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-[#16343f] focus:border-transparent"
                inputMode="numeric"
              />
              <p className="mt-1 text-xs text-gray-500">
                Registrá las cajas reales de esta tarima. Al cerrar se compararán con las cajas
                programadas y se solicitará confirmación si hay una diferencia.
              </p>
            </div>
            <div>
              <label htmlFor="captura-tarima-lote" className="block text-sm text-gray-500 mb-1">
                Lote *
              </label>
              <input
                id="captura-tarima-lote"
                type="text"
                value={currentTarima.lote}
                onChange={(e) =>
                  setTarimasList((prev) =>
                    prev.map((p, i) => (i === currentIndex ? { ...p, lote: e.target.value } : p)),
                  )
                }
                placeholder="LT-2026-001"
                className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-[#16343f] focus:border-transparent"
                autoComplete="off"
              />
            </div>
            <div>
              <label
                htmlFor="captura-tarima-caducidad"
                className="block text-sm text-gray-500 mb-1"
              >
                Caducidad *
              </label>
              <input
                id="captura-tarima-caducidad"
                type="date"
                value={currentTarima.caducidad}
                onChange={(e) =>
                  setTarimasList((prev) =>
                    prev.map((p, i) =>
                      i === currentIndex ? { ...p, caducidad: e.target.value } : p,
                    ),
                  )
                }
                className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-[#16343f] focus:border-transparent"
              />
            </div>
            <div className="col-span-2">
              <label
                htmlFor="captura-tarima-observaciones"
                className="block text-sm text-gray-500 mb-1"
              >
                Observaciones
              </label>
              <textarea
                id="captura-tarima-observaciones"
                value={currentTarima.observaciones}
                onChange={(e) =>
                  setTarimasList((prev) =>
                    prev.map((p, i) =>
                      i === currentIndex ? { ...p, observaciones: e.target.value } : p,
                    ),
                  )
                }
                rows={2}
                className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-[#16343f] focus:border-transparent"
                placeholder="Observaciones opcionales..."
              />
            </div>
          </div>
        </Panel>

        {/* Admin: Extra Tarima */}
        {canAddExtraTarima && (
          <Panel className="mb-4 border-amber-200 bg-amber-50">
            <div className="flex items-center justify-between">
              <div>
                <p className="font-medium text-amber-900">¿Necesitás una tarima extra?</p>
                <p className="text-sm text-amber-700">
                  Solo para administradores (clave: 01603485)
                </p>
              </div>
              <button
                onClick={() => setShowAdminModal(true)}
                className="px-4 py-2 border border-amber-400 text-amber-800 rounded-lg hover:bg-amber-100 transition-colors"
              >
                Agregar tarima
              </button>
            </div>
          </Panel>
        )}

        {/* Error Display */}
        {captureError && (
          <div
            className="mb-4 p-3 bg-red-50 border border-red-200 rounded-lg text-red-700 text-sm"
            role="alert"
          >
            {captureError}
          </div>
        )}
        {confirmationError && (
          <div
            className="mb-4 p-3 bg-red-50 border border-red-200 rounded-lg text-red-700 text-sm"
            role="alert"
          >
            {confirmationError}
            <button
              onClick={retryReceptionConfirmation}
              className="ml-3 px-3 py-1 bg-red-600 text-white text-xs rounded hover:bg-red-700 transition-colors"
            >
              Reintentar confirmación
            </button>
          </div>
        )}

        {/* Quick navigation between pallets */}
        <div className="flex flex-wrap items-center justify-center gap-2 pt-4 border-t border-gray-200">
          {tarimasList.map((pallet, index) => (
            <button
              key={pallet.id}
              type="button"
              onClick={() => goToPallet(index)}
              title={`Tarima ${index + 1}${pallet.completed ? " ✓" : ""}`}
              className={`min-w-9 h-9 px-2 rounded-lg border text-sm font-medium transition-colors ${
                index === currentIndex
                  ? "bg-[#16343f] text-white border-[#16343f]"
                  : pallet.completed
                    ? "bg-green-50 text-green-700 border-green-200"
                    : "bg-white text-gray-600 border-gray-300 hover:bg-gray-50"
              }`}
            >
              {index + 1}
            </button>
          ))}
        </div>

        {/* Navigation */}
        <div className="flex gap-3 pt-4 border-t border-gray-200">
          <button
            onClick={handleSaveTarima}
            disabled={isSaving || !currentTarima || currentTarima.completed}
            className="flex-1 py-3 px-4 bg-[#16343f] text-white rounded-lg hover:bg-[#1e4456] disabled:opacity-60 transition-colors font-medium"
          >
            {isSaving
              ? "Guardando..."
              : currentTarima?.completed
                ? "Re-guardar"
                : "Guardar y siguiente →"}
          </button>
          <button
            onClick={onBack}
            className="flex-1 py-3 px-4 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors font-medium"
          >
            Cancelar
          </button>
          {currentTarima.completed && !isLastTarima && (
            <button
              onClick={() => {
                setScannedQrCode(null);
                setCurrentIndex((prev) => prev + 1);
              }}
              className="flex-1 py-3 px-4 bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 transition-colors font-medium"
            >
              Siguiente tarima
            </button>
          )}
        </div>

        {everyPalletCompleted && (
          <button
            type="button"
            onClick={finishCapture}
            className="w-full py-3 px-4 bg-[#f2b84b] border border-[#f2b84b] text-[#16343f] rounded-lg hover:bg-[#e0a842] transition-colors font-medium"
          >
            Continuar a confirmar recepción
          </button>
        )}
      </div>

      {/* Admin Modal */}
      {showAdminModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white rounded-2xl p-6 w-full max-w-md">
            <h3 className="text-lg font-semibold text-gray-900 mb-4">
              Agregar tarima extra (Admin)
            </h3>
            <input
              type="password"
              placeholder="Clave de administrador"
              className="w-full px-4 py-3 border border-gray-300 rounded-lg mb-4 focus:ring-2 focus:ring-[#16343f] focus:border-transparent"
              onKeyDown={(e) => {
                if (e.key === "Enter" && e.currentTarget.value === "01603485") {
                  // Add extra tarima logic here
                  setShowAdminModal(false);
                }
              }}
            />
            <div className="flex gap-3">
              <button
                onClick={() => setShowAdminModal(false)}
                className="flex-1 py-3 px-4 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors"
              >
                Cancelar
              </button>
              <button className="flex-1 py-3 px-4 bg-[#16343f] text-white rounded-lg hover:bg-[#1e4456] transition-colors">
                Confirmar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
