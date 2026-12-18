import { Timestamp } from "firebase/firestore";

export interface BaseDoc {
  id: string;
  createdAt: Timestamp;
  updatedAt?: Timestamp;
}

export interface PaginatedResult<T> {
  data: T[];
  lastDoc?: any;
  hasMore: boolean;
}

export interface QueryOptions {
  where?: Array<
    [
      string,
      (
        | "=="
        | "!="
        | ">"
        | ">="
        | "<"
        | "<="
        | "array-contains"
        | "array-contains-any"
        | "in"
        | "not-in"
      ),
      any,
    ]
  >;
  orderBy?: [string, "asc" | "desc"];
  limit?: number;
  startAfter?: any;
}

export type WhereFilterOp =
  | "=="
  | "!="
  | ">"
  | ">="
  | "<"
  | "<="
  | "array-contains"
  | "array-contains-any"
  | "in"
  | "not-in";

export interface UserMembershipDoc extends BaseDoc {
  organizationId: string;
  warehouseId?: string | null;
  /** Warehouses the member may access. Empty when no warehouse is assigned. */
  warehouseIds?: string[];
  userId: string;
  role:
    | "SUPER_ADMIN"
    | "ADMIN"
    | "SUPERVISOR"
    | "AUDITOR"
    | "OPERATOR"
    | "GERENTE_ALMACEN"
    | "AUXILIAR_ALMACENISTA"
    | "ALMACENISTA";
  status: "ACTIVE" | "INACTIVE";
}

export interface WarehouseDoc extends BaseDoc {
  organizationId: string;
  code: string;
  name: string;
  location?: string;
  manager?: string;
  active?: boolean;
}

export interface SupplierDoc extends BaseDoc {
  organizationId: string;
  code: string;
  name: string;
  tipo: "mercancia" | "logistica";
  contact?: string;
  phone?: string;
  email?: string;
  address?: string;
}

export interface ProductDoc extends BaseDoc {
  organizationId: string;
  sku: string;
  name: string;
  unit: string;
  lotControlled: boolean;
  expiryControlled: boolean;
  conversionFactor?: number;
  supplierCodes?: string[];
  category?: string;
}

/** UI/catalog product shape shared by reception and configuration screens. */
export interface Producto {
  id: string;
  nombre: string;
  sku?: string;
  categoria?: string;
  unidad?: "cajas" | "piezas" | "kg";
  activo?: boolean;
  codigosProveedor?: string[];
}

export interface ConversionDoc extends BaseDoc {
  organizationId: string;
  productName: string;
  piecesPerBox: number;
  boxesPerPallet: number;
  weightKgPerBox?: string;
}

/** Conversión para Etiquetado (collection conversiones) - métrica universal: cajas */
export interface LabelingConversionDoc extends BaseDoc {
  productId: string;
  warehouseId: string; // "piloto-1" | "wh_tehuacan_1" | "global"
  boxesPerPalletIn: number; // Cajas por tarima ENTRADA (recepción)
  boxesPerPalletOut: number; // Cajas por tarima SALIDA (etiquetado)
  unit: "cajas"; // FIJO - métrica universal
  approvedBy: string; // UID aprobador (GERENTE_ALMACEN|ADMIN|SUPER_ADMIN)
  approvedAt: Timestamp;
  effectiveFrom: Timestamp;
  effectiveTo: Timestamp | null;
  version: number;
}

export interface PurchaseOrderDoc extends BaseDoc {
  organizationId: string;
  warehouseId: string;
  supplierId: string;
  number: string;
  status: "DRAFT" | "OPEN" | "RECEIVED" | "CLOSED" | "CANCELLED";
  lines: PurchaseOrderLine[];
}

export interface PurchaseOrderLine {
  productId: string;
  orderedQuantity: number;
  unit: string;
}

export interface ReceptionDoc extends BaseDoc {
  version?: number;
  organizationId: string;
  warehouseId: string;
  evidenceId?: string;
  folio?: string;
  scheduledDate?: string;
  purchaseOrderId?: string;
  purchaseOrderNumber?: string;
  supplierId?: string;
  supplierCode?: string;
  supplierName?: string;
  logisticsProvider?: string;
  productName?: string;
  palletCount?: number;
  plannedPallets?: PlannedReceptionPallet[];
  status: "DRAFT" | "IN_PROGRESS" | "CONFIRMED" | "CANCELLED";
  hiddenAt?: Timestamp;
  cancelledFromStatus?: "DRAFT";
  operationId: string;
  receivedAt?: Timestamp;
  actorUserId: string;
  draftExpiresAt?: Timestamp;
  evidencePhotos?: {
    trailer?: string;
    product?: string;
    documentation?: string;
    purchaseOrder?: string;
    supplierInvoice?: string;
  };
  invoicePreviewPath?: string;
  invoicePreviewUrl?: string;
}

export interface PlannedReceptionPalletDraft {
  palletNumber: number;
  lineIndex: number;
  productId: string;
  productName: string;
  quantity: number;
  unit: string;
}

export interface PlannedReceptionPallet extends PlannedReceptionPalletDraft {
  /** Total pallets in the stable reception plan; display metadata only. */
  palletCount?: number;
  receivedQuantity?: number;
  palletId?: string;
  receptionId?: string;
  qrIdentifier: string;
  status: "PLANNED" | "IN_CAPTURE" | "ACTIVE" | "RECEIVED";
  activated?: boolean;
  lot?: string;
  expiryDate?: string;
  captureUpdatedAt?: Timestamp;
  activatedAt?: Timestamp;
}

export type ReceptionCreateInput = Omit<
  ReceptionDoc,
  "id" | "createdAt" | "updatedAt" | "organizationId" | "plannedPallets"
> & {
  plannedPallets?: PlannedReceptionPalletDraft[];
};

export interface ReceptionLineDoc extends BaseDoc {
  receptionId: string;
  productId: string;
  quantity: number;
  unit: string;
  lot?: string;
  expiryDate?: Timestamp;
  palletsCreated: number;
}

export interface PalletDoc extends BaseDoc {
  organizationId: string;
  warehouseId: string;
  receptionId: string;
  palletNumber?: number;
  qrIdentifier: string;
  shipmentId?: string;
  status:
    | "CREATED"
    | "RECEIVED"
    | "STORED"
    | "IN_LABELING"
    | "LABELED"
    | "DAMAGED"
    | "BLOCKED"
    | "RESIDUAL"
    | "OUTPUT";
  productId: string;
  quantity: number; // Cajas (métrica universal)
  unit: string; // "cajas"
  location?: string;
  lot?: string;
  expiryDate?: Timestamp;

  // === NUEVOS CAMPOS DE LINAJE ===
  palletKind: "STANDARD" | "RESIDUAL" | "OUTPUT"; // Tipo de tarima
  createdFrom: "RECEPTION" | "LABELING" | "RESIDUAL" | "SPLIT"; // Origen
  sourcePalletIds: string[]; // IDs de tarimas fuente (trazabilidad)
  originProcessId: string; // batchId (si createdFrom=LABELING) o receptionId
  parentPalletId?: string; // Si fue split de otra tarima

  // Para residuales
  residualReason?: "SOBRANTE" | "FRACCIONAMIENTO" | "RECONCILIACION";

  // Para output pallets
  outputBatchId?: string; // batchId que la generó
  outputSequence?: number; // Secuencia en el batch
}

export interface InventoryMovementDoc extends BaseDoc {
  organizationId: string;
  warehouseId: string;
  palletId?: string;
  productId: string;
  movementType: "RECEIPT" | "TRANSFER" | "ADJUSTMENT" | "SHIPMENT";
  direction?: "IN" | "OUT";
  quantity: number;
  unit: string;
  lot?: string;
  expiryDate?: Timestamp;
  operationId: string;
  actorUserId: string;
  occurredAt: Timestamp;
}

export interface ShipmentDoc extends BaseDoc {
  organizationId: string;
  warehouseId: string;
  clientName: string;
  status: "PROGRAMMED" | "IN_PROGRESS" | "COMPLETED" | "CANCELLED";
  lines: ShipmentLine[];
  evidencePhotos?: {
    loadedTrailer?: string[];
    trailerBox?: string;
    internalSeal?: string;
    externalSeal?: string;
    signedDocument?: string;
    invoice?: string;
    carrier?: string;
  };
}

export interface ShipmentLine {
  productId: string;
  /**
   * The declared PALLET count. The backend contract requires
   * `palletsScanned.length === quantity`.
   */
  quantity: number;
  unit: string;
  palletsScanned: string[];
  /**
   * The operator-entered commercial quantity, expressed in `unit`.
   * It is NOT the declared pallet count of `quantity`.
   */
  cantidad?: number;
  /**
   * The operator-entered unit price. It is NOT the declared pallet count of
   * `quantity`.
   */
  precioUnitario?: number;
  /**
   * The canonical requested box quantity for this line.
   * This is the authoritative value that scanned pallet boxes are compared against.
   * It is separate from `quantity` (pallet count) and `cantidad` (commercial quantity in `unit`).
   * If missing or ambiguous (legacy records), completion is rejected with a recoverable error.
   */
  requestedBoxes?: number;
}

export interface AuditEventDoc extends BaseDoc {
  organizationId: string;
  warehouseId?: string;
  entityType: string;
  entityId: string;
  action: string;
  actorUserId: string;
  operationId?: string;
  metadata?: string;
  occurredAt: Timestamp;
}

export interface LotCaducidadDoc extends BaseDoc {
  // e.g., "Dec-26"
  organizationId: string;
  warehouseId: string;
  productId: string;
  productName: string;
  lot: string;
  expiryDate: Timestamp;
  monthKey: string;
  cajas: number;
}
