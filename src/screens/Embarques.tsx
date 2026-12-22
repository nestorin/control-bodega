import { useState, useRef, useEffect, useMemo } from "react";
import type { Producto as CatalogoProducto, Proveedor } from "./Configuracion";
import { useOcr } from "../hooks/useOcr";
import { isFeatureEnabled } from "@/config/featureFlags";
import { db, storage } from "@/lib/firebase";
import { createFirestoreServices } from "@/services/firestore";
import { useAuthorization, isPermissionDenied } from "@/hooks/useAuthorization";
import type { PalletDoc, ShipmentDoc, ShipmentLine } from "@/services/firestore/types";
import { ImprimirEtiquetas } from "@/components/ImprimirEtiquetas";
import { ScannerTarimas } from "@/components/ScannerTarimas";
import { planificarEmbarque } from "@/services/embarques";
import { httpsCallable, getFunctions } from "firebase/functions";
import { getStockDisponible } from "@/services/inventario";
import type { DocumentoCargado } from "@/types/documento";
import { getWarehouseName } from "@/config/warehouses";
import { WarehouseSelector } from "@/components/inventario/WarehouseSelector";
import { useWarehouseScope } from "@/hooks/useWarehouseScope";
import { useWorkingWarehouseSelection } from "@/hooks/useWorkingWarehouseSelection";
import { useOptionalCatalogosContext } from "@/context/CatalogosContext";
import { mergeById } from "@/utils/mergeById";
import { buildUpcomingExpiryAlert } from "@/services/expiryAlerts";
import { mergeCanonicalConversions, type EmbarqueConversion } from "@/services/conversiones";
import { normalizeShipmentProducts } from "@/services/domain/shipmentProductSelection";
import {
  normalizeShipmentUnit,
  toDeclaredPalletCount,
  toShipmentLines,
} from "@/services/domain/shipmentLineSerialization";
import { useQrScanner } from "@/hooks/useQrScanner";
import { Panel } from "@/components/ui";
import {
  isPdfFile,
  shipmentEvidenceAcceptAttribute,
  SHIPMENT_EVIDENCE_PHOTO_ACCEPT,
  uploadShipmentEvidence,
  type ShipmentEvidenceFileSlot,
} from "@/services/shipmentEvidence";
import { sameTarimaQr } from "@/types/qrcode";

// ─── Types ────────────────────────────────────────────────────────────────────

const ORG_ID = "org_exepa_001";
const SHIPMENT_PALLET_LOOKUP_TIMEOUT_MS = 15_000;

type EmbarqueStatus = "programado" | "en-proceso" | "completado";
type Paso = 1 | 2 | 3;
type Unidad = "cajas" | "piezas";

interface Producto {
  id: string;
  productId?: string;
  nombre: string;
  cantidad: number;
  unidad: Unidad;
  precioUnitario: number;
  piezasPorCaja: string;
  cajasPorTarima: string;
  tarimasDeclaradas: number;
  /** The canonical requested box quantity for this line. */
  requestedBoxes?: number;
}

interface TarimaEscaneada {
  id: string;
  productoId?: string;
  productoNombre: string;
  timestamp: string;
  cajas?: number;
}

interface Evidencia {
  loadedTrailer: string[];
  trailerBox: string;
  carrier: string;
  internalSeal: string;
  externalSeal: string;
  signedDocument: string;
  invoice: string;
}

interface Embarque {
  id: string;
  folio: string;
  cliente: string;
  bodega: string;
  /**
   * DOCUMENT OWNERSHIP: the warehouse this shipment belongs to. It is fixed
   * at creation and every later write follows the document, never the
   * screen selector.
   */
  warehouseId?: string;
  productos: Producto[];
  tarimasEscaneadas: TarimaEscaneada[];
  evidencePhotos: Partial<Evidencia>;
  status: EmbarqueStatus;
  paso: Paso;
  fechaCreacion: string;
  fechaProgramada?: string;
  prefilledPalletQr?: string;
}

interface ShipmentPalletPrefill {
  qrIdentifier: string;
  productId: string;
  productName?: string;
  quantity: number;
  unit: string;
  warehouseId: string;
}

// Firestore-compatible types for dual-write
interface FirestoreShipment {
  id: string;
  folio: string;
  cliente: string;
  bodega: string;
  warehouseId?: string;
  lines: ShipmentLine[];
  tarimasEscaneadas: TarimaEscaneada[];
  evidencePhotos?: Partial<Evidencia>;
  /** Legacy evidence field, still readable on documents written before `evidencePhotos`. */
  evidencia?: Partial<Evidencia>;
  status: ShipmentDoc["status"];
  paso: Paso;
  fechaCreacion: string;
  fechaProgramada?: string;
}

// ─── Mock history ─────────────────────────────────────────────────────────────

const EMBARQUES_INICIALES: Embarque[] = [
  {
    id: "EMB-001",
    folio: "FAC-2024-0891",
    cliente: "Súper Ahorro S.A. de C.V.",
    bodega: "Tehuacan-1",
    productos: [
      {
        id: "p1",
        nombre: "Coca Cola regular 235ml",
        cantidad: 240,
        unidad: "cajas",
        precioUnitario: 185,
        piezasPorCaja: "24",
        cajasPorTarima: "60",
        tarimasDeclaradas: 4,
      },
      {
        id: "p2",
        nombre: "Agua mineral 355ml c/24",
        cantidad: 120,
        unidad: "cajas",
        precioUnitario: 95,
        piezasPorCaja: "24",
        cajasPorTarima: "60",
        tarimasDeclaradas: 2,
      },
    ],
    tarimasEscaneadas: [
      {
        id: "TAR-0021",
        productoNombre: "Coca Cola regular 235ml",
        timestamp: "09:14",
      },
      {
        id: "TAR-0022",
        productoNombre: "Coca Cola regular 235ml",
        timestamp: "09:17",
      },
      {
        id: "TAR-0031",
        productoNombre: "Agua mineral 355ml c/24",
        timestamp: "09:22",
      },
    ],
    evidencePhotos: { carrier: "Roberto Méndez" },
    status: "completado",
    paso: 3,
    fechaCreacion: "2026-09-20",
  },
  {
    id: "EMB-002",
    folio: "FAC-2024-0912",
    cliente: "Distribuidora Del Valle",
    bodega: "Tehuacan-1",
    productos: [
      {
        id: "p1",
        nombre: "Pepsi 3 lts",
        cantidad: 60,
        unidad: "cajas",
        precioUnitario: 210,
        piezasPorCaja: "6",
        cajasPorTarima: "40",
        tarimasDeclaradas: 2,
      },
    ],
    tarimasEscaneadas: [{ id: "TAR-0041", productoNombre: "Pepsi 3 lts", timestamp: "14:05" }],
    evidencePhotos: {},
    status: "en-proceso",
    paso: 2,
    fechaCreacion: "2026-09-26",
  },
  {
    id: "EMB-003",
    folio: "FAC-2024-0930",
    cliente: "Tiendas Oriente",
    bodega: "Tehuacan-1",
    productos: [
      {
        id: "p1",
        nombre: "Lechera 375grs c/48",
        cantidad: 144,
        unidad: "cajas",
        precioUnitario: 320,
        piezasPorCaja: "48",
        cajasPorTarima: "72",
        tarimasDeclaradas: 2,
      },
    ],
    tarimasEscaneadas: [],
    evidencePhotos: {},
    status: "programado",
    paso: 1,
    fechaCreacion: "2026-09-27",
    fechaProgramada: "2026-09-29",
  },
];

/**
 * Indexes of the lines that do not declare a POSITIVE integer pallet count.
 *
 * A shipment can only be completed when every line declares its count: the
 * backend compares `quantity` literally and rejects anything outside that
 * range, so the screen refuses the completion instead of letting the
 * operator reach a rejection they cannot act on.
 */
function linesWithoutDeclaredCount(productos: Producto[]): number[] {
  return productos
    .map((product, index) => ({ product, index }))
    .filter(
      ({ product }) =>
        !Number.isInteger(product.tarimasDeclaradas) || product.tarimasDeclaradas < 1,
    )
    .map(({ index }) => index);
}

/**
 * The reason a close attempt failed, in the language the operator reads.
 *
 * The backend rejection is the actionable part ("Shipment evidence is
 * incomplete"), so it is kept verbatim: the sentence only frames it. The
 * Firebase envelope ("FirebaseError: [code=failed-precondition] ...") is
 * noise for the operator, so it is removed.
 */
function shipmentCloseErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const reason = raw
    .replace(/^FirebaseError:\s*/i, "")
    .replace(/^\[code=[^\]]+\]\s*/, "")
    .replace(/\.\s*$/, "")
    .trim();
  return `No se pudo cerrar el embarque: ${reason || "el motivo no fue informado"}. Intentá de nuevo.`;
}

// Convert Firestore ShipmentDoc to local Embarque
function fromFirestoreShipment(
  fs: FirestoreShipment,
  catalogoProductos: CatalogoProducto[],
  catalogoAlmacenes: ReadonlyArray<{ id: string; nombre: string }> = [],
): Embarque {
  // Map productId back to product names from catalog
  const productos = fs.lines.map((line) => {
    const cat = catalogoProductos.find((c) => c.id === line.productId);
    // The stored count may be a string ("1"); it is read as a NUMBER here.
    const declaredCount = toDeclaredPalletCount(line.quantity);
    return {
      id: line.productId,
      productId: line.productId,
      nombre: cat?.nombre || line.productId,
      // Legacy documents have no commercial quantity: the declared pallet
      // count is the only quantity they carry.
      cantidad: typeof line.cantidad === "number" ? line.cantidad : declaredCount,
      unidad: normalizeShipmentUnit(line.unit),
      precioUnitario: typeof line.precioUnitario === "number" ? line.precioUnitario : 0,
      piezasPorCaja: "",
      cajasPorTarima: "",
      tarimasDeclaradas: declaredCount,
      // Legacy documents may not have requestedBoxes; if missing, it stays undefined
      // and the backend will reject completion with a recoverable error.
      requestedBoxes: typeof line.requestedBoxes === "number" ? line.requestedBoxes : undefined,
    };
  });
  const scannedProductIds = new Map(
    fs.lines.flatMap((line) =>
      line.palletsScanned.map((palletId) => [palletId, line.productId] as const),
    ),
  );
  const tarimasEscaneadas = fs.tarimasEscaneadas.map((pallet) => ({
    ...pallet,
    productoId: pallet.productoId ?? scannedProductIds.get(pallet.id),
  }));

  const statusMap: Record<ShipmentDoc["status"], EmbarqueStatus> = {
    PROGRAMMED: "programado",
    IN_PROGRESS: "en-proceso",
    COMPLETED: "completado",
    CANCELLED: "completado", // Treat cancelled as completed for UI
  };

  // DOCUMENT OWNERSHIP: the shipment keeps the warehouse it was created in.
  // The display name is derived from the catalog, so it can never diverge
  // from the id the document actually owns.
  const warehouseId = fs.warehouseId;
  const catalogWarehouse = warehouseId
    ? catalogoAlmacenes.find((almacen) => almacen.id === warehouseId)
    : undefined;

  return {
    id: fs.id,
    folio: fs.folio,
    cliente: fs.cliente,
    bodega: catalogWarehouse?.nombre ?? fs.bodega,
    warehouseId,
    productos,
    tarimasEscaneadas,
    // Compat: documents written before `evidencePhotos` carried `evidencia`.
    evidencePhotos: fs.evidencePhotos ?? fs.evidencia ?? {},
    status: statusMap[fs.status] || "programado",
    paso: fs.paso,
    fechaCreacion: fs.fechaCreacion,
    fechaProgramada: fs.fechaProgramada,
  };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function newProducto(): Producto {
  return {
    id: `p-${Date.now()}`,
    productId: undefined,
    nombre: "",
    cantidad: 0,
    unidad: "cajas",
    precioUnitario: 0,
    piezasPorCaja: "",
    cajasPorTarima: "",
    tarimasDeclaradas: 0,
  };
}

function calcTotal(p: Producto) {
  return p.cantidad * p.precioUnitario;
}

function calcTarimasAuto(p: Producto, conversiones: EmbarqueConversion[]): number | null {
  const conv = conversiones.find(
    (c) => c.producto.trim().toLocaleLowerCase() === p.nombre.trim().toLocaleLowerCase(),
  );
  const pxc = conv ? conv.piezasPorCaja : parseFloat(p.piezasPorCaja);
  const cxt = conv ? conv.cajasPorTarima : parseFloat(p.cajasPorTarima);
  if (!pxc || !cxt || pxc <= 0 || cxt <= 0) return null;
  if (p.unidad === "cajas") return Math.ceil(p.cantidad / cxt);
  return Math.ceil(p.cantidad / pxc / cxt);
}

function calcCajasAuto(p: Producto, conversiones: EmbarqueConversion[]): number | null {
  const conv = conversiones.find(
    (c) => c.producto.trim().toLocaleLowerCase() === p.nombre.trim().toLocaleLowerCase(),
  );
  const pxc = conv ? conv.piezasPorCaja : parseFloat(p.piezasPorCaja);
  const cxt = conv ? conv.cajasPorTarima : parseFloat(p.cajasPorTarima);
  if (!pxc || !cxt || pxc <= 0 || cxt <= 0) return null;
  if (p.unidad === "cajas") return p.tarimasDeclaradas * cxt;
  return p.tarimasDeclaradas * cxt * pxc;
}

function totalTarimas(productos: Producto[]) {
  return productos.reduce((s, p) => s + p.tarimasDeclaradas, 0);
}

function allocateScannedPalletIds(productos: Producto[], pallets: TarimaEscaneada[]): string[][] {
  const assigned = productos.map(() => [] as string[]);
  for (const pallet of pallets) {
    if (!pallet.productoId) continue;
    const lineIndex = productos.findIndex(
      (product, index) =>
        (product.productId ?? product.id) === pallet.productoId &&
        assigned[index].length < product.tarimasDeclaradas,
    );
    if (lineIndex >= 0) assigned[lineIndex].push(pallet.id);
  }
  return assigned;
}

function nextAvailableProductLine(
  productos: Producto[],
  pallets: TarimaEscaneada[],
  productId: string,
): Producto | undefined {
  const allocated = allocateScannedPalletIds(productos, pallets);
  const index = productos.findIndex(
    (product, lineIndex) =>
      (product.productId ?? product.id) === productId &&
      allocated[lineIndex].length < product.tarimasDeclaradas,
  );
  return index < 0 ? undefined : productos[index];
}

function firstAvailableProductLine(
  productos: Producto[],
  pallets: TarimaEscaneada[],
): Producto | undefined {
  const allocated = allocateScannedPalletIds(productos, pallets);
  const index = productos.findIndex(
    (product, lineIndex) => allocated[lineIndex].length < product.tarimasDeclaradas,
  );
  return index < 0 ? undefined : productos[index];
}

function statusLabel(s: EmbarqueStatus) {
  return s === "completado" ? "Completado" : s === "en-proceso" ? "En proceso" : "Programado";
}

function statusColor(s: EmbarqueStatus) {
  return s === "completado"
    ? { bg: "#e2f5ec", text: "#16845b" }
    : s === "en-proceso"
      ? { bg: "#fff3cd", text: "#856404" }
      : { bg: "#e8eef6", text: "#3276a8" };
}

/**
 * A shipment is resumable while it has not been completed: a PROGRAMMED
 * shipment (still in preparation) and an IN_PROGRESS shipment (already
 * loading) can both be reopened and worked on.
 */
function isResumable(status: EmbarqueStatus): boolean {
  return status === "programado" || status === "en-proceso";
}

// ─── Components ───────────────────────────────────────────────────────────────

function Pill({ label, s }: { label: string; s: EmbarqueStatus }) {
  const c = statusColor(s);
  return (
    <span
      className="text-[11px] font-bold px-[10px] py-[4px] rounded-full"
      style={{
        background: c.bg,
        color: c.text,
        fontFamily: "'Inter', sans-serif",
      }}
    >
      {label}
    </span>
  );
}

function SectionCard({
  children,
  className = "",
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`bg-white rounded-[20px] shadow-[0px_4px_12px_rgba(22,52,63,0.07)] p-4 md:p-6 ${className}`}
    >
      {children}
    </div>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return (
    <p
      className="text-[11px] font-bold uppercase text-[#607078] mb-1"
      style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
    >
      {children}
    </p>
  );
}

function Input({
  value,
  onChange,
  placeholder,
  type = "text",
  className = "",
  min,
}: {
  value: string | number;
  onChange: (v: string) => void;
  placeholder?: string;
  type?: string;
  className?: string;
  min?: number;
}) {
  return (
    <input
      type={type}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      min={min}
      className={`border border-[#dce4e7] rounded-[10px] px-3 py-2 text-[14px] text-[#172126] w-full outline-none focus:border-[#3276a8] transition-colors bg-white ${className}`}
      style={{ fontFamily: "'Inter', sans-serif" }}
    />
  );
}

function ProductoAutocomplete({
  value,
  onChange,
  catalogo,
}: {
  value: string;
  onChange: (nombre: string, producto?: CatalogoProducto) => void;
  catalogo: CatalogoProducto[];
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState(value);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setQuery(value);
  }, [value]);

  useEffect(() => {
    function handler(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  const activos = catalogo.filter((p) => p.activo);
  const filtered = query.trim()
    ? activos.filter((p) => p.nombre.toLowerCase().includes(query.toLowerCase()))
    : activos;

  function select(p: CatalogoProducto) {
    setQuery(p.nombre);
    setOpen(false);
    onChange(p.nombre, p);
  }

  function handleChange(v: string) {
    setQuery(v);
    onChange(v);
    setOpen(true);
  }

  return (
    <div ref={ref} className="relative">
      <input
        type="text"
        value={query}
        onChange={(e) => handleChange(e.target.value)}
        onFocus={() => setOpen(true)}
        placeholder="Buscar producto del catálogo…"
        className="border border-[#dce4e7] rounded-[10px] px-3 py-2 text-[14px] text-[#172126] w-full outline-none focus:border-[#3276a8] transition-colors bg-white"
        style={{ fontFamily: "'Inter', sans-serif" }}
      />
      {open && filtered.length > 0 && (
        <div className="absolute z-50 top-full left-0 right-0 mt-1 bg-white border border-[#dce4e7] rounded-[12px] shadow-[0px_8px_24px_rgba(22,52,63,0.12)] overflow-hidden max-h-[220px] overflow-y-auto">
          {filtered.map((p) => (
            <button
              key={p.id}
              onMouseDown={() => select(p)}
              className="flex items-center justify-between w-full px-4 py-[10px] hover:bg-[#f4f8fc] transition-colors text-left border-b border-[#f0f4f5] last:border-0"
            >
              <div>
                <p
                  className="text-[13px] font-semibold text-[#172126]"
                  style={{ fontFamily: "'Inter', sans-serif" }}
                >
                  {p.nombre}
                </p>
                <p
                  className="text-[11px] text-[#607078]"
                  style={{ fontFamily: "'Inter', sans-serif" }}
                >
                  {p.sku} · {p.categoria}
                </p>
              </div>
              <span
                className="text-[11px] text-[#607078] capitalize shrink-0 ml-3"
                style={{ fontFamily: "'Inter', sans-serif" }}
              >
                {p.unidad}
              </span>
            </button>
          ))}
        </div>
      )}
      {open && query.trim() && filtered.length === 0 && (
        <div className="absolute z-50 top-full left-0 right-0 mt-1 bg-white border border-[#dce4e7] rounded-[12px] shadow-[0px_8px_24px_rgba(22,52,63,0.12)] px-4 py-3">
          <p className="text-[13px] text-[#607078]" style={{ fontFamily: "'Inter', sans-serif" }}>
            No hay coincidencias en el catálogo.
          </p>
        </div>
      )}
    </div>
  );
}

function TransportistaAutocomplete({
  value,
  onChange,
  onSelect,
  onBlur,
  proveedores,
}: {
  value: string;
  onChange: (v: string) => void;
  /** Fired when the operator picks a registered carrier. */
  onSelect?: (v: string) => void;
  /** Fired when the operator leaves the field with what it holds. */
  onBlur?: (v: string) => void;
  proveedores: Proveedor[];
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState(value);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setQuery(value);
  }, [value]);

  useEffect(() => {
    function handler(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  const logistica = proveedores.filter((p) => p.tipo === "logistica");
  const filtered = query.trim()
    ? logistica.filter(
        (p) =>
          p.nombre.toLowerCase().includes(query.toLowerCase()) ||
          p.contacto.toLowerCase().includes(query.toLowerCase()),
      )
    : logistica;

  function select(p: Proveedor) {
    const display = `${p.contacto} — ${p.nombre}`;
    setQuery(display);
    onChange(display);
    onSelect?.(display);
    setOpen(false);
  }

  return (
    <div ref={ref} className="relative">
      <input
        type="text"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          onChange(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={(e) => onBlur?.(e.target.value)}
        placeholder="Buscar transportista registrado…"
        className="border border-[#dce4e7] rounded-[10px] px-3 py-2 text-[14px] text-[#172126] w-full outline-none focus:border-[#3276a8] transition-colors bg-white"
        style={{ fontFamily: "'Inter', sans-serif" }}
      />
      {open && filtered.length > 0 && (
        <div className="absolute z-50 top-full left-0 right-0 mt-1 bg-white border border-[#dce4e7] rounded-[12px] shadow-[0px_8px_24px_rgba(22,52,63,0.12)] overflow-hidden max-h-[200px] overflow-y-auto">
          {filtered.map((p) => (
            <button
              key={p.id}
              // The default of the button is prevented so the field does NOT
              // lose the focus: a blur would publish the half-typed text
              // right before the selection publishes the chosen carrier.
              onMouseDown={(e) => {
                e.preventDefault();
                select(p);
              }}
              className="flex items-center justify-between w-full px-4 py-[10px] hover:bg-[#f4f8fc] transition-colors text-left border-b border-[#f0f4f5] last:border-0"
            >
              <div>
                <p
                  className="text-[13px] font-semibold text-[#172126]"
                  style={{ fontFamily: "'Inter', sans-serif" }}
                >
                  {p.contacto}
                </p>
                <p
                  className="text-[11px] text-[#607078]"
                  style={{ fontFamily: "'Inter', sans-serif" }}
                >
                  {p.nombre}
                </p>
              </div>
              {p.telefono && (
                <p
                  className="text-[11px] text-[#607078] shrink-0 ml-3"
                  style={{ fontFamily: "'Inter', sans-serif" }}
                >
                  {p.telefono}
                </p>
              )}
            </button>
          ))}
        </div>
      )}
      {open && query.trim() && filtered.length === 0 && (
        <div className="absolute z-50 top-full left-0 right-0 mt-1 bg-white border border-[#dce4e7] rounded-[12px] shadow-[0px_8px_24px_rgba(22,52,63,0.12)] px-4 py-3">
          <p className="text-[13px] text-[#607078]" style={{ fontFamily: "'Inter', sans-serif" }}>
            Sin coincidencias. Agrega transportistas en Configuración → Prov. Logística.
          </p>
        </div>
      )}
    </div>
  );
}

function Btn({
  children,
  onClick,
  variant = "primary",
  small = false,
  disabled = false,
  className = "",
}: {
  children: React.ReactNode;
  onClick?: () => void;
  variant?: "primary" | "secondary" | "danger" | "ghost";
  small?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  const base = `rounded-[10px] font-bold transition-colors cursor-pointer flex items-center gap-2 ${
    small ? "px-3 py-[6px] text-[12px]" : "px-4 py-[10px] text-[13px]"
  }`;
  const styles: Record<string, string> = {
    primary: "bg-[#16343f] text-white hover:bg-[#1e4655]",
    secondary: "bg-white border border-[#dce4e7] text-[#16343f] hover:bg-[#f4f7f8]",
    danger: "bg-[#fdecea] text-[#c0392b] hover:bg-[#fbd5d1] border border-[#f5c6c2]",
    ghost: "bg-transparent text-[#607078] hover:bg-[#f4f7f8]",
  };
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`${base} ${styles[variant]} ${
        disabled ? "opacity-40 cursor-not-allowed" : ""
      } ${className}`}
      style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
    >
      {children}
    </button>
  );
}

// ─── Progress bar ─────────────────────────────────────────────────────────────

function ProgressBar({ paso }: { paso: Paso }) {
  return (
    <div className="flex items-center gap-3 mb-6">
      {([1, 2, 3] as Paso[]).map((n, i) => {
        const done = paso > n;
        const active = paso === n;
        return (
          <div key={n} className="flex items-center gap-3 flex-1">
            <div className="flex items-center gap-2 shrink-0">
              <div
                className="size-7 rounded-full flex items-center justify-center text-[12px] font-bold"
                style={{
                  background: done ? "#16343f" : active ? "#f2b84b" : "#dce4e7",
                  color: done || active ? (done ? "white" : "#16343f") : "#607078",
                  fontFamily: "'Inter', sans-serif",
                }}
              >
                {done ? "✓" : n}
              </div>
              <span
                className="text-[12px] font-semibold hidden sm:block"
                style={{
                  fontFamily: "'Inter', sans-serif",
                  color: active ? "#172126" : "#607078",
                }}
              >
                {n === 1 ? "Preparación" : n === 2 ? "Carga QR" : "Evidencia"}
              </span>
            </div>
            {i < 2 && (
              <div
                className="flex-1 h-[2px]"
                style={{ background: done ? "#16343f" : "#dce4e7" }}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

// ─── Step 1 ───────────────────────────────────────────────────────────────────

export function Paso1({
  embarque,
  onChange,
  onNext,
  catalogoProductos,
  catalogoConversiones,
  conversionSource,
  onInvoiceUpload,
  useFirestore,
  fsServices,
}: {
  embarque: Embarque;
  onChange: (e: Embarque) => void;
  onNext: (updated: Embarque) => void;
  catalogoProductos: CatalogoProducto[];
  catalogoConversiones: EmbarqueConversion[];
  conversionSource: "loading" | "firestore" | "fallback";
  onInvoiceUpload: (file: File) => Promise<void>;
  useFirestore?: boolean;
  fsServices?: any;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const { runOcr, loading, result, error, clear } = useOcr();
  const catalogos = useOptionalCatalogosContext();
  // The evidence upload is mandatory: a failed upload must be visible, or the
  // operator cannot tell why the shipment refuses to advance.
  const [uploadError, setUploadError] = useState<string | null>(null);

  // DOCUMENT OWNERSHIP: the shipment's warehouse is READ-ONLY. Its display
  // name is derived from the catalog entry of the id the document owns, so it
  // can never diverge from the owned warehouse.
  const warehouseName = useMemo(() => {
    const warehouseId = embarque.warehouseId;
    if (!warehouseId) return embarque.bodega ?? "";
    return (
      catalogos?.catalogoAlmacenes.find((almacen) => almacen.id === warehouseId)?.nombre ??
      embarque.bodega ??
      warehouseId
    );
  }, [catalogos, embarque.warehouseId, embarque.bodega]);

  function updateField(field: keyof Embarque, val: string) {
    onChange({ ...embarque, [field]: val });
  }

  function updateProducto(idx: number, field: keyof Producto, val: string | number | undefined) {
    const ps = embarque.productos.map((p, i) => {
      if (i !== idx) return p;
      const updated = { ...p, [field]: val };
      // Reject negative quantities - they are invalid for shipment planning
      if (field === "cantidad" && typeof val === "number" && val < 0) {
        updated.cantidad = 0; // Reset to 0 on invalid input
      }
      // Auto-sync cantidad <-> tarimasDeclaradas when conversion data is available
      if (field === "cantidad" && typeof val === "number" && val >= 0) {
        const tarimasAuto = calcTarimasAuto({ ...updated, cantidad: val }, catalogoConversiones);
        if (tarimasAuto !== null) {
          updated.tarimasDeclaradas = tarimasAuto;
        }
      } else if (field === "tarimasDeclaradas" && typeof val === "number" && val >= 0) {
        const cajasAuto = calcCajasAuto(
          { ...updated, tarimasDeclaradas: val },
          catalogoConversiones,
        );
        if (cajasAuto !== null) {
          updated.cantidad = cajasAuto;
        }
      } else if (field === "unidad") {
        // When unit changes, recalculate both if conversion data exists
        const tarimasAuto = calcTarimasAuto(updated, catalogoConversiones);
        if (tarimasAuto !== null) {
          updated.tarimasDeclaradas = tarimasAuto;
        }
      }
      return updated;
    });
    onChange({ ...embarque, productos: ps });
  }

  function addProducto() {
    onChange({ ...embarque, productos: [...embarque.productos, newProducto()] });
  }

  function removeProducto(idx: number) {
    onChange({
      ...embarque,
      productos: embarque.productos.filter((_, i) => i !== idx),
    });
  }

  const unresolvedProduct =
    normalizeShipmentProducts(embarque.productos, catalogoProductos) === null;
  const canContinue =
    embarque.folio.trim() &&
    embarque.cliente.trim() &&
    embarque.evidencePhotos.invoice &&
    !unresolvedProduct;

  // The operator must know WHAT is missing: a disabled button with no
  // explanation is indistinguishable from a broken screen.
  const missingRequirements: string[] = [];
  if (!embarque.folio.trim()) missingRequirements.push("folio");
  if (!embarque.cliente.trim()) missingRequirements.push("cliente");
  if (!embarque.evidencePhotos.invoice) missingRequirements.push("factura");
  if (unresolvedProduct) missingRequirements.push("producto sin resolver");

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadError(null);
    // The OCR is an AUXILIARY convenience: it extracts the invoice fields,
    // but it must never cancel the mandatory evidence upload. Both run
    // independently and each one reports its own failure.
    const [uploadResult, ocrResult] = await Promise.allSettled([
      onInvoiceUpload(file),
      runOcr(file, "cfdi"),
    ]);
    if (uploadResult.status === "rejected") {
      console.error("Shipment invoice upload failed:", uploadResult.reason);
      // The upload service rejects an invalid file with a message the
      // operator can act on, so the reason is shown instead of a generic
      // apology.
      setUploadError(
        uploadResult.reason instanceof Error
          ? uploadResult.reason.message
          : "No se pudo cargar la factura. Intentá de nuevo.",
      );
    }
    if (ocrResult.status === "rejected") {
      // The OCR hook owns its own error state, which is rendered next to the
      // upload button. The upload already ran, so the evidence is not lost.
      console.error("Shipment invoice OCR failed:", ocrResult.reason);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <ProgressBar paso={1} />

      {/* Invoice upload */}
      <SectionCard>
        <p
          className="font-bold text-[#172126] text-[18px] mb-1"
          style={{ fontFamily: "'Inter', sans-serif", fontWeight: 800 }}
        >
          Cargar factura
        </p>
        <p
          className="text-[#607078] text-[13px] mb-4"
          style={{ fontFamily: "'Inter', sans-serif" }}
        >
          {loading
            ? "Procesando OCR..."
            : result
              ? "OCR completado — revisa los datos"
              : "Sube una factura (JPG/PNG/WebP/PDF) para extraer datos automáticamente"}
        </p>
        {error && (
          <div
            className="bg-[#fce9e7] border border-[#f5c6c2] rounded-[10px] px-3 py-2 mb-3 text-[12px] text-[#c0392b]"
            style={{ fontFamily: "'Inter', sans-serif" }}
          >
            Error: {error}
          </div>
        )}
        {uploadError && (
          <div
            role="alert"
            className="bg-[#fce9e7] border border-[#f5c6c2] rounded-[10px] px-3 py-2 mb-3 text-[12px] text-[#c0392b]"
            style={{ fontFamily: "'Inter', sans-serif" }}
          >
            {uploadError}
          </div>
        )}
        {result && (
          <div
            className="bg-[#e8f2f7] border border-[#b6d4e7] rounded-[10px] px-3 py-2 mb-3 text-[12px] text-[#3276a8]"
            style={{ fontFamily: "'Inter', sans-serif" }}
          >
            <strong>OCR detectado:</strong> {result.parsed.folio || "Sin folio"} · Total:{" "}
            {result.parsed.total || "—"} · RFC: {"—"}
            <button onClick={clear} className="ml-2 underline text-[11px]">
              Limpiar
            </button>
          </div>
        )}
        {embarque.evidencePhotos.invoice && (
          <p className="mb-3 text-xs font-semibold text-[#16845b]">
            Factura almacenada como evidencia del embarque.
          </p>
        )}
        <input
          ref={fileRef}
          type="file"
          accept={shipmentEvidenceAcceptAttribute("invoice")}
          className="hidden"
          onChange={handleFileUpload}
        />
        <button
          onClick={() => fileRef.current?.click()}
          disabled={loading}
          className="flex items-center gap-3 border-2 border-dashed border-[#dce4e7] rounded-[14px] px-5 py-4 w-full hover:border-[#3276a8] hover:bg-[#f4f8fc] transition-colors opacity-75"
        >
          <div className="bg-[#edf4fa] rounded-[10px] p-2">
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#3276a8"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
              <line x1="12" y1="18" x2="12" y2="12" />
              <line x1="9" y1="15" x2="15" y2="15" />
            </svg>
          </div>
          <div className="text-left">
            <p
              className="font-bold text-[#172126] text-[13px]"
              style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
            >
              {loading ? "Procesando OCR..." : "Seleccionar factura (JPG/PNG/WebP/PDF)"}
            </p>
            <p className="text-[#607078] text-[11px]" style={{ fontFamily: "'Inter', sans-serif" }}>
              Factura o remisión · JPG, PNG, WebP o PDF
            </p>
          </div>
        </button>
      </SectionCard>

      {/* Header fields */}
      <SectionCard>
        <p
          className="font-bold text-[#172126] text-[16px] mb-4"
          style={{ fontFamily: "'Inter', sans-serif", fontWeight: 800 }}
        >
          Datos del embarque
        </p>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <Label>No. Folio / Factura</Label>
            <Input
              value={embarque.folio}
              onChange={(v) => updateField("folio", v)}
              placeholder="FAC-2024-0001"
            />
          </div>
          <div>
            <Label>Cliente</Label>
            <Input
              value={embarque.cliente}
              onChange={(v) => updateField("cliente", v)}
              placeholder="Nombre del cliente"
            />
          </div>
          <div>
            <Label>Bodega de salida</Label>
            <div
              data-testid="shipment-warehouse"
              className="border border-[#dce4e7] rounded-[10px] px-3 py-2 text-[14px] font-semibold text-[#172126] w-full bg-[#f8fafb]"
              style={{ fontFamily: "'Inter', sans-serif" }}
            >
              {warehouseName || "Sin almacén asignado"}
            </div>
          </div>
          <div>
            <Label>Fecha programada (opcional)</Label>
            <Input
              value={embarque.fechaProgramada ?? ""}
              onChange={(v) => updateField("fechaProgramada", v)}
              type="date"
            />
          </div>
        </div>
      </SectionCard>

      {/* Products */}
      <SectionCard>
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between mb-4 gap-3">
          <p
            className="font-bold text-[#172126] text-[16px]"
            style={{ fontFamily: "'Inter', sans-serif", fontWeight: 800 }}
          >
            Productos
          </p>
          <Btn variant="secondary" small onClick={addProducto}>
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
            Agregar producto
          </Btn>
        </div>

        <div className="flex flex-col gap-4">
          {embarque.productos.map((p, idx) => {
            const total = calcTotal(p);
            const tarimasAuto = calcTarimasAuto(p, catalogoConversiones);
            return (
              <div
                key={p.id}
                className="border border-[#dce4e7] rounded-[14px] p-4 flex flex-col gap-3 relative"
              >
                <div className="flex items-center justify-between mb-1">
                  <p
                    className="font-bold text-[#172126] text-[13px]"
                    style={{
                      fontFamily: "'Inter', sans-serif",
                      fontWeight: 700,
                    }}
                  >
                    Producto {idx + 1}
                  </p>
                  {idx > 0 && (
                    <button
                      onClick={() => removeProducto(idx)}
                      className="text-[#c0392b] hover:opacity-70 transition-opacity"
                    >
                      <svg
                        width="15"
                        height="15"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <polyline points="3 6 5 6 21 6" />
                        <path d="M19 6l-1 14H6L5 6" />
                        <path d="M10 11v6" />
                        <path d="M14 11v6" />
                        <path d="M9 6V4h6v2" />
                      </svg>
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div className="md:col-span-2">
                    <Label>Nombre del producto</Label>
                    <ProductoAutocomplete
                      value={p.nombre}
                      catalogo={catalogoProductos}
                      onChange={(nombre, cat) => {
                        const conversion = catalogoConversiones.find(
                          (item) =>
                            item.producto.trim().toLocaleLowerCase() ===
                            nombre.trim().toLocaleLowerCase(),
                        );
                        const ps = embarque.productos.map((prod, i) => {
                          if (i !== idx) return prod;
                          return {
                            ...prod,
                            ...(cat ? { id: cat.id, productId: cat.id } : { productId: undefined }),
                            nombre,
                            ...(cat
                              ? {
                                  unidad: normalizeShipmentUnit(cat.unidad),
                                }
                              : {}),
                            ...(conversion
                              ? {
                                  piezasPorCaja: String(conversion.piezasPorCaja),
                                  cajasPorTarima: String(conversion.cajasPorTarima),
                                }
                              : {}),
                          };
                        });
                        onChange({ ...embarque, productos: ps });
                      }}
                    />
                  </div>
                  <div>
                    <Label>Cantidad</Label>
                    <Input
                      value={p.cantidad || ""}
                      onChange={(v) => updateProducto(idx, "cantidad", Number(v))}
                      type="number"
                      placeholder="0"
                      min={0}
                    />
                  </div>
                  <div>
                    <Label>Unidad</Label>
                    <select
                      value={p.unidad}
                      onChange={(e) => updateProducto(idx, "unidad", e.target.value)}
                      className="border border-[#dce4e7] rounded-[10px] px-3 py-2 text-[14px] text-[#172126] w-full outline-none focus:border-[#3276a8] bg-white"
                      style={{ fontFamily: "'Inter', sans-serif" }}
                    >
                      <option value="cajas">Cajas</option>
                      <option value="piezas">Piezas</option>
                    </select>
                  </div>
                  <div>
                    <Label>Cajas solicitadas</Label>
                    <Input
                      value={p.requestedBoxes ?? ""}
                      onChange={(v) =>
                        updateProducto(idx, "requestedBoxes", v === "" ? undefined : Number(v))
                      }
                      type="number"
                      placeholder="Cantidad exacta en cajas"
                    />
                  </div>
                  <div>
                    <Label>Precio unitario ($)</Label>
                    <Input
                      value={p.precioUnitario || ""}
                      onChange={(v) => updateProducto(idx, "precioUnitario", Number(v))}
                      type="number"
                      placeholder="0.00"
                    />
                  </div>
                  <div>
                    <Label>Precio total</Label>
                    <div
                      className="border border-[#dce4e7] rounded-[10px] px-3 py-2 text-[14px] font-bold text-[#16343f] bg-[#f8fafb]"
                      style={{ fontFamily: "'Inter', sans-serif" }}
                    >
                      $
                      {total.toLocaleString("es-MX", {
                        minimumFractionDigits: 2,
                      })}
                    </div>
                  </div>
                </div>

                {/* Conversion */}
                <div className="border-t border-dashed border-[#dce4e7] pt-3 mt-1">
                  <p
                    className="text-[11px] font-bold text-[#607078] uppercase mb-2"
                    style={{ fontFamily: "'Inter', sans-serif" }}
                  >
                    Conversión a tarimas
                    <span className="ml-2 normal-case font-normal text-[#3276a8]">
                      {conversionSource === "loading"
                        ? "(consultando catálogo)"
                        : conversionSource === "firestore"
                          ? "(catálogo Firestore)"
                          : "(respaldo local, Firestore no disponible)"}
                    </span>
                  </p>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <div>
                      <Label>Piezas por caja</Label>
                      <Input
                        value={p.piezasPorCaja}
                        onChange={(v) => updateProducto(idx, "piezasPorCaja", v)}
                        placeholder="24"
                      />
                    </div>
                    <div>
                      <Label>Cajas por tarima</Label>
                      <Input
                        value={p.cajasPorTarima}
                        onChange={(v) => updateProducto(idx, "cajasPorTarima", v)}
                        placeholder="60"
                      />
                    </div>
                    <div>
                      <Label>Tarimas a enviar</Label>
                      {tarimasAuto !== null && tarimasAuto > 0 ? (
                        <div className="flex flex-col gap-2">
                          <div className="flex items-center gap-2">
                            <div
                              className="border border-[#16343f] rounded-[10px] px-3 py-2 text-[14px] font-bold text-[#16343f] bg-[#e8f2f7] flex-1"
                              style={{ fontFamily: "'Inter', sans-serif" }}
                            >
                              {tarimasAuto} tarima{tarimasAuto !== 1 ? "s" : ""} (auto)
                            </div>
                          </div>
                          <Input
                            value={p.tarimasDeclaradas || ""}
                            onChange={(v) => updateProducto(idx, "tarimasDeclaradas", Number(v))}
                            type="number"
                            placeholder="Sobrescribir..."
                          />
                        </div>
                      ) : (
                        <Input
                          value={p.tarimasDeclaradas || ""}
                          onChange={(v) => updateProducto(idx, "tarimasDeclaradas", Number(v))}
                          type="number"
                          placeholder="—"
                        />
                      )}
                    </div>
                  </div>
                  {tarimasAuto !== null &&
                    tarimasAuto > 0 &&
                    p.tarimasDeclaradas !== tarimasAuto && (
                      <button
                        className="text-[11px] text-[#3276a8] underline mt-1"
                        onClick={() => updateProducto(idx, "tarimasDeclaradas", tarimasAuto)}
                        style={{ fontFamily: "'Inter', sans-serif" }}
                      >
                        Usar valor calculado ({tarimasAuto})
                      </button>
                    )}
                </div>
              </div>
            );
          })}
        </div>

        {/* Grand total */}
        {embarque.productos.length > 0 && (
          <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4 mt-5 pt-4 border-t border-[#dce4e7]">
            <div>
              <p
                className="text-[12px] text-[#607078]"
                style={{ fontFamily: "'Inter', sans-serif" }}
              >
                Total de tarimas declaradas
              </p>
              <p
                className="text-[28px] font-black text-[#16343f]"
                style={{ fontFamily: "'Inter', sans-serif", fontWeight: 900 }}
              >
                {totalTarimas(embarque.productos)}{" "}
                <span className="text-[16px] font-normal text-[#607078]">tarimas</span>
              </p>
            </div>
            <div className="text-right md:text-right w-full md:w-auto">
              <p
                className="text-[12px] text-[#607078]"
                style={{ fontFamily: "'Inter', sans-serif" }}
              >
                Importe total
              </p>
              <p
                className="text-[22px] font-bold text-[#16343f]"
                style={{ fontFamily: "'Inter', sans-serif", fontWeight: 800 }}
              >
                $
                {embarque.productos
                  .reduce((s, p) => s + calcTotal(p), 0)
                  .toLocaleString("es-MX", { minimumFractionDigits: 2 })}
              </p>
            </div>
          </div>
        )}
      </SectionCard>

      <div className="flex flex-col items-end gap-2">
        <div className="flex justify-end gap-3">
          <Btn
            variant="primary"
            onClick={async () => {
              const withTarimas = {
                ...embarque,
                productos: embarque.productos.map((p) => {
                  const auto = calcTarimasAuto(p, catalogoConversiones);
                  return auto !== null && p.tarimasDeclaradas === 0
                    ? { ...p, tarimasDeclaradas: auto }
                    : p;
                }),
              };
              // If using Firestore, create the shipment document now
              // This ensures no draft is created until the user explicitly clicks "Continuar"
              if (useFirestore && fsServices && embarque.id.startsWith("EMB-")) {
                try {
                  const lines = toShipmentLines(withTarimas.productos);
                  const created = await fsServices.shipments.createShipment(
                    {
                      warehouseId: embarque.warehouseId,
                      lines,
                      folio: withTarimas.folio,
                      cliente: withTarimas.cliente,
                      bodega: withTarimas.bodega,
                      tarimasEscaneadas: [],
                      evidencePhotos: {},
                      paso: 2 as Paso,
                      fechaCreacion: withTarimas.fechaCreacion,
                      fechaProgramada: withTarimas.fechaProgramada,
                      // Stock validation happens at completion, not at creation
                      validateStock: false,
                    } as any,
                    "user",
                    "op-" + Date.now(),
                  );
                  // Replace local ID with Firestore ID
                  const withFirestoreId = { ...withTarimas, id: created.id };
                  onNext(withFirestoreId);
                  return;
                } catch (err) {
                  console.error("Error creating shipment draft:", err);
                  // Continue locally even if Firestore creation fails
                }
              }
              onNext(withTarimas);
            }}
            disabled={!canContinue}
          >
            Continuar a carga de mercancía
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <polyline points="9 18 15 12 9 6" />
            </svg>
          </Btn>
        </div>
        {!canContinue && missingRequirements.length > 0 && (
          <p
            data-testid="shipment-missing-requirements"
            className="text-right text-[12px] font-semibold text-[#c0392b]"
            style={{ fontFamily: "'Inter', sans-serif" }}
          >
            Para continuar falta: {missingRequirements.join(", ")}.
          </p>
        )}
      </div>
    </div>
  );
}

// ─── Step 2 ───────────────────────────────────────────────────────────────────

function Paso2({
  embarque,
  onChange,
  onNext,
  useFirestore,
  fsServices,
}: {
  embarque: Embarque;
  onChange: (e: Embarque) => void;
  onNext: () => void;
  useFirestore: boolean;
  fsServices: any;
}) {
  const [qrInput, setQrInput] = useState(embarque.prefilledPalletQr ?? "");
  const [caducidadAlert, setCaducidadAlert] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [activeQr, setActiveQr] = useState<string | null>(null);
  const [splitMode, setSplitMode] = useState(false);
  const [pickedBoxes, setPickedBoxes] = useState("");
  const pendingSplitAttemptRef = useRef<{ key: string; operationId: string } | null>(null);
  const {
    qrReaderRef,
    isScanning,
    scanError,
    startScanning,
    stopScanning,
    clearError: clearScannerError,
  } = useQrScanner();

  useEffect(() => () => stopScanning(), [stopScanning]);

  const tarimasTotales = totalTarimas(embarque.productos);
  const showCerrar = tarimasTotales > 0 && embarque.tarimasEscaneadas.length >= tarimasTotales;

  /**
   * Resolve the scanned code to the pallet document that owns it.
   *
   * The backend compares `qrIdentifier` LITERALLY, so the canonical casing is
   * read from Firestore instead of being guessed in the client. The lookup is
   * bounded to the shipment's OWN warehouse.
   */
  async function findPalletByQr(rawId: string): Promise<PalletDoc | null> {
    if (!useFirestore || !fsServices?.pallets) return null;
    const warehouseId = embarque.warehouseId;
    if (!warehouseId) return null;
    const exact = await fsServices.pallets.getByQR(rawId, [warehouseId]);
    if (exact) return exact;
    // The printed code may differ in casing from the stored identifier.
    // Limit to 43 to comply with Firestore rules (isBoundedPalletQuery allows 1..43)
    const pallets = await fsServices.pallets.getByWarehouse(warehouseId, undefined, 43);
    return (
      pallets.find((pallet: PalletDoc) => sameTarimaQr(pallet.qrIdentifier ?? "", rawId)) ?? null
    );
  }

  async function checkCaducidades(producto: Producto) {
    // Alerts must come from the persisted lot catalog. In local-only mode there
    // is no authoritative source, so intentionally show no alert.
    if (!useFirestore || !fsServices?.lotesCaducidades) return;
    // DOCUMENT OWNERSHIP: the lots are read from the shipment's own warehouse.
    const warehouseId = embarque.warehouseId;
    if (!warehouseId) return;

    try {
      const lots = await fsServices.lotesCaducidades.getByProduct(
        warehouseId,
        producto.productId ?? producto.id,
      );
      setCaducidadAlert(buildUpcomingExpiryAlert(lots));
    } catch (err) {
      // A scan should still succeed if the optional alert query is unavailable.
      console.warn("No se pudieron consultar caducidades para el producto", err);
    }
  }

  async function handleScan(scannedId?: string) {
    // The scanned text is kept VERBATIM (trim only): the backend compares
    // `qrIdentifier` literally, so uppercasing it breaks the match.
    const rawId = (scannedId ?? qrInput).trim();
    if (!rawId) return;
    setError(null);
    setCaducidadAlert(null);
    setScanning(true);

    const alreadyScanned = embarque.tarimasEscaneadas.find((t) => sameTarimaQr(t.id, rawId));
    if (alreadyScanned) {
      setError(`La tarima ${alreadyScanned.id} ya fue escaneada.`);
      setQrInput("");
      setScanning(false);
      return;
    }

    if (embarque.tarimasEscaneadas.length >= tarimasTotales) {
      setError("Ya se alcanzó el número de tarimas declaradas. No se pueden agregar más.");
      setQrInput("");
      setScanning(false);
      return;
    }

    let producto: Producto;
    let scannedPalletQuantity: number | undefined;
    // The canonical identifier is the one the backend compares literally.
    let canonicalId = rawId;

    if (useFirestore && fsServices) {
      let pallet: PalletDoc | null;
      try {
        const lookup = findPalletByQr(rawId);
        const timeout = new Promise<never>((_, reject) => {
          window.setTimeout(
            () => reject(new Error("shipment-pallet-lookup-timeout")),
            SHIPMENT_PALLET_LOOKUP_TIMEOUT_MS,
          );
        });
        pallet = await Promise.race([lookup, timeout]);
      } catch (lookupError) {
        console.error("Shipment pallet lookup failed:", lookupError);
        setError("No se pudo validar la tarima. Revisá la conexión y reintentá.");
        setQrInput("");
        setScanning(false);
        return;
      }
      if (!pallet) {
        setError(`La tarima ${rawId} no está registrada en este almacén`);
        setQrInput("");
        setScanning(false);
        return;
      }
      if (pallet.shipmentId && pallet.shipmentId !== embarque.id) {
        setError(`La tarima ${rawId} ya está asignada a otro embarque`);
        setQrInput("");
        setScanning(false);
        return;
      }
      scannedPalletQuantity = Number(pallet.quantity);
      canonicalId = pallet.qrIdentifier;
      // The product comes from the pallet, matched against the shipment lines.
      const match = nextAvailableProductLine(
        embarque.productos,
        embarque.tarimasEscaneadas,
        pallet.productId,
      );
      if (!match) {
        setError(`La tarima ${rawId} no corresponde a ningún producto de este embarque`);
        setQrInput("");
        setScanning(false);
        return;
      }
      producto = match;
    } else {
      // Local-only mode: there is no pallet registry to read, so the product
      // is resolved from the declared capacity.
      const scanned = embarque.tarimasEscaneadas;
      const match = firstAvailableProductLine(embarque.productos, scanned);
      if (!match) {
        setError("No hay capacidad declarada para más tarimas en este embarque.");
        setQrInput("");
        setScanning(false);
        return;
      }
      producto = match;
    }

    // The product id the shipment line uses.
    const lineProductId = producto.productId ?? producto.id;

    if (splitMode) {
      if (!useFirestore || !fsServices?.shipments?.splitPallet) {
        setError(
          "El fraccionamiento requiere conexión con el servidor; no se modificó ninguna tarima.",
        );
        setScanning(false);
        return;
      }
      const boxes = Number(pickedBoxes);
      if (
        !Number.isInteger(boxes) ||
        boxes <= 0 ||
        scannedPalletQuantity == null ||
        boxes >= scannedPalletQuantity
      ) {
        setError(
          `Capturá cajas entre 1 y ${Math.max(0, (scannedPalletQuantity ?? 0) - 1)}. Para tomar todas las cajas, escaneá la tarima completa.`,
        );
        setScanning(false);
        return;
      }
      try {
        const attemptKey = JSON.stringify([embarque.id, canonicalId, boxes]);
        if (pendingSplitAttemptRef.current?.key !== attemptKey) {
          pendingSplitAttemptRef.current = {
            key: attemptKey,
            operationId:
              globalThis.crypto?.randomUUID?.() ??
              `split-${Date.now()}-${Math.random().toString(16).slice(2)}`,
          };
        }
        const operationId = pendingSplitAttemptRef.current.operationId;
        const child = await fsServices.shipments.splitPallet(
          embarque.id,
          canonicalId,
          boxes,
          operationId,
        );
        const nueva: TarimaEscaneada = {
          id: child.childQrIdentifier,
          productoId: child.productId || lineProductId,
          productoNombre: producto.nombre,
          cajas: child.quantity,
          timestamp: new Date().toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit" }),
        };
        onChange({ ...embarque, tarimasEscaneadas: [...embarque.tarimasEscaneadas, nueva] });
        setActiveQr(child.childQrIdentifier);
        setPickedBoxes("");
        setQrInput("");
        pendingSplitAttemptRef.current = null;
        setSplitMode(false);
        await checkCaducidades(producto);
        stopScanning();
      } catch (err: any) {
        setError(err.message || "No se pudo fraccionar la tarima.");
      } finally {
        setScanning(false);
      }
      return;
    }

    // If using Firestore, use scanPallet method
    if (useFirestore && fsServices) {
      try {
        await fsServices.shipments.scanPallet(
          embarque.id,
          canonicalId,
          lineProductId,
          "user",
          "op-" + Date.now(),
        );
        // Refresh will happen via updateActive, just update local state for immediate feedback
        const nueva: TarimaEscaneada = {
          id: canonicalId,
          productoId: lineProductId,
          productoNombre: producto.nombre,
          cajas: scannedPalletQuantity,
          timestamp: new Date().toLocaleTimeString("es-MX", {
            hour: "2-digit",
            minute: "2-digit",
          }),
        };
        const updated = {
          ...embarque,
          tarimasEscaneadas: [...embarque.tarimasEscaneadas, nueva],
        };
        onChange(updated);
        await checkCaducidades(producto);
        setActiveQr(canonicalId);
        stopScanning();
      } catch (err: any) {
        setError(err.message || "Error al escanear tarima");
      } finally {
        setScanning(false);
        setQrInput("");
      }
      return;
    }

    // Local-only logic
    const nueva: TarimaEscaneada = {
      id: canonicalId,
      productoId: lineProductId,
      productoNombre: producto.nombre,
      timestamp: new Date().toLocaleTimeString("es-MX", {
        hour: "2-digit",
        minute: "2-digit",
      }),
    };
    const updated = {
      ...embarque,
      tarimasEscaneadas: [...embarque.tarimasEscaneadas, nueva],
    };
    onChange(updated);
    await checkCaducidades(producto);
    setActiveQr(canonicalId);
    stopScanning();

    setQrInput("");
    setScanning(false);
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Enter") handleScan();
  }

  // Aggregate repeated lines by canonical product id before comparing boxes.
  const productoProgress = Array.from(
    embarque.productos
      .reduce((byProduct, line) => {
        const productId = line.productId ?? line.id;
        const current = byProduct.get(productId) ?? {
          ...line,
          productId,
          requestedBoxes: 0,
          hasMissingRequestedBoxes: false,
          tarimasDeclaradas: 0,
        };
        current.requestedBoxes = (current.requestedBoxes ?? 0) + (line.requestedBoxes ?? 0);
        current.hasMissingRequestedBoxes ||= line.requestedBoxes == null;
        current.tarimasDeclaradas += line.tarimasDeclaradas;
        byProduct.set(productId, current);
        return byProduct;
      }, new Map<string, Producto & { hasMissingRequestedBoxes: boolean }>())
      .values(),
  ).map((product) => {
    const scannedPallets = embarque.tarimasEscaneadas.filter((pallet) => {
      if (pallet.productoId) return pallet.productoId === product.productId;
      // Legacy scan rows may lack productId; resolve once to the canonical line id.
      const matchingLine = embarque.productos.find((line) => line.nombre === pallet.productoNombre);
      return (
        matchingLine != null && (matchingLine.productId ?? matchingLine.id) === product.productId
      );
    });
    return {
      ...product,
      scanned: scannedPallets.length,
      scannedBoxes: scannedPallets.reduce(
        (total, pallet) => total + (Number(pallet.cajas) || 0),
        0,
      ),
      hasMismatch:
        !product.hasMissingRequestedBoxes &&
        product.requestedBoxes !==
          scannedPallets.reduce((total, pallet) => total + (Number(pallet.cajas) || 0), 0),
    };
  });

  // Check for any mismatches that would block completion
  const mismatchLines = productoProgress.filter(
    (p) => p.requestedBoxes != null && p.scannedBoxes !== p.requestedBoxes,
  );
  const hasAnyMismatch = mismatchLines.length > 0;
  const missingRequestedBoxes = productoProgress.filter((p) => p.hasMissingRequestedBoxes);
  const hasMissingRequestedBoxes = missingRequestedBoxes.length > 0;

  return (
    <div className="flex flex-col gap-5">
      <ProgressBar paso={2} />

      {/* QR Scanner */}
      <Panel className="mb-4">
        <p className="mb-3 text-sm text-gray-600">
          {activeQr ? `ID: ${activeQr}` : "Preparando..."}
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
                    startScanning((code) => void handleScan(code));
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
                onClick={() => startScanning((code) => void handleScan(code))}
                className="px-6 py-3 bg-white rounded-xl shadow-lg text-gray-900 font-medium hover:bg-gray-100 transition-colors"
              >
                Activar cámara
              </button>
            </div>
          )}
        </div>
        {activeQr && (
          <div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-green-200 bg-green-50 p-3">
            <span className="font-medium text-green-800">✓ QR Detectado</span>
            <span className="font-mono text-sm text-green-700">{activeQr}</span>
          </div>
        )}
      </Panel>

      {/* Manual Input — same fallback as reception capture */}
      <Panel className="mb-4">
        <p
          className="font-bold text-[#172126] text-[18px] mb-1"
          style={{ fontFamily: "'Inter', sans-serif", fontWeight: 800 }}
        >
          Carga dinámica de mercancía
        </p>
        <p
          className="text-[#607078] text-[13px] mb-4"
          style={{ fontFamily: "'Inter', sans-serif" }}
        >
          Escanea el código QR de cada tarima o ingresa el ID manualmente. Solo se aceptarán tarimas
          del embarque declarado.
        </p>

        <label className="mb-3 flex items-center gap-2 text-sm text-[#172126]">
          <input
            type="checkbox"
            checked={splitMode}
            onChange={(event) => setSplitMode(event.target.checked)}
          />
          Fraccionar una tarima existente
        </label>
        {splitMode && (
          <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-3">
            <label className="mb-1 block text-sm font-semibold" htmlFor="shipment-split-boxes">
              Cajas reales que se tomarán
            </label>
            <input
              id="shipment-split-boxes"
              type="number"
              min="1"
              step="1"
              value={pickedBoxes}
              onChange={(event) => {
                if (event.target.value !== pickedBoxes) pendingSplitAttemptRef.current = null;
                setPickedBoxes(event.target.value);
              }}
              className="w-full rounded-lg border border-[#dce4e7] px-3 py-2"
              inputMode="numeric"
            />
            <p className="mt-1 text-xs text-[#607078]">
              Debe ser menor que las cajas disponibles en la tarima origen. La división no descuenta
              inventario; el descuento ocurre al confirmar el embarque.
            </p>
          </div>
        )}

        <div className="flex flex-col sm:flex-row gap-3 items-stretch sm:items-center">
          <div className="relative flex-1">
            <svg
              className="absolute left-3 top-1/2 -translate-y-1/2"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#607078"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="3" y="3" width="7" height="7" />
              <rect x="14" y="3" width="7" height="7" />
              <rect x="14" y="14" width="7" height="7" />
              <rect x="3" y="14" width="7" height="7" />
              <rect x="5" y="5" width="3" height="3" fill="#607078" />
              <rect x="16" y="5" width="3" height="3" fill="#607078" />
              <rect x="16" y="16" width="3" height="3" fill="#607078" />
              <rect x="5" y="16" width="3" height="3" fill="#607078" />
            </svg>
            <input
              value={qrInput}
              onChange={(e) => {
                if (e.target.value !== qrInput) pendingSplitAttemptRef.current = null;
                setQrInput(e.target.value);
              }}
              onKeyDown={handleKeyDown}
              placeholder="Escanear QR o ingresar ID de tarima…"
              autoFocus
              className="border border-[#dce4e7] rounded-[10px] pl-9 pr-3 py-[10px] text-[14px] text-[#172126] w-full outline-none focus:border-[#3276a8] transition-colors"
              style={{ fontFamily: "'Inter', sans-serif" }}
            />
          </div>
          <Btn onClick={() => void handleScan()} className="w-full sm:w-auto">
            Validar
          </Btn>
        </div>

        {error && (
          <div className="flex items-start gap-2 mt-3 bg-[#fdecea] border border-[#f5c6c2] rounded-[10px] px-3 py-2">
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#c0392b"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="shrink-0 mt-[1px]"
            >
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
            <p className="text-[12px] text-[#c0392b]" style={{ fontFamily: "'Inter', sans-serif" }}>
              {error}
            </p>
          </div>
        )}

        {caducidadAlert && (
          <div className="flex items-start gap-2 mt-3 bg-[#fff8e6] border border-[#f2b84b] rounded-[10px] px-3 py-2">
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#b7860b"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="shrink-0 mt-[1px]"
            >
              <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
              <line x1="12" y1="9" x2="12" y2="13" />
              <line x1="12" y1="17" x2="12.01" y2="17" />
            </svg>
            <p className="text-[12px] text-[#7a5c00]" style={{ fontFamily: "'Inter', sans-serif" }}>
              {caducidadAlert}
            </p>
          </div>
        )}
      </Panel>

      {/* Per-product progress */}
      <SectionCard>
        <p
          className="font-bold text-[#172126] text-[14px] mb-4"
          style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
        >
          Avance por producto
        </p>
        <div className="flex flex-col gap-3">
          {productoProgress.map((p) => {
            const missingBoxes = p.hasMissingRequestedBoxes;
            const requestedBoxes = missingBoxes ? undefined : p.requestedBoxes;
            const boxesPct =
              requestedBoxes != null && requestedBoxes > 0
                ? Math.min(100, (p.scannedBoxes / requestedBoxes) * 100)
                : 0;
            const showMismatch = requestedBoxes != null && p.scannedBoxes !== requestedBoxes;
            return (
              <div key={p.productId ?? p.id}>
                <div className="flex justify-between mb-1">
                  <p
                    className="text-[13px] text-[#172126]"
                    style={{ fontFamily: "'Inter', sans-serif" }}
                  >
                    {p.nombre}{" "}
                    <span className="text-[11px] text-[#607078]">({p.productId ?? p.id})</span>
                  </p>
                  <p
                    className="text-[12px] font-bold text-[#607078]"
                    style={{ fontFamily: "'Inter', sans-serif" }}
                  >
                    {p.scanned} / {p.tarimasDeclaradas} tarimas
                  </p>
                </div>
                <p className="mb-1 text-xs text-[#607078]">
                  Solicitadas: {requestedBoxes != null ? requestedBoxes : "—"} cajas · Verificadas:{" "}
                  {p.scannedBoxes} cajas
                </p>
                {showMismatch && (
                  <p className="mb-1 text-xs text-red-600 font-medium">
                    ⚠ Diferencia: {p.scannedBoxes - requestedBoxes! > 0 ? "+" : ""}
                    {p.scannedBoxes - requestedBoxes!} cajas (no se puede cerrar)
                  </p>
                )}
                {missingBoxes && (
                  <p className="mb-1 text-xs text-amber-600 font-medium">
                    ⚠ Cantidad solicitada no definida (no se puede cerrar)
                  </p>
                )}
                <div className="bg-[#dce4e7] h-[6px] rounded-full overflow-hidden">
                  <div
                    className="h-full rounded-full transition-all"
                    style={{
                      width: `${p.requestedBoxes != null ? boxesPct : 0}%`,
                      background:
                        showMismatch || missingBoxes
                          ? "#c0392b"
                          : requestedBoxes != null
                            ? boxesPct >= 100
                              ? "#16845b"
                              : "#f2b84b"
                            : "#c0392b",
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>

        <div className="flex items-center justify-between mt-5 pt-4 border-t border-[#dce4e7]">
          <p className="text-[13px] text-[#607078]" style={{ fontFamily: "'Inter', sans-serif" }}>
            Total escaneado:{" "}
            <strong className="text-[#172126]">{embarque.tarimasEscaneadas.length}</strong> /{" "}
            {tarimasTotales} tarimas
          </p>
          {showCerrar && !hasAnyMismatch && !hasMissingRequestedBoxes && (
            <Btn onClick={onNext}>
              Cerrar carga del embarque
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <polyline points="9 18 15 12 9 6" />
              </svg>
            </Btn>
          )}
          {(hasAnyMismatch || hasMissingRequestedBoxes) && (
            <Btn variant="secondary" disabled>
              Cerrar carga del embarque —{" "}
              {hasAnyMismatch ? "cajas no coinciden" : "faltan cantidades"}
            </Btn>
          )}
        </div>
      </SectionCard>

      {/* Scanned log */}
      {embarque.tarimasEscaneadas.length > 0 && (
        <SectionCard>
          <p
            className="font-bold text-[#172126] text-[14px] mb-3"
            style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
          >
            Tarimas registradas
          </p>
          <div className="flex flex-col gap-2 max-h-[220px] overflow-y-auto">
            {[...embarque.tarimasEscaneadas].reverse().map((t, i) => (
              <div
                key={i}
                className="flex items-center justify-between py-2 border-b border-[#f0f4f5] last:border-0"
              >
                <div className="flex items-center gap-3">
                  <div className="bg-[#e2f5ec] size-7 rounded-full flex items-center justify-center shrink-0">
                    <svg
                      width="12"
                      height="12"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="#16845b"
                      strokeWidth="2.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <polyline points="20 6 9 17 4 12" />
                    </svg>
                  </div>
                  <div>
                    <p
                      className="text-[13px] font-bold text-[#172126]"
                      style={{
                        fontFamily: "'Inter', sans-serif",
                        fontWeight: 700,
                      }}
                    >
                      {t.id}
                    </p>
                    <p
                      className="text-[11px] text-[#607078]"
                      style={{ fontFamily: "'Inter', sans-serif" }}
                    >
                      {t.productoNombre} ·{" "}
                      {Number.isFinite(t.cajas) ? `${t.cajas} cajas` : "Cantidad no disponible"}
                    </p>
                  </div>
                </div>
                <p
                  className="text-[11px] text-[#607078]"
                  style={{ fontFamily: "'Inter', sans-serif" }}
                >
                  {t.timestamp}
                </p>
              </div>
            ))}
          </div>
        </SectionCard>
      )}

      {!showCerrar && embarque.tarimasEscaneadas.length > 0 && (
        <div className="flex justify-end">
          <Btn variant="secondary" onClick={onNext}>
            Cerrar igualmente
          </Btn>
        </div>
      )}
    </div>
  );
}

// ─── Step 3 ───────────────────────────────────────────────────────────────────

function PhotoSlot({
  label,
  icon,
  value,
  onUpload,
  accept = SHIPMENT_EVIDENCE_PHOTO_ACCEPT,
}: {
  label: string;
  icon: React.ReactNode;
  value: string;
  onUpload: (file: File) => Promise<void>;
  accept?: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [previewIsPdf, setPreviewIsPdf] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  // A document slot accepts the original PDF, so it must not open the camera
  // and its wording cannot promise a photo.
  const acceptsPdf = accept.includes("application/pdf");
  const borderColor = value ? "#16845b" : "#dce4e7";
  const bgColor = value ? "#e2f5ec" : "transparent";
  const iconBgColor = value ? "#16845b" : "#edf1f3";
  const textColor = value ? "#16845b" : "#607078";
  const hoverBorder = value ? borderColor : "#3276a8";
  const hoverBg = value ? bgColor : "#f4f8fc";

  return (
    <div className="w-full">
      <Label>{label}</Label>
      <input
        ref={ref}
        type="file"
        accept={accept}
        {...(acceptsPdf ? {} : { capture: "environment" })}
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) {
            const nextPreview = URL.createObjectURL(f);
            setPreview(nextPreview);
            setPreviewIsPdf(isPdfFile(f));
            setUploading(true);
            setUploadError(null);
            void onUpload(f)
              .catch((error) => {
                setPreview(null);
                setUploadError(error instanceof Error ? error.message : "No se pudo subir la foto");
              })
              .finally(() => setUploading(false));
          }
        }}
      />
      <button
        onClick={() => ref.current?.click()}
        className="w-full rounded-[12px] border-2 transition-colors flex items-center gap-3 px-4 py-3"
        style={{ borderColor, backgroundColor: bgColor }}
        onMouseEnter={(e) => {
          e.currentTarget.style.borderColor = hoverBorder;
          e.currentTarget.style.backgroundColor = hoverBg;
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.borderColor = borderColor;
          e.currentTarget.style.backgroundColor = bgColor;
        }}
      >
        <div className="rounded-[8px] p-1.5 shrink-0" style={{ backgroundColor: iconBgColor }}>
          {value ? (
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="white"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <polyline points="20 6 9 17 4 12" />
            </svg>
          ) : (
            icon
          )}
        </div>
        <p
          className="text-[13px] font-semibold truncate"
          style={{ fontFamily: "'Inter', sans-serif", color: textColor }}
        >
          {value
            ? acceptsPdf
              ? "Documento adjunto"
              : "Foto capturada"
            : acceptsPdf
              ? "Adjuntar documento"
              : "Tomar foto"}
        </p>
        {uploading ? (
          <span className="ml-auto text-[11px] text-[#607078]">Subiendo…</span>
        ) : preview ? (
          previewIsPdf ? (
            // A PDF has no image preview: naming the format avoids a broken
            // image inside the operator's screen.
            <span className="ml-auto rounded-[6px] border border-[#dce4e7] bg-[#f4f7f8] px-2 py-1 text-[10px] font-bold text-[#607078]">
              PDF
            </span>
          ) : (
            <img src={preview} alt="" className="ml-auto size-10 rounded-[6px] object-cover" />
          )
        ) : null}
      </button>
      {uploadError && <p className="mt-1 text-xs text-red-700">{uploadError}</p>}
    </div>
  );
}

const camIcon = (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="#607078"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
    <circle cx="12" cy="13" r="4" />
  </svg>
);

function Paso3({
  embarque,
  onChange,
  onFinish,
  proveedores,
  onUploadEvidence,
  onPersistCarrier,
  closeError,
  closing,
}: {
  embarque: Embarque;
  onChange: (e: Embarque) => void;
  onFinish: () => void;
  proveedores: Proveedor[];
  onUploadEvidence: (slot: ShipmentEvidenceFileSlot, file: File) => Promise<void>;
  /** Persists the carrier through the callable that owns the evidence. */
  onPersistCarrier: (value: string) => Promise<void>;
  /** The reason the last close attempt failed, shown next to the button. */
  closeError: string | null;
  /** True while a close is in flight: the button must not fire twice. */
  closing: boolean;
}) {
  const ev = embarque.evidencePhotos;
  const [loadedPreviews, setLoadedPreviews] = useState<string[]>([]);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [carrierError, setCarrierError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(0);
  // The declared count is typed as text so a partial number is not lost while
  // the line is being repaired.
  const [countDrafts, setCountDrafts] = useState<Record<string, string>>({});

  function set(field: keyof Evidencia, val: string) {
    onChange({ ...embarque, evidencePhotos: { ...ev, [field]: val } });
  }

  /**
   * The carrier is published through the callable that owns the evidence, so
   * it is saved when the operator picks a registered carrier and when the
   * operator leaves the field. The close always persists it again before it
   * asks the backend to complete the shipment.
   */
  async function persistCarrier(value: string) {
    const carrier = value.trim();
    // An empty field is not a carrier: the callable would reject it.
    if (!carrier) return;
    setCarrierError(null);
    try {
      await onPersistCarrier(carrier);
    } catch (error) {
      setCarrierError(
        error instanceof Error ? error.message : "No se pudo guardar el transportista",
      );
    }
  }

  /**
   * A shipment can only be completed when every line declares its pallet
   * count: the backend compares `quantity` literally and rejects a value it
   * cannot read as a positive integer. The screen refuses the completion here
   * and offers the field to declare the missing count.
   */
  const unresolvedCountLines = linesWithoutDeclaredCount(embarque.productos);

  function declareCount(index: number, raw: string) {
    const line = embarque.productos[index];
    if (!line) return;
    setCountDrafts((current) => ({ ...current, [String(index)]: raw }));
    const numeric = Number(raw);
    if (!Number.isFinite(numeric) || numeric <= 0) return;
    const productos = embarque.productos.map((product, i) =>
      i === index ? { ...product, tarimasDeclaradas: Math.trunc(numeric) } : product,
    );
    onChange({ ...embarque, productos });
  }

  const canFinish =
    ev.invoice &&
    (ev.loadedTrailer?.length ?? 0) > 0 &&
    ev.trailerBox &&
    ev.carrier &&
    ev.internalSeal &&
    ev.externalSeal &&
    ev.signedDocument &&
    uploading === 0 &&
    unresolvedCountLines.length === 0;

  async function upload(slot: ShipmentEvidenceFileSlot, file: File) {
    setUploading((count) => count + 1);
    setUploadError(null);
    try {
      await onUploadEvidence(slot, file);
    } catch (error) {
      setUploadError(error instanceof Error ? error.message : "No se pudo subir la evidencia");
      throw error;
    } finally {
      setUploading((count) => count - 1);
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <ProgressBar paso={3} />

      <SectionCard>
        <p
          className="font-bold text-[#172126] text-[18px] mb-1"
          style={{ fontFamily: "'Inter', sans-serif", fontWeight: 800 }}
        >
          Evidencia del embarque
        </p>
        <p
          className="text-[#607078] text-[13px] mb-4"
          style={{ fontFamily: "'Inter', sans-serif" }}
        >
          Capture la evidencia requerida para cerrar el embarque correctamente.
        </p>

        <div className="flex flex-col gap-4">
          {/* Fotos embarque cargado */}
          <div className="w-full">
            <Label>Fotos del embarque cargado en la caja del tráiler</Label>
            <div className="flex gap-2 flex-wrap">
              {loadedPreviews.map((src, i) => (
                <img
                  key={i}
                  src={src}
                  alt=""
                  className="size-16 rounded-[8px] object-cover border border-[#dce4e7]"
                />
              ))}
              <label className="size-16 rounded-[8px] border-2 border-dashed border-[#dce4e7] flex items-center justify-center cursor-pointer hover:border-[#3276a8] hover:bg-[#f4f8fc] transition-colors shrink-0">
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="#607078"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <line x1="12" y1="5" x2="12" y2="19" />
                  <line x1="5" y1="12" x2="19" y2="12" />
                </svg>
                <input
                  type="file"
                  accept="image/*"
                  capture="environment"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) {
                      const preview = URL.createObjectURL(f);
                      setLoadedPreviews((current) => [...current, preview]);
                      void upload("loadedTrailer", f).catch(() =>
                        setLoadedPreviews((current) => current.filter((item) => item !== preview)),
                      );
                    }
                  }}
                />
              </label>
            </div>
          </div>

          <PhotoSlot
            label="Foto del número de caja del tráiler"
            icon={camIcon}
            value={ev.trailerBox ?? ""}
            onUpload={(file) => upload("trailerBox", file)}
          />

          <div className="w-full">
            <Label>Transportista</Label>
            <TransportistaAutocomplete
              value={ev.carrier ?? ""}
              onChange={(v) => set("carrier", v)}
              onSelect={(v) => void persistCarrier(v)}
              onBlur={(v) => void persistCarrier(v)}
              proveedores={proveedores}
            />
            {carrierError && (
              <p
                role="alert"
                data-testid="shipment-carrier-error"
                className="text-[12px] text-[#c0392b] mt-1"
                style={{ fontFamily: "'Inter', sans-serif" }}
              >
                No se pudo guardar el transportista: {carrierError}
              </p>
            )}
          </div>

          <PhotoSlot
            label="Foto del sello interno"
            icon={camIcon}
            value={ev.internalSeal ?? ""}
            onUpload={(file) => upload("internalSeal", file)}
          />
          <PhotoSlot
            label="Foto del sello puesto en la caja del tráiler"
            icon={camIcon}
            value={ev.externalSeal ?? ""}
            onUpload={(file) => upload("externalSeal", file)}
          />
          <PhotoSlot
            label="Documento firmado por el operador"
            icon={camIcon}
            value={ev.signedDocument ?? ""}
            accept={shipmentEvidenceAcceptAttribute("signedDocument")}
            onUpload={(file) => upload("signedDocument", file)}
          />
          {uploadError && <p className="text-sm text-red-700">{uploadError}</p>}
        </div>
      </SectionCard>

      {unresolvedCountLines.length > 0 && (
        <div
          className="rounded-[10px] border border-[#f5c6c2] bg-[#fdecea] p-4 flex flex-col gap-3"
          data-testid="shipment-count-missing"
        >
          <p
            className="text-[13px] font-bold text-[#c0392b]"
            style={{ fontFamily: "'Inter', sans-serif" }}
          >
            No se puede cerrar el embarque: las líneas siguientes no declaran una cantidad de
            tarimas válida.
          </p>
          {unresolvedCountLines.map((index) => {
            const line = embarque.productos[index];
            if (!line) return null;
            return (
              <div key={`${line.id}-${index}`} className="flex items-end gap-3 flex-wrap">
                <p
                  className="text-[13px] text-[#172126] flex-1 min-w-[180px]"
                  style={{ fontFamily: "'Inter', sans-serif" }}
                >
                  {line.nombre || line.id}
                </p>
                <div className="w-[180px]">
                  <Label>Tarimas a enviar</Label>
                  <Input
                    value={countDrafts[String(index)] ?? ""}
                    onChange={(v) => declareCount(index, v)}
                    type="number"
                    placeholder="—"
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="flex flex-col items-end gap-2">
        {closeError && (
          <p
            role="alert"
            data-testid="shipment-close-error"
            className="text-[13px] text-[#c0392b] text-right"
            style={{ fontFamily: "'Inter', sans-serif" }}
          >
            {closeError}
          </p>
        )}
        <div className="flex justify-end gap-3">
          <Btn variant="primary" onClick={onFinish} disabled={!canFinish || closing}>
            {closing ? "Cerrando…" : "Cerrar embarque"}
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <polyline points="9 18 15 12 9 6" />
            </svg>
          </Btn>
        </div>
      </div>
    </div>
  );
}

// ─── Historial card ────────────────────────────────────────────────────────────

function EmbarqueCard({
  em,
  onVer,
  onContinuar,
  onEliminar,
  onImprimir,
  onEscanear,
}: {
  em: Embarque;
  onVer: () => void;
  onContinuar?: () => void;
  onEliminar: () => void;
  onImprimir?: () => void;
  onEscanear?: () => void;
}) {
  const c = statusColor(em.status);
  const total = em.productos.reduce((s, p) => s + calcTotal(p), 0);
  return (
    <div className="bg-white rounded-[18px] shadow-[0px_4px_12px_rgba(22,52,63,0.07)] p-4 md:p-5 flex flex-col gap-3">
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <p
              className="font-black text-[#172126] text-[15px]"
              style={{ fontFamily: "'Inter', sans-serif", fontWeight: 900 }}
            >
              {em.folio}
            </p>
            <Pill label={statusLabel(em.status)} s={em.status} />
          </div>
          <p className="text-[13px] text-[#607078]" style={{ fontFamily: "'Inter', sans-serif" }}>
            {em.cliente}
          </p>
        </div>
        <p
          className="text-[13px] font-bold text-[#3276a8]"
          style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
        >
          ${total.toLocaleString("es-MX", { minimumFractionDigits: 2 })}
        </p>
      </div>

      <div
        className="flex flex-wrap gap-4 text-[12px] text-[#607078]"
        style={{ fontFamily: "'Inter', sans-serif" }}
      >
        <span>
          📦 {em.productos.length} producto
          {em.productos.length !== 1 ? "s" : ""}
        </span>
        <span>🏭 {em.bodega}</span>
        <span>📅 {em.fechaCreacion}</span>
        {em.fechaProgramada && <span>🗓 Programado: {em.fechaProgramada}</span>}
      </div>

      {em.status === "en-proceso" && (
        <div className="bg-[#f4f7f8] rounded-[10px] px-3 py-2">
          <div className="flex justify-between mb-1">
            <p className="text-[11px] text-[#607078]" style={{ fontFamily: "'Inter', sans-serif" }}>
              Carga en proceso
            </p>
            <p
              className="text-[11px] font-bold text-[#172126]"
              style={{ fontFamily: "'Inter', sans-serif" }}
            >
              {em.tarimasEscaneadas.length} / {totalTarimas(em.productos)} tarimas
            </p>
          </div>
          <div className="bg-[#dce4e7] h-[5px] rounded-full overflow-hidden">
            <div
              className="h-full bg-[#f2b84b] rounded-full"
              style={{
                width: `${
                  totalTarimas(em.productos)
                    ? Math.min(
                        100,
                        (em.tarimasEscaneadas.length / totalTarimas(em.productos)) * 100,
                      )
                    : 0
                }%`,
              }}
            />
          </div>
        </div>
      )}

      <div className="flex flex-col sm:flex-row gap-2 pt-1">
        <Btn variant="secondary" small onClick={onVer}>
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
          Ver
        </Btn>
        {isResumable(em.status) && onContinuar && (
          <Btn variant="primary" small onClick={onContinuar}>
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <polygon points="5 3 19 12 5 21 5 3" />
            </svg>
            Continuar
          </Btn>
        )}
        {onImprimir && (
          <Btn variant="secondary" small onClick={onImprimir}>
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <polyline points="6 9 6 2 18 2 18 9" />
              <path d="M6 18H4a2 2 0 0 1-2-2v-5" />
              <path d="M18 18h2a2 2 0 0 0 2-2v-5" />
              <line x1="6" y1="14" x2="18" y2="14" />
            </svg>
            Imprimir
          </Btn>
        )}
        {onEscanear && (
          <Btn variant="primary" small onClick={onEscanear}>
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M3 7V5a2 2 0 0 1 2-2h2" />
              <path d="M17 3h2a2 2 0 0 1 2 2v2" />
              <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
              <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
              <line x1="7" y1="12" x2="17" y2="12" />
              <line x1="12" y1="7" x2="12" y2="17" />
            </svg>
            Escanear
          </Btn>
        )}
        <Btn variant="danger" small onClick={onEliminar}>
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <polyline points="3 6 5 6 21 6" />
            <path d="M19 6l-1 14H6L5 6" />
          </svg>
          Eliminar
        </Btn>
      </div>
    </div>
  );
}

// ─── Main component ────────────────────────────────────────────────────────────

type View = "historial" | "crear" | "ver";

export default function Embarques({
  catalogoProductos,
  catalogoProveedores,
  catalogoConversiones,
  onReducirInventario,
}: {
  catalogoProductos: CatalogoProducto[];
  catalogoProveedores: Proveedor[];
  catalogoConversiones: EmbarqueConversion[];
  onReducirInventario?: (
    almacenId: string,
    productos: {
      productoId: string;
      cajas: number;
    }[],
  ) => void;
}) {
  const { canQuery } = useAuthorization();
  const { accessibleWarehouseIds, warehouseScopeKey } = useWarehouseScope();
  const catalogos = useOptionalCatalogosContext();
  // WORKING CONTEXT: the warehouse the operator is working in right now. It is
  // never guessed: a unique active warehouse is the default, several active
  // warehouses mean the operator has to choose.
  const workingWarehouse = useWorkingWarehouseSelection();
  const [selectedWarehouse, setSelectedWarehouse] = useState<string>("all");

  // A selection outside the accessible scope is ignored: it can happen when the
  // membership scope shrinks while the screen is open.
  const scopedSelection =
    selectedWarehouse !== "all" && accessibleWarehouseIds.includes(selectedWarehouse)
      ? selectedWarehouse
      : null;

  // Warehouses queried for the current selection. "all" means every
  // accessible warehouse; an explicit selection means just that warehouse.
  const queryWarehouseIds = useMemo(() => {
    if (selectedWarehouse === "all") return accessibleWarehouseIds;
    return scopedSelection ? [scopedSelection] : [];
    // `warehouseScopeKey` is the content key of the scope: it keeps this
    // memo stable when the scope array is rebuilt with the same values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedWarehouse, scopedSelection, warehouseScopeKey]);

  // The warehouse a NEW shipment belongs to: an explicit screen selection
  // wins, the working context is the fallback. There is never a first-item
  // fallback: an ambiguous context creates nothing.
  const activeWarehouseId = scopedSelection ?? workingWarehouse.warehouseId;

  const warehouseNameFor = (warehouseId: string): string =>
    catalogos?.catalogoAlmacenes.find((almacen) => almacen.id === warehouseId)?.nombre ??
    getWarehouseName(warehouseId) ??
    warehouseId;
  // Feature flag
  const useFirestore = isFeatureEnabled("USE_FIRESTORE_EMBARQUES") && !!db && canQuery;

  // Firestore services
  const [fsServices] = useState(() => (db ? createFirestoreServices(db, ORG_ID) : null));

  const [effectiveConversiones, setEffectiveConversiones] =
    useState<EmbarqueConversion[]>(catalogoConversiones);
  const [conversionSource, setConversionSource] = useState<"loading" | "firestore" | "fallback">(
    db ? "loading" : "fallback",
  );

  // Local history remains the offline fallback. Firestore replaces it after
  // the initial load, while reconciliation retains only an active local draft.
  const [embarques, setEmbarques] = useState<Embarque[]>(EMBARQUES_INICIALES);
  const [view, setView] = useState<View>("historial");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [shipmentPalletPrefill, setShipmentPalletPrefill] = useState<ShipmentPalletPrefill | null>(
    null,
  );
  const shipmentPrefillConsumedRef = useRef(false);
  // The initial Firestore request can resolve after the user begins a new
  // shipment. Keep that local draft outside the request closure so the stale
  // response cannot replace the editor's only active record.
  const activeLocalDraftRef = useRef<Embarque | null>(null);
  const shipmentCreatePromiseRef = useRef<Promise<string> | null>(null);
  const [filterStatus, setFilterStatus] = useState<EmbarqueStatus | "todos">("todos");
  const [loadingFs, setLoadingFs] = useState(false);
  const [errorFs, setErrorFs] = useState<string | null>(null);
  // The reason the last close attempt failed. It is rendered NEXT TO the close
  // button: the operator is looking there, not at the banner on top of the
  // screen.
  const [closeError, setCloseError] = useState<string | null>(null);
  // True while a close is in flight: the button is disabled so a double click
  // cannot fire two confirmations.
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  // The carrier is owned by the `save_shipment_evidence` callable: the last
  // value the backend accepted is tracked per shipment, so the close knows
  // whether it still has to persist it.
  const persistedCarrierRef = useRef<Record<string, string>>({});
  // The carrier write that is on its way, per shipment. The writes of a slot
  // are serialized so the close never races a save that is still in flight.
  const carrierPersistenceRef = useRef<Record<string, { value: string; promise: Promise<void> }>>(
    {},
  );
  // Every carrier persistence carries its own operation id: the backend
  // rejects a reused operation id that carries a different payload.
  const carrierOperationRef = useRef(0);
  // Imprimir etiquetas modal
  const [imprimirEmbarqueId, setImprimirEmbarqueId] = useState<string | null>(null);
  // Scanner tarimas modal
  const [scannerEmbarqueId, setScannerEmbarqueId] = useState<string | null>(null);

  const activeEmbarque = embarques.find((e) => e.id === activeId) ?? null;

  // Conversiones de Firestore son la fuente de verdad. El catálogo recibido
  // por props se conserva como respaldo explícito si Firestore no responde.
  useEffect(() => {
    if (!canQuery || !fsServices) {
      setConversionSource("fallback");
      return;
    }

    let active = true;
    fsServices.conversions
      .getAll({ orderBy: ["productName", "asc"], limit: 100 })
      .then(({ data }) => {
        if (!active) return;
        const merged = mergeCanonicalConversions(catalogoConversiones, data);
        setEffectiveConversiones(merged);
        setConversionSource(data.length > 0 ? "firestore" : "fallback");
      })
      .catch((error: unknown) => {
        if (!active) return;
        if (isPermissionDenied(error)) {
          setConversionSource("fallback");
          console.warn("No autorizado para leer el catálogo de conversiones");
          return;
        }
        console.warn("No se pudo cargar el catálogo de conversiones:", error);
        setEffectiveConversiones(catalogoConversiones);
        setConversionSource("fallback");
      });

    return () => {
      active = false;
    };
  }, [canQuery, fsServices, catalogoConversiones]);

  // Load Firestore data when feature flag is enabled
  useEffect(() => {
    if (!useFirestore || !fsServices) return;

    setLoadingFs(true);
    setErrorFs(null);

    if (queryWarehouseIds.length === 0) {
      // No accessible warehouse: there is nothing to query.
      setEmbarques([]);
      setLoadingFs(false);
      return;
    }

    const loadShipments = async () => {
      const results = await Promise.allSettled(
        queryWarehouseIds.map((warehouseId) => fsServices.shipments.getByWarehouse(warehouseId)),
      );

      const fulfilled = results.filter(
        (result): result is PromiseFulfilledResult<any[]> => result.status === "fulfilled",
      );

      if (fulfilled.length === 0) {
        const rejection = results.find((result) => result.status === "rejected");
        const reason = rejection && rejection.status === "rejected" ? rejection.reason : null;
        console.error("Error loading shipments:", reason);
        setErrorFs(
          isPermissionDenied(reason)
            ? "No tenés permisos para consultar los embarques de este almacén."
            : reason instanceof Error
              ? reason.message
              : "No se pudieron consultar los embarques.",
        );
        setLoadingFs(false);
        return;
      }

      // Partial failures keep the successful warehouses visible.
      const allShipments = mergeById(fulfilled.flatMap((result) => result.value));
      const converted = allShipments.map((s: any) =>
        fromFirestoreShipment(s, catalogoProductos, catalogos?.catalogoAlmacenes ?? []),
      );
      // The carrier the document stores is already persisted: the close only
      // has to persist it again when the operator changes it.
      converted.forEach((shipment) => {
        persistedCarrierRef.current[shipment.id] = shipment.evidencePhotos?.carrier ?? "";
      });
      setEmbarques((current) => {
        const localDraft = activeLocalDraftRef.current;
        if (!localDraft || converted.some((shipment) => shipment.id === localDraft.id)) {
          return converted;
        }
        const latestDraft = current.find((shipment) => shipment.id === localDraft.id) ?? localDraft;
        return [latestDraft, ...converted];
      });
      setLoadingFs(false);
    };

    void loadShipments();
    // `queryWarehouseIds` is content-keyed through the scope key, so a fresh
    // array identity with the same content does not retrigger the read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useFirestore, fsServices, catalogoProductos, warehouseScopeKey, selectedWarehouse]);

  function createNew(programado = false, palletPrefill?: ShipmentPalletPrefill) {
    // A shipment always belongs to exactly one warehouse: the WORKING CONTEXT
    // (an explicit screen selection, otherwise the unique active warehouse).
    const newShipmentWarehouseId = activeWarehouseId;
    if (!newShipmentWarehouseId) {
      // A catalog that is still loading is not an ambiguous working context:
      // say which one it is, so the operator knows whether to wait or choose.
      setErrorFs(
        catalogos?.catalogosLoading
          ? "Cargando almacenes…"
          : "Selecciona el almacén de salida del embarque",
      );
      return;
    }
    const warehouseName = warehouseNameFor(newShipmentWarehouseId);
    const id = `EMB-${String(embarques.length + 1).padStart(3, "0")}`;

    const nuevo: Embarque = {
      id,
      folio: "",
      cliente: "",
      bodega: warehouseName,
      // DOCUMENT OWNERSHIP: fixed at creation, and never rewritten.
      warehouseId: newShipmentWarehouseId,
      productos: [
        palletPrefill
          ? {
              ...newProducto(),
              id: palletPrefill.productId,
              productId: palletPrefill.productId,
              nombre: palletPrefill.productName || palletPrefill.productId,
              cantidad: palletPrefill.quantity,
              unidad: normalizeShipmentUnit(palletPrefill.unit),
              tarimasDeclaradas: 1,
            }
          : newProducto(),
      ],
      tarimasEscaneadas: [],
      ...(palletPrefill ? { prefilledPalletQr: palletPrefill.qrIdentifier } : {}),
      evidencePhotos: {},
      status: programado ? "programado" : "en-proceso",
      paso: 1,
      fechaCreacion: new Date().toISOString().slice(0, 10),
    };
    activeLocalDraftRef.current = nuevo;

    // If using Firestore, create there too
    if (useFirestore && fsServices) {
      const lines = toShipmentLines(nuevo.productos);
      shipmentCreatePromiseRef.current = fsServices.shipments
        .createShipment(
          {
            warehouseId: newShipmentWarehouseId,
            lines,
            folio: "",
            cliente: "",
            bodega: warehouseName,
            tarimasEscaneadas: [],
            evidencePhotos: {},
            paso: 1,
            fechaCreacion: nuevo.fechaCreacion,
            // Initial preparation is a draft. Stock validation belongs to the
            // authorized completion operation, not to creating the draft.
            validateStock: false,
          } as any,
          "user",
          "op-" + Date.now(),
        )
        .then((created: any) => {
          // Update local state with Firestore ID
          // Keep the editor selection aligned with the persisted document.
          // Otherwise activeEmbarque becomes null as soon as the temporary
          // client ID is replaced, leaving the create view blank.
          const persistedDraft = { ...nuevo, id: created.id };
          activeLocalDraftRef.current = persistedDraft;
          setEmbarques((prev) => {
            return prev.map((e) => (e.id === id ? { ...e, id: created.id } : e));
          });
          setActiveId(created.id);
          return created.id as string;
        })
        .catch((err: Error) => {
          console.error("Error creating shipment:", err);
          setErrorFs(err.message);
          throw err;
        });
    }

    setEmbarques((prev) => [nuevo, ...prev]);
    setActiveId(id);
    setView("crear");
  }

  useEffect(() => {
    if (typeof window === "undefined") return;
    const stored = window.sessionStorage.getItem("shipmentPalletPrefill");
    if (!stored) return;
    window.sessionStorage.removeItem("shipmentPalletPrefill");
    try {
      const value = JSON.parse(stored) as Partial<ShipmentPalletPrefill>;
      if (
        typeof value.qrIdentifier === "string" &&
        typeof value.productId === "string" &&
        Number.isInteger(value.quantity) &&
        Number(value.quantity) > 0 &&
        typeof value.unit === "string" &&
        typeof value.warehouseId === "string"
      ) {
        setShipmentPalletPrefill(value as ShipmentPalletPrefill);
      } else {
        setErrorFs("No se pudo preparar el embarque: faltan datos confiables de la tarima.");
      }
    } catch {
      setErrorFs("No se pudo preparar el embarque: los datos de la tarima no son válidos.");
    }
  }, []);

  useEffect(() => {
    if (!shipmentPalletPrefill || shipmentPrefillConsumedRef.current) return;
    if (!accessibleWarehouseIds.includes(shipmentPalletPrefill.warehouseId)) {
      shipmentPrefillConsumedRef.current = true;
      setErrorFs("No tenés acceso al almacén de esta tarima; no se creó un embarque.");
      return;
    }
    if (activeWarehouseId !== shipmentPalletPrefill.warehouseId) {
      setSelectedWarehouse(shipmentPalletPrefill.warehouseId);
      return;
    }
    shipmentPrefillConsumedRef.current = true;
    createNew(false, shipmentPalletPrefill);
  }, [shipmentPalletPrefill, activeWarehouseId, accessibleWarehouseIds]);

  async function updateActive(updated: Embarque): Promise<void> {
    if (activeLocalDraftRef.current?.id === updated.id) {
      activeLocalDraftRef.current = updated;
    }
    setEmbarques((prev) => prev.map((e) => (e.id === updated.id ? updated : e)));

    // Dual-write to Firestore
    if (useFirestore && fsServices) {
      const lines = toShipmentLines(updated.productos);
      // The scanned pallets belong to the shipment LINES. They are restored
      // from the state that is being persisted, never from the previous state:
      // a pallet that was just scanned must not be dropped from the document
      // the moment the client writes it back.
      const palletsByLine = allocateScannedPalletIds(updated.productos, updated.tarimasEscaneadas);
      lines.forEach((line, i) => {
        line.palletsScanned = palletsByLine[i] ?? [];
      });

      const shipmentUpdate: Record<string, unknown> = {
        lines,
        folio: updated.folio,
        cliente: updated.cliente,
        tarimasEscaneadas: updated.tarimasEscaneadas,
        paso: updated.paso,
      };
      // `warehouseId` is immutable (document ownership) and `bodega` is derived
      // from the catalog at read time, so neither is ever written back.
      // `evidencePhotos` belongs to the backend callable that owns it.
      if (updated.fechaProgramada !== undefined) {
        shipmentUpdate.fechaProgramada = updated.fechaProgramada;
      }

      try {
        await fsServices.shipments.update(
          updated.id,
          shipmentUpdate as any,
          "user",
          "op-" + Date.now(),
        );
      } catch (err) {
        const error = err instanceof Error ? err : new Error("Error updating shipment");
        console.error("Error updating shipment:", error);
        setErrorFs(error.message);
        throw error;
      }
    }
  }

  async function resolveShipmentId(shipmentId: string): Promise<string> {
    if (shipmentId.startsWith("EMB-") && shipmentCreatePromiseRef.current) {
      return shipmentCreatePromiseRef.current;
    }
    return shipmentId;
  }

  /**
   * Persists the carrier through the callable that owns the evidence.
   *
   * The callable is the AUTHORITATIVE write: the local state reflects the
   * saved carrier as soon as it answers, even if a later shipment-document
   * write fails. When it rejects, the carrier is NOT presented as saved and
   * the rejection is handed to the caller.
   */
  async function persistShipmentCarrier(value: string): Promise<void> {
    if (!fsServices || !useFirestore || !activeEmbarque) {
      throw new Error("Firestore debe estar disponible para guardar el transportista");
    }
    const carrier = value.trim();
    const shipmentId = await resolveShipmentId(activeEmbarque.id);
    const pending = carrierPersistenceRef.current[shipmentId];
    if (pending?.value === carrier) {
      // The same carrier is already on its way: the close waits for it
      // instead of writing the same slot twice.
      await pending.promise;
      return;
    }
    carrierOperationRef.current += 1;
    const operationId = `op-carrier-${Date.now()}-${carrierOperationRef.current}`;
    // The writes of a slot are serialized: two writes that travel at the same
    // time could land in the opposite order and leave a carrier the operator
    // already replaced.
    const promise = (pending?.promise.catch(() => undefined) ?? Promise.resolve()).then(
      async () => {
        await fsServices.shipments.saveEvidence(shipmentId, { carrier }, "user", operationId);
        persistedCarrierRef.current[shipmentId] = carrier;
        // The local state shows the saved carrier, but only when the operator
        // did not type a newer value while the callable was in flight.
        setEmbarques((prev) =>
          prev.map((shipment) => {
            if (shipment.id !== shipmentId) return shipment;
            if ((shipment.evidencePhotos?.carrier ?? "").trim() !== carrier) return shipment;
            return {
              ...shipment,
              evidencePhotos: { ...shipment.evidencePhotos, carrier },
            };
          }),
        );
        if (activeLocalDraftRef.current?.id === shipmentId) {
          activeLocalDraftRef.current = {
            ...activeLocalDraftRef.current,
            evidencePhotos: { ...activeLocalDraftRef.current.evidencePhotos, carrier },
          };
        }
      },
    );
    carrierPersistenceRef.current[shipmentId] = { value: carrier, promise };
    try {
      await promise;
    } catch (error) {
      // A rejected write must not block the next attempt.
      if (carrierPersistenceRef.current[shipmentId]?.promise === promise) {
        delete carrierPersistenceRef.current[shipmentId];
      }
      throw error;
    }
  }

  async function uploadAndPersistShipmentEvidence(
    slot: ShipmentEvidenceFileSlot,
    file: File,
  ): Promise<void> {
    if (!storage || !fsServices || !useFirestore || !activeEmbarque) {
      throw new Error("Firestore y Storage deben estar disponibles para guardar evidencia");
    }
    // DOCUMENT OWNERSHIP: the evidence belongs to the shipment's OWN warehouse,
    // never to the warehouse the screen selector happens to show.
    const documentWarehouseId = activeEmbarque.warehouseId;
    if (!documentWarehouseId) {
      throw new Error("El embarque no tiene almacén asignado");
    }
    const shipmentId = await resolveShipmentId(activeEmbarque.id);
    const path = await uploadShipmentEvidence(
      storage,
      ORG_ID,
      documentWarehouseId,
      shipmentId,
      slot,
      file,
    );
    const current = embarques.find((shipment) => shipment.id === shipmentId) ?? {
      ...activeEmbarque,
      id: shipmentId,
    };
    // INCREMENTAL PATCH: only the uploaded slot is persisted. The backend
    // merges it over the evidence the shipment already stores.
    const patch =
      slot === "loadedTrailer"
        ? { loadedTrailer: [...(current.evidencePhotos.loadedTrailer ?? []), path] }
        : { [slot]: path };
    const evidencePhotos = {
      ...current.evidencePhotos,
      ...patch,
    };
    // Persist via backend callable (validates paths and auth)
    await fsServices.shipments.saveEvidence(
      shipmentId,
      patch as Partial<{
        loadedTrailer: string[];
        trailerBox: string;
        internalSeal: string;
        externalSeal: string;
        signedDocument: string;
        invoice: string;
        carrier: string;
      }>,
      "user",
      `op-evidence-${Date.now()}`,
    );
    // Update local state for immediate UI feedback
    await updateActive({ ...current, evidencePhotos });
  }

  function goNextPaso(embarqueToAdvance = activeEmbarque) {
    if (!embarqueToAdvance) return;
    const nextPaso = (embarqueToAdvance.paso + 1) as Paso;
    const updated = { ...embarqueToAdvance, paso: nextPaso };
    updateActive(updated);
  }

  async function finishEmbarque() {
    if (!activeEmbarque) return;
    // A second click while a close is in flight must not fire a second
    // confirmation.
    if (closingRef.current) return;
    setCloseError(null);

    // A line without a declared pallet count can never be completed: the
    // backend compares `quantity` literally. The screen refuses here instead
    // of letting the operator reach a rejection they cannot act on.
    if (linesWithoutDeclaredCount(activeEmbarque.productos).length > 0) {
      setErrorFs(
        "No se puede cerrar el embarque: declara la cantidad de tarimas de cada línea del embarque.",
      );
      return;
    }

    // Compare one aggregate per canonical product id, matching Paso 2 progress.
    const requestedByProduct = new Map<
      string,
      { product: Producto; boxes: number; missing: boolean }
    >();
    for (const line of activeEmbarque.productos) {
      const productId = line.productId ?? line.id;
      const aggregate = requestedByProduct.get(productId) ?? {
        product: line,
        boxes: 0,
        missing: false,
      };
      if (line.requestedBoxes == null) aggregate.missing = true;
      else aggregate.boxes += line.requestedBoxes;
      requestedByProduct.set(productId, aggregate);
    }
    const scannedByProduct = new Map<string, number>();
    for (const pallet of activeEmbarque.tarimasEscaneadas) {
      const matchingLine = activeEmbarque.productos.find((line) =>
        pallet.productoId
          ? (line.productId ?? line.id) === pallet.productoId
          : line.nombre === pallet.productoNombre,
      );
      if (!matchingLine) continue;
      const productId = matchingLine.productId ?? matchingLine.id;
      scannedByProduct.set(
        productId,
        (scannedByProduct.get(productId) ?? 0) + (Number(pallet.cajas) || 0),
      );
    }
    const mismatchProducts = [...requestedByProduct.entries()]
      .filter(
        ([productId, requested]) =>
          !requested.missing && requested.boxes !== (scannedByProduct.get(productId) ?? 0),
      )
      .map(([productId, requested]) => ({
        product: requested.product,
        requestedBoxes: requested.boxes,
        scannedBoxes: scannedByProduct.get(productId) ?? 0,
      }));

    if (mismatchProducts.length > 0) {
      const details = mismatchProducts
        .map(
          ({ product, requestedBoxes, scannedBoxes }) =>
            `${product.nombre} (${product.productId ?? product.id}): solicitadas ${requestedBoxes} cajas, escaneadas ${scannedBoxes} cajas (diferencia ${scannedBoxes - requestedBoxes > 0 ? "+" : ""}${scannedBoxes - requestedBoxes})`,
        )
        .join("; ");
      setErrorFs(
        `No se puede cerrar el embarque: las cajas escaneadas no coinciden con las solicitadas. ${details}`,
      );
      return;
    }

    // Check for missing requestedBoxes (legacy records)
    const missingRequestedBoxes = activeEmbarque.productos.filter((p) => p.requestedBoxes == null);
    if (missingRequestedBoxes.length > 0) {
      const names = missingRequestedBoxes.map((p) => p.nombre).join(", ");
      setErrorFs(
        `No se puede cerrar el embarque: las siguientes líneas no tienen cantidad de cajas solicitada definida: ${names}. Actualizá el embarque para declarar las cajas solicitadas.`,
      );
      return;
    }

    // If using Firestore, complete the shipment with atomic transaction
    if (useFirestore && fsServices) {
      closingRef.current = true;
      setClosing(true);
      try {
        // The carrier is owned by the `save_shipment_evidence` callable: it
        // must be persisted BEFORE the close, or the backend rejects the
        // confirmation with "Shipment evidence is incomplete".
        const shipmentId = await resolveShipmentId(activeEmbarque.id);
        const carrier = (activeEmbarque.evidencePhotos?.carrier ?? "").trim();
        const persistedCarrier = persistedCarrierRef.current[shipmentId] ?? "";
        if (carrier !== persistedCarrier) {
          await persistShipmentCarrier(carrier);
        }
        // The evidence update must be committed before completion changes the
        // shipment lifecycle and closes the update window in security rules.
        await updateActive(activeEmbarque);
        // The confirmation is the ONLY writer of the completed status.
        await httpsCallable(
          getFunctions(),
          "confirm_shipment",
        )({
          shipmentId,
          operationId: `web-${activeEmbarque.id}-${Date.now()}`,
        });
        // The backend owns the status: the screen mirrors it locally instead
        // of writing a field the security rules deny to the client.
        const completed = {
          ...activeEmbarque,
          status: "completado" as EmbarqueStatus,
        };
        if (activeLocalDraftRef.current?.id === completed.id) {
          activeLocalDraftRef.current = completed;
        }
        setEmbarques((prev) => prev.map((e) => (e.id === completed.id ? completed : e)));
        setView("historial");
        setActiveId(null);
      } catch (err) {
        // The reason is shown next to the button AND in the global banner: the
        // operator must never close a shipment without knowing why it failed.
        const message = shipmentCloseErrorMessage(err);
        console.error("Error completing shipment:", err);
        setCloseError(message);
        setErrorFs(message);
      } finally {
        closingRef.current = false;
        setClosing(false);
      }
      return;
    }

    // Local-only logic (fallback)
    // Reducir inventario del almacén que el documento posee
    const documentWarehouseId = activeEmbarque.warehouseId;
    if (onReducirInventario && documentWarehouseId) {
      const productosParaInventario = activeEmbarque.productos
        .map((p) => ({
          productoId: `PRD-${String(catalogoProductos.findIndex((cp) => cp.nombre === p.nombre) + 1).padStart(3, "0")}`,
          cajas: p.cantidad,
        }))
        .filter((p) => p.cajas > 0);

      if (productosParaInventario.length > 0) {
        onReducirInventario(documentWarehouseId, productosParaInventario);
      }
    }

    const updated = {
      ...activeEmbarque,
      status: "completado" as EmbarqueStatus,
    };
    updateActive(updated);
    setView("historial");
    setActiveId(null);
  }

  async function eliminar(id: string) {
    const current = embarques.find((shipment) => shipment.id === id);
    if (!current) return;
    try {
      if (useFirestore && fsServices) {
        const operationId = globalThis.crypto?.randomUUID?.() ?? `cancel-${Date.now()}`;
        if (current.status !== "completado") {
          // The callable restores any split-source boxes before the shipment can be removed.
          await fsServices.shipments.cancelShipment(id, "user", operationId);
        }
        await fsServices.shipments.delete(id, "user", `delete-${operationId}`);
      }
      setEmbarques((prev) => prev.filter((e) => e.id !== id));
    } catch (err: any) {
      console.error("Error deleting shipment:", err);
      setErrorFs(err.message || "No se pudo cancelar o eliminar el embarque.");
    }
  }

  function goBack() {
    if (activeEmbarque && isResumable(activeEmbarque.status)) {
      const updated = { ...activeEmbarque };
      updateActive(updated);
    }
    setView("historial");
    setActiveId(null);
  }

  // ─── Planificar + Imprimir ─────────────────────────────────────────────────
  const [planificando, setPlanificando] = useState(false);

  async function handlePlanificarEImprimir() {
    if (!activeEmbarque) return;

    setPlanificando(true);
    try {
      // Convertir embarque local a DocumentoCargado
      const documento: DocumentoCargado = {
        id: activeEmbarque.folio || `PED-${activeEmbarque.id}`,
        proveedorId: activeEmbarque.cliente,
        proveedorNombre: activeEmbarque.cliente,
        fecha: new Date(activeEmbarque.fechaCreacion),
        almacenDestinoId: activeEmbarque.warehouseId ?? activeWarehouseId,
        items: activeEmbarque.productos.map((p) => ({
          productoId: p.id,
          productoNombre: p.nombre,
          cantidad: p.cantidad,
          unidad: p.unidad,
        })),
      };

      const embarque = await planificarEmbarque(documento, getStockDisponible);

      if (embarque) {
        // Abrir modal de impresión
        setImprimirEmbarqueId(embarque.id);

        // Actualizar lista local con el nuevo embarque planificado
        setEmbarques((prev) => [embarque as any, ...prev]);
      }
    } catch (err) {
      console.error("Error planificando:", err);
      alert(err instanceof Error ? err.message : "Error al planificar embarque");
    } finally {
      setPlanificando(false);
    }
  }

  function abrirImprimir(embarqueId: string) {
    setImprimirEmbarqueId(embarqueId);
  }

  function cerrarImprimir() {
    setImprimirEmbarqueId(null);
  }

  function abrirScanner(embarqueId: string) {
    setScannerEmbarqueId(embarqueId);
  }

  function cerrarScanner() {
    setScannerEmbarqueId(null);
  }

  function handleTarimaEscaneada(tarima: any) {
    console.log("Tarima escaneada:", tarima);
    // Actualizar estado local si es necesario
  }

  function handleEmbarqueCompletado() {
    console.log("Embarque completado");
    cerrarScanner();
    setView("historial");
    setActiveId(null);
  }

  const filtered =
    filterStatus === "todos" ? embarques : embarques.filter((e) => e.status === filterStatus);
  const counts = {
    todos: embarques.length,
    completado: embarques.filter((e) => e.status === "completado").length,
    "en-proceso": embarques.filter((e) => e.status === "en-proceso").length,
    programado: embarques.filter((e) => e.status === "programado").length,
  };

  // ── Historial ──
  if (view === "historial") {
    return (
      <div className="flex flex-col gap-5 p-7">
        {/* Header: acciones primarias arriba, filtros secundarios abajo */}
        <div className="flex flex-col gap-4 w-full">
          {/* Acciones principales PRIMERO: Nuevo embarque y Programar embarque */}
          <div className="flex flex-col sm:flex-row gap-2 w-full sm:w-auto">
            <Btn onClick={() => createNew(false)} className="w-full sm:w-auto flex-1 sm:flex-none">
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <line x1="12" y1="5" x2="12" y2="19" />
                <line x1="5" y1="12" x2="19" y2="12" />
              </svg>
              Nuevo embarque
            </Btn>
            <Btn
              variant="secondary"
              onClick={() => createNew(true)}
              className="w-full sm:w-auto flex-1 sm:flex-none"
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="3" y="4" width="18" height="18" rx="2" />
                <line x1="16" y1="2" x2="16" y2="6" />
                <line x1="8" y1="2" x2="8" y2="6" />
                <line x1="3" y1="10" x2="21" y2="10" />
              </svg>
              Programar embarque
            </Btn>
            {/* Nuevo: Planificar + Imprimir etiquetas */}
            <Btn
              variant="secondary"
              onClick={handlePlanificarEImprimir}
              disabled={planificando || !activeEmbarque}
              className="w-full sm:w-auto flex-1 sm:flex-none"
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <polyline points="6 9 6 2 18 2 18 9" />
                <path d="M6 18H4a2 2 0 0 1-2-2v-5" />
                <path d="M18 18h2a2 2 0 0 0 2-2v-5" />
                <line x1="6" y1="14" x2="18" y2="14" />
              </svg>
              {planificando ? "Planificando..." : "Planificar + Imprimir"}
            </Btn>
          </div>

          {/* Filtros de visualización — chips secundarios debajo */}
          <div className="flex flex-wrap items-center gap-2 w-full">
            {(["todos", "en-proceso", "programado", "completado"] as const).map((f) => (
              <button
                key={f}
                onClick={() => setFilterStatus(f)}
                className="px-3 py-[6px] rounded-[8px] text-[11px] font-bold transition-colors whitespace-nowrap shrink-0"
                style={{
                  fontFamily: "'Inter', sans-serif",
                  background: filterStatus === f ? "#16343f" : "white",
                  color: filterStatus === f ? "white" : "#607078",
                  border: "1px solid",
                  borderColor: filterStatus === f ? "#16343f" : "#dce4e7",
                }}
              >
                {f === "todos"
                  ? "Todos"
                  : f === "en-proceso"
                    ? "En proceso"
                    : f === "programado"
                      ? "Programados"
                      : "Completados"}
                <span className="ml-1 opacity-60">{counts[f]}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Warehouse selector */}
        <div className="flex items-center gap-2 w-full sm:flex-row flex-col mt-2">
          <WarehouseSelector
            value={selectedWarehouse}
            onChange={setSelectedWarehouse}
            disabled={!useFirestore || !canQuery}
          />
        </div>

        {/* Count badge with Firestore indicator */}
        <div className="bg-[#16343f] text-white rounded-[10px] px-4 py-[6px] flex items-center gap-2 self-start">
          <span className="text-[13px] font-bold" style={{ fontFamily: "'Inter', sans-serif" }}>
            {filtered.length}
          </span>
          <span className="text-[13px] font-medium" style={{ fontFamily: "'Inter', sans-serif" }}>
            embarques
          </span>
          {useFirestore && (
            <span className="bg-white/20 px-2 py-0.5 rounded text-[10px] font-medium">
              Firestore
            </span>
          )}
          {!useFirestore && import.meta.env.PROD && (
            <span className="bg-[#c0392b] px-2 py-0.5 rounded text-[10px] font-medium">
              Firestore desactivado
            </span>
          )}
        </div>

        {!useFirestore && import.meta.env.PROD && (
          <div
            className="flex items-center gap-2 text-[12px] text-[#c0392b] bg-[#fdecea] border border-[#f5c6c2] rounded-[10px] px-3 py-2 w-full"
            style={{ fontFamily: "'Inter', sans-serif" }}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
            Embarques está usando datos locales. Contactá a un administrador para activar Firestore
            en producción.
          </div>
        )}

        {/* Stats row */}
        {useFirestore && loadingFs && (
          <div
            className="flex items-center gap-2 text-[13px] text-[#3276a8]"
            style={{ fontFamily: "'Inter', sans-serif" }}
          >
            <svg
              className="animate-spin"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
              <path d="M12 2a10 10 0 0 1 10 10" strokeLinecap="round" />
            </svg>
            Cargando embarques desde Firestore...
          </div>
        )}
        {errorFs && (
          <div
            className="flex items-center gap-2 text-[12px] text-[#c0392b] bg-[#fdecea] border border-[#f5c6c2] rounded-[10px] px-3 py-2"
            style={{ fontFamily: "'Inter', sans-serif" }}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
            Error: {errorFs}
            {useFirestore && fsServices && (
              <button
                onClick={() => {
                  setLoadingFs(true);
                  setErrorFs(null);
                  Promise.allSettled(
                    queryWarehouseIds.map((warehouseId) =>
                      fsServices.shipments.getByWarehouse(warehouseId),
                    ),
                  ).then((results) => {
                    const fulfilled = results.filter(
                      (result): result is PromiseFulfilledResult<any[]> =>
                        result.status === "fulfilled",
                    );
                    if (fulfilled.length === 0) {
                      const rejection = results.find((result) => result.status === "rejected");
                      const reason =
                        rejection && rejection.status === "rejected" ? rejection.reason : null;
                      setErrorFs(
                        isPermissionDenied(reason)
                          ? "No tenés permisos para consultar los embarques de este almacén."
                          : reason instanceof Error
                            ? reason.message
                            : "No se pudieron consultar los embarques.",
                      );
                      setLoadingFs(false);
                      return;
                    }
                    const allShipments = fulfilled.flatMap((result) => result.value);
                    setEmbarques(
                      allShipments.map((sh: any) =>
                        fromFirestoreShipment(
                          sh,
                          catalogoProductos,
                          catalogos?.catalogoAlmacenes ?? [],
                        ),
                      ),
                    );
                    setLoadingFs(false);
                  });
                }}
                className="ml-2 underline text-[11px]"
              >
                Reintentar
              </button>
            )}
          </div>
        )}

        {/* Stats row */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          {[
            { label: "Total embarques", value: counts.todos, color: "#16343f" },
            {
              label: "En proceso",
              value: counts["en-proceso"],
              color: "#856404",
            },
            {
              label: "Programados",
              value: counts.programado,
              color: "#3276a8",
            },
            {
              label: "Completados",
              value: counts.completado,
              color: "#16845b",
            },
          ].map((s) => (
            <div
              key={s.label}
              className="bg-white rounded-[16px] shadow-[0px_4px_12px_rgba(22,52,63,0.07)] px-5 py-4"
            >
              <p
                className="text-[11px] font-bold uppercase text-[#607078] mb-1"
                style={{ fontFamily: "'Inter', sans-serif" }}
              >
                {s.label}
              </p>
              <p
                className="text-[32px] font-black"
                style={{
                  fontFamily: "'Inter', sans-serif",
                  fontWeight: 900,
                  color: s.color,
                }}
              >
                {s.value}
              </p>
            </div>
          ))}
        </div>

        {/* Cards */}
        {useFirestore && accessibleWarehouseIds.length === 0 ? (
          <div className="bg-white rounded-[20px] p-12 flex flex-col items-center gap-3 shadow-[0px_4px_12px_rgba(22,52,63,0.07)]">
            <svg
              width="48"
              height="48"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#dce4e7"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="1" y="3" width="15" height="13" rx="1" />
              <path d="M16 8h4l3 4v4h-7V8z" />
              <circle cx="5.5" cy="18.5" r="2.5" />
              <circle cx="18.5" cy="18.5" r="2.5" />
            </svg>
            <p
              className="text-[15px] font-bold text-[#607078]"
              style={{ fontFamily: "'Inter', sans-serif" }}
            >
              No tienes almacenes asignados
            </p>
            <p
              className="text-[13px] text-[#aab8be] text-center max-w-sm"
              style={{ fontFamily: "'Inter', sans-serif" }}
            >
              Pide a un administrador que te asigne un almacén para ver los embarques.
            </p>
          </div>
        ) : filtered.length === 0 ? (
          <div className="bg-white rounded-[20px] p-12 flex flex-col items-center gap-3 shadow-[0px_4px_12px_rgba(22,52,63,0.07)]">
            <svg
              width="48"
              height="48"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#dce4e7"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="1" y="3" width="15" height="13" rx="1" />
              <path d="M16 8h4l3 4v4h-7V8z" />
              <circle cx="5.5" cy="18.5" r="2.5" />
              <circle cx="18.5" cy="18.5" r="2.5" />
            </svg>
            <p
              className="text-[15px] font-bold text-[#607078]"
              style={{ fontFamily: "'Inter', sans-serif" }}
            >
              No hay embarques en esta categoría
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {filtered.map((em) => (
              <EmbarqueCard
                key={em.id}
                em={em}
                onVer={() => {
                  setActiveId(em.id);
                  setView("ver");
                }}
                onContinuar={
                  isResumable(em.status)
                    ? () => {
                        setActiveId(em.id);
                        setView("crear");
                      }
                    : undefined
                }
                onEliminar={() => eliminar(em.id)}
                onImprimir={
                  em.status === "programado" || em.status === "en-proceso"
                    ? () => abrirImprimir(em.id)
                    : undefined
                }
                onEscanear={
                  em.status === "programado" || em.status === "en-proceso"
                    ? () => abrirScanner(em.id)
                    : undefined
                }
              />
            ))}
          </div>
        )}
      </div>
    );
  }

  // ── Ver detalle (solo lectura) ──
  if (view === "ver" && activeEmbarque) {
    const total = activeEmbarque.productos.reduce((s, p) => s + calcTotal(p), 0);
    return (
      <div className="flex flex-col gap-5 p-7">
        <div className="flex items-center gap-3 mb-1">
          <button
            onClick={goBack}
            className="flex items-center justify-center size-9 rounded-[10px] border border-[#dce4e7] bg-white hover:bg-[#f4f7f8] transition-colors"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#172126"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <polyline points="15 18 9 12 15 6" />
            </svg>
          </button>
          <div>
            <p
              className="font-black text-[#172126] text-[22px]"
              style={{ fontFamily: "'Inter', sans-serif", fontWeight: 900 }}
            >
              {activeEmbarque.folio}
            </p>
            <p className="text-[13px] text-[#607078]" style={{ fontFamily: "'Inter', sans-serif" }}>
              {activeEmbarque.cliente} · {activeEmbarque.bodega}
            </p>
          </div>
          <Pill label={statusLabel(activeEmbarque.status)} s={activeEmbarque.status} />
        </div>

        <div className="grid grid-cols-2 gap-4">
          <SectionCard>
            <p
              className="font-bold text-[#172126] text-[14px] mb-3"
              style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
            >
              Productos
            </p>
            {activeEmbarque.productos.map((p) => (
              <div
                key={p.id}
                className="flex justify-between py-2 border-b border-[#f0f4f5] last:border-0"
              >
                <div>
                  <p
                    className="text-[13px] text-[#172126]"
                    style={{ fontFamily: "'Inter', sans-serif" }}
                  >
                    {p.nombre}
                  </p>
                  <p
                    className="text-[11px] text-[#607078]"
                    style={{ fontFamily: "'Inter', sans-serif" }}
                  >
                    {p.cantidad} {p.unidad} · {p.tarimasDeclaradas} tarimas
                  </p>
                </div>
                <p
                  className="text-[13px] font-bold text-[#16343f]"
                  style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
                >
                  $
                  {calcTotal(p).toLocaleString("es-MX", {
                    minimumFractionDigits: 2,
                  })}
                </p>
              </div>
            ))}
            <div className="flex justify-between pt-3 border-t border-[#dce4e7] mt-2">
              <p
                className="font-bold text-[#172126] text-[13px]"
                style={{ fontFamily: "'Inter', sans-serif" }}
              >
                Total
              </p>
              <p
                className="font-black text-[#16343f] text-[15px]"
                style={{ fontFamily: "'Inter', sans-serif", fontWeight: 900 }}
              >
                ${total.toLocaleString("es-MX", { minimumFractionDigits: 2 })}
              </p>
            </div>
          </SectionCard>

          <SectionCard>
            <p
              className="font-bold text-[#172126] text-[14px] mb-3"
              style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
            >
              Tarimas escaneadas ({activeEmbarque.tarimasEscaneadas.length})
            </p>
            <div className="flex flex-col gap-2 max-h-[200px] overflow-y-auto">
              {activeEmbarque.tarimasEscaneadas.length === 0 ? (
                <p
                  className="text-[13px] text-[#607078]"
                  style={{ fontFamily: "'Inter', sans-serif" }}
                >
                  Sin tarimas escaneadas.
                </p>
              ) : (
                activeEmbarque.tarimasEscaneadas.map((t, i) => (
                  <div
                    key={i}
                    className="flex justify-between py-1 border-b border-[#f0f4f5] last:border-0"
                  >
                    <p
                      className="text-[12px] font-bold text-[#172126]"
                      style={{ fontFamily: "'Inter', sans-serif" }}
                    >
                      {t.id}
                    </p>
                    <p
                      className="text-[11px] text-[#607078]"
                      style={{ fontFamily: "'Inter', sans-serif" }}
                    >
                      {t.productoNombre} ·{" "}
                      {Number.isFinite(t.cajas) ? `${t.cajas} cajas` : "Cantidad no disponible"}
                    </p>
                  </div>
                ))
              )}
            </div>
          </SectionCard>
        </div>

        {activeEmbarque.evidencePhotos.carrier && (
          <SectionCard>
            <p
              className="font-bold text-[#172126] text-[14px] mb-2"
              style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
            >
              Evidencia
            </p>
            <p className="text-[13px] text-[#607078]" style={{ fontFamily: "'Inter', sans-serif" }}>
              Transportista:{" "}
              <strong className="text-[#172126]">{activeEmbarque.evidencePhotos.carrier}</strong>
            </p>
          </SectionCard>
        )}
      </div>
    );
  }

  // ── Crear / editar ──
  if (!activeEmbarque) return null;

  return (
    <div className="flex flex-col gap-0 h-full">
      {/* Sub-header */}
      <div className="bg-white border-b border-[#dce4e7] px-7 py-3 flex items-center gap-3 shrink-0">
        <button
          onClick={goBack}
          className="flex items-center justify-center size-8 rounded-[8px] border border-[#dce4e7] bg-white hover:bg-[#f4f7f8] transition-colors"
        >
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="#172126"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <polyline points="15 18 9 12 15 6" />
          </svg>
        </button>
        <p
          className="text-[13px] font-bold text-[#607078]"
          style={{ fontFamily: "'Inter', sans-serif" }}
        >
          {activeEmbarque.id} ·{" "}
          {activeEmbarque.status === "programado" ? "Embarque programado" : "Embarque en proceso"}
        </p>
      </div>

      <div className="flex-1 overflow-auto p-7">
        {activeEmbarque.paso === 1 && (
          <Paso1
            embarque={activeEmbarque}
            onChange={updateActive}
            catalogoProductos={catalogoProductos}
            catalogoConversiones={effectiveConversiones}
            conversionSource={conversionSource}
            onInvoiceUpload={(file) => uploadAndPersistShipmentEvidence("invoice", file)}
            useFirestore={useFirestore}
            fsServices={fsServices}
            onNext={(withTarimas) => {
              const canonicalProducts =
                normalizeShipmentProducts(withTarimas.productos, catalogoProductos) ??
                withTarimas.productos;
              goNextPaso({ ...withTarimas, productos: canonicalProducts });
            }}
          />
        )}
        {activeEmbarque.paso === 2 && (
          <Paso2
            embarque={activeEmbarque}
            onChange={updateActive}
            onNext={() => goNextPaso()}
            useFirestore={useFirestore}
            fsServices={fsServices}
          />
        )}
        {activeEmbarque.paso === 3 && (
          <Paso3
            embarque={activeEmbarque}
            onChange={updateActive}
            onFinish={finishEmbarque}
            proveedores={catalogoProveedores}
            onUploadEvidence={uploadAndPersistShipmentEvidence}
            onPersistCarrier={persistShipmentCarrier}
            closeError={closeError}
            closing={closing}
          />
        )}
      </div>
    </div>
  );

  // ─── Modal Imprimir Etiquetas ──────────────────────────────────────────────
  if (imprimirEmbarqueId) {
    if (!activeEmbarque) return null;
    return (
      <>
        <div className="flex flex-col gap-0 h-full">
          {/* Sub-header */}
          <div className="bg-white border-b border-[#dce4e7] px-7 py-3 flex items-center gap-3 shrink-0">
            <button
              onClick={goBack}
              className="flex items-center justify-center size-8 rounded-[8px] border border-[#dce4e7] bg-white hover:bg-[#f4f7f8] transition-colors"
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="#172126"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <polyline points="15 18 9 12 15 6" />
              </svg>
            </button>
            <p
              className="text-[13px] font-bold text-[#607078]"
              style={{ fontFamily: "'Inter', sans-serif" }}
            >
              {activeEmbarque!.id} ·{" "}
              {activeEmbarque!.status === "programado"
                ? "Embarque programado"
                : "Embarque en proceso"}
            </p>
          </div>

          <div className="flex-1 overflow-auto p-7">
            {activeEmbarque!.paso === 1 && (
              <Paso1
                embarque={activeEmbarque!}
                onChange={updateActive}
                catalogoProductos={catalogoProductos}
                catalogoConversiones={effectiveConversiones}
                conversionSource={conversionSource}
                onInvoiceUpload={(file) => uploadAndPersistShipmentEvidence("invoice", file)}
                useFirestore={useFirestore}
                fsServices={fsServices}
                onNext={(withTarimas) => {
                  const canonicalProducts =
                    normalizeShipmentProducts(withTarimas.productos, catalogoProductos) ??
                    withTarimas.productos;
                  goNextPaso({ ...withTarimas, productos: canonicalProducts });
                }}
              />
            )}
            {activeEmbarque!.paso === 2 && (
              <Paso2
                embarque={activeEmbarque!}
                onChange={updateActive}
                onNext={() => goNextPaso()}
                useFirestore={useFirestore}
                fsServices={fsServices}
              />
            )}
            {activeEmbarque!.paso === 3 && (
              <Paso3
                embarque={activeEmbarque!}
                onChange={updateActive}
                onFinish={finishEmbarque}
                proveedores={catalogoProveedores}
                onUploadEvidence={uploadAndPersistShipmentEvidence}
                onPersistCarrier={persistShipmentCarrier}
                closeError={closeError}
                closing={closing}
              />
            )}
          </div>
        </div>

        <ImprimirEtiquetas
          embarqueId={imprimirEmbarqueId!}
          onClose={cerrarImprimir}
          onPrintComplete={cerrarImprimir}
        />

        {scannerEmbarqueId && (
          <ScannerTarimas
            embarqueId={scannerEmbarqueId!}
            onClose={cerrarScanner}
            onTarimaEscaneada={handleTarimaEscaneada}
            onEmbarqueCompletado={handleEmbarqueCompletado}
          />
        )}
      </>
    );
  }
}
