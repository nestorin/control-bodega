import { useState, useRef, useEffect, useMemo } from "react";
import { isFeatureEnabled } from "@/config/featureFlags";
import { db } from "@/lib/firebase";
import { createFirestoreServices } from "@/services/firestore";
import type { ReceptionDoc } from "@/services/firestore/types";
import { useAuthorization, isPermissionDenied } from "@/hooks/useAuthorization";
import { useWarehouseScope } from "@/hooks/useWarehouseScope";
import { mergeById } from "@/utils/mergeById";
import { WarehouseSelector } from "@/components/inventario/WarehouseSelector";
import { Panel, StatusBadge, TouchTarget } from "@/components/ui";
import { useReceptionContext, useUIContext } from "@/context";
import { mapReceptionListItem } from "@/domains/reception/receptionLifecycle";
import {
  loadReceptionDataForResume,
  mapReceptionDocToReceptionData,
  resolveResumeTarget,
  type ResumeTargetScreen,
} from "@/domains/reception/receptionResume";
import type { ReceptionData } from "@/types";
import { QRCodeSVG } from "qrcode.react";
import { downloadTarimaQrBatch } from "@/services/tarimaQrDownload";
import "./Recepciones.css";
import { useNavigate } from "react-router-dom";

const imgIndicador = "/assets/08d70.svg";
const imgIndicadorRed = "/assets/9d6fd.svg";

const ORG_ID = "org_exepa_001";

/**
 * The cause of a failed reception resume. Every cause has its own message:
 * a missing data service is not a permissions problem, and a Firestore denial
 * is not a warehouse-scope problem.
 */
export type ResumeFailureSource = "service" | "warehouse" | "read" | "update";

/** The user-facing message for a failed reception resume. */
export function describeResumeFailure(source: ResumeFailureSource): string {
  switch (source) {
    case "service":
      return "El servicio de datos no está disponible. Recargá la página e intentá de nuevo.";
    case "warehouse":
      return "Conectate con permisos de almacén para continuar una recepción.";
    case "update":
      return "No pudiste avanzar esta recepción: tus permisos no permiten modificarla. Pedile a un administrador que revise tu acceso.";
    case "read":
      return "No pudiste consultar esta recepción: tus permisos no permiten leerla. Pedile a un administrador que revise tu acceso.";
  }
}

const RESUME_FAILURE_SOURCE = "resumeFailureSource";

/** An error that carries the cause of the failure to the message mapper. */
function resumeFailure(source: ResumeFailureSource): Error {
  return Object.assign(new Error(describeResumeFailure(source)), {
    [RESUME_FAILURE_SOURCE]: source,
  });
}

/**
 * Maps a failure to the message shown to the user. A Firestore permission
 * denial is reported against the operation that caused it; every other error
 * keeps its own message.
 */
export function describeResumeError(error: unknown, fallbackSource: ResumeFailureSource): string {
  const source = (error as Record<string, unknown> | null | undefined)?.[RESUME_FAILURE_SOURCE];
  if (typeof source === "string") {
    return describeResumeFailure(source as ResumeFailureSource);
  }
  if (isPermissionDenied(error)) {
    return describeResumeFailure(fallbackSource);
  }
  if (error instanceof Error) {
    return error.message;
  }
  return "No se pudo continuar la recepción.";
}

interface ReceptionView {
  id: string;
  displayId?: string;
  proveedor: string;
  producto: string;
  tarimas: number;
  fecha: string;
  estado: string;
  incidencias: number;
  color: string;
  bg: string;
  img: string;
  canResume?: boolean;
  rawStatus?: ReceptionDoc["status"];
  hidden?: boolean;
  /** Warehouse the reception belongs to. */
  warehouseId?: string;
}

type ReceptionMutation = "DELETE_DRAFT" | "CANCEL" | "RESTORE" | "HIDE" | "SHOW";
type ReceptionMutationOptions = Awaited<
  ReturnType<ReturnType<typeof createFirestoreServices>["receptions"]["mutationOptions"]>
>;

const MUTATION_LABELS: Record<ReceptionMutation, string> = {
  DELETE_DRAFT: "Eliminar borrador",
  CANCEL: "Cancelar borrador",
  RESTORE: "Restaurar borrador",
  HIDE: "Ocultar",
  SHOW: "Mostrar",
};

function toReceptionView(reception: ReceptionDoc): ReceptionView {
  const mapped = mapReceptionListItem(reception);
  const status = reception.status;
  return {
    id: mapped.id,
    displayId: mapped.displayId,
    proveedor: mapped.supplier,
    producto: mapped.product,
    tarimas: mapped.palletCount,
    fecha: mapped.date,
    canResume: mapped.canResume,
    rawStatus: status,
    hidden: !!reception.hiddenAt,
    warehouseId: reception.warehouseId,
    estado:
      status === "CONFIRMED"
        ? "Completada"
        : status === "IN_PROGRESS"
          ? "En proceso"
          : status === "CANCELLED"
            ? "Cancelada"
            : "Borrador",
    incidencias: 0,
    color: status === "CONFIRMED" ? "#16845b" : status === "IN_PROGRESS" ? "#3276a8" : "#c54b45",
    bg: status === "CONFIRMED" ? "#e2f5ec" : status === "IN_PROGRESS" ? "#e7f0f2" : "#fce9e7",
    img: status === "CONFIRMED" || status === "IN_PROGRESS" ? imgIndicador : imgIndicadorRed,
  };
}

// Fallback local data for when feature flag is OFF
const recepcionesLocal = [
  {
    id: "OC-24891",
    proveedor: "Distribuidora del Norte",
    producto: "Coca Cola 600ml c/24",
    tarimas: 20,
    fecha: "19 Sep 2026",
    estado: "Completada",
    incidencias: 2,
    color: "#16845b",
    bg: "#e2f5ec",
    img: imgIndicador,
  },
  {
    id: "OC-24850",
    proveedor: "Comercial Preciado",
    producto: "Sabritas Clásicas 45g c/30",
    tarimas: 12,
    fecha: "18 Sep 2026",
    estado: "En proceso",
    incidencias: 0,
    color: "#3276a8",
    bg: "#e7f0f2",
    img: imgIndicador,
  },
  {
    id: "OC-24830",
    proveedor: "Logística Veloz",
    producto: "Lala Leche 1L c/12",
    tarimas: 8,
    fecha: "17 Sep 2026",
    estado: "Con incidencia",
    incidencias: 1,
    color: "#c54b45",
    bg: "#fce9e7",
    img: imgIndicadorRed,
  },
  {
    id: "OC-24810",
    proveedor: "Distribuidora del Norte",
    producto: "Bimbo Pan Blanco 680g",
    tarimas: 15,
    fecha: "16 Sep 2026",
    estado: "Completada",
    incidencias: 0,
    color: "#16845b",
    bg: "#e2f5ec",
    img: imgIndicador,
  },
  {
    id: "OC-24790",
    proveedor: "Proveedor Central",
    producto: "Gamesa Galletas Saladas 90g c/20",
    tarimas: 6,
    fecha: "15 Sep 2026",
    estado: "Completada",
    incidencias: 0,
    color: "#16845b",
    bg: "#e2f5ec",
    img: imgIndicador,
  },
  {
    id: "OC-24760",
    proveedor: "Comercial Preciado",
    producto: "Pepsi 2L c/6",
    tarimas: 22,
    fecha: "14 Sep 2026",
    estado: "Con incidencia",
    incidencias: 3,
    color: "#c54b45",
    bg: "#fce9e7",
    img: imgIndicadorRed,
  },
];

const menuItems = [
  {
    label: "Editar",
    icon: (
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
        <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
        <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
      </svg>
    ),
    color: "#172126",
  },
  {
    label: "Imprimir QRs",
    icon: (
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
        <polyline points="6 9 6 2 18 2 18 9" />
        <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
        <rect x="6" y="14" width="12" height="8" />
      </svg>
    ),
    color: "#172126",
  },
  {
    label: "Descargar QR",
    icon: (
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
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
        <polyline points="7 10 12 15 17 10" />
        <line x1="12" y1="15" x2="12" y2="3" />
      </svg>
    ),
    color: "#172126",
  },
  {
    label: "Borrar",
    icon: (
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
        <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
        <path d="M10 11v6M14 11v6" />
        <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
      </svg>
    ),
    color: "#c54b45",
  },
];

function RowMenu({
  canEdit,
  onEdit,
  onPrint,
  onDownload,
  canManage,
  options,
  optionsLoading,
  onOpen,
  onMutation,
}: {
  canEdit: boolean;
  onEdit: () => void;
  onPrint: () => void;
  onDownload: () => void;
  canManage: boolean;
  options?: ReceptionMutationOptions;
  optionsLoading: boolean;
  onOpen: () => void;
  onMutation: (action: ReceptionMutation) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function handler(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  const items = [
    ...(canEdit
      ? [
          {
            ...menuItems[0],
            action: () => {
              setOpen(false);
              onEdit();
            },
          },
        ]
      : []),
    {
      ...menuItems[1],
      action: () => {
        setOpen(false);
        onPrint();
      },
    },
    {
      ...menuItems[2],
      action: () => {
        setOpen(false);
        onDownload();
      },
    },
    ...(canManage && options
      ? (
          [
            ["HIDE", options.canHide],
            ["SHOW", options.canShow],
            ["CANCEL", options.canCancel],
            ["RESTORE", options.canRestore],
            ["DELETE_DRAFT", options.canDelete],
          ] as const
        )
          .filter(([, allowed]) => allowed)
          .map(([action]) => ({
            ...menuItems[3],
            label: MUTATION_LABELS[action],
            action: () => {
              setOpen(false);
              onMutation(action);
            },
          }))
      : []),
  ];

  return (
    <div ref={ref} className="relative" onClick={(e) => e.stopPropagation()}>
      <TouchTarget
        type="button"
        onClick={() => {
          if (!open && canManage) onOpen();
          setOpen((v) => !v);
        }}
        className="!min-h-8 !min-w-8 size-8 rounded-lg hover:bg-[#edf1f3] transition-colors text-[#607078]"
        title="Opciones"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
          <circle cx="12" cy="5" r="1.5" />
          <circle cx="12" cy="12" r="1.5" />
          <circle cx="12" cy="19" r="1.5" />
        </svg>
      </TouchTarget>

      {open && (
        <div className="absolute right-0 top-10 z-50 bg-white border border-[#dce4e7] rounded-[14px] shadow-[0px_12px_28px_rgba(22,52,63,0.14)] overflow-hidden min-w-[160px]">
          {canManage && optionsLoading && <p className="px-4 py-2 text-xs">Cargando acciones…</p>}
          {items.map((item, i) => (
            <button
              key={item.label}
              onClick={item.action}
              className={`flex items-center gap-3 w-full px-4 py-3 text-left hover:bg-[#f4f7f8] transition-colors ${
                i < items.length - 1 ? "border-b border-[#edf1f3]" : ""
              }`}
            >
              <span style={{ color: item.color }}>{item.icon}</span>
              <span
                className="text-[13px]"
                style={{
                  fontFamily: "'Inter', sans-serif",
                  fontWeight: 600,
                  color: item.color,
                }}
              >
                {item.label}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function DeleteModal({
  id,
  action,
  busy,
  onConfirm,
  onCancel,
}: {
  id: string;
  action: ReceptionMutation;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={{ background: "rgba(22,52,63,0.45)", backdropFilter: "blur(4px)" }}
      onClick={onCancel}
    >
      <div
        className="bg-white rounded-[24px] shadow-[0px_24px_48px_rgba(22,52,63,0.2)] p-8 flex flex-col gap-6 items-center"
        style={{ width: 360 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-col items-center gap-3">
          <div
            className="bg-[#fce9e7] rounded-full flex items-center justify-center"
            style={{ width: 56, height: 56 }}
          >
            <svg
              width="24"
              height="24"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#c54b45"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <polyline points="3 6 5 6 21 6" />
              <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
              <path d="M10 11v6M14 11v6" />
              <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
            </svg>
          </div>
          <p
            className="font-extrabold text-[#172126] text-[18px] text-center"
            style={{
              fontFamily: "'Inter', sans-serif",
              fontWeight: 800,
              margin: 0,
            }}
          >
            ¿{MUTATION_LABELS[action].toLowerCase()}?
          </p>
          <p
            className="text-[#607078] text-[14px] text-center"
            style={{
              fontFamily: "'Inter', sans-serif",
              fontWeight: 400,
              margin: 0,
              lineHeight: 1.5,
            }}
          >
            {action === "DELETE_DRAFT"
              ? "Se eliminará definitivamente el borrador"
              : `Se aplicará ${MUTATION_LABELS[action].toLowerCase()} a`}{" "}
            <strong style={{ color: "#172126" }}>{id}</strong>.
          </p>
        </div>
        <div className="flex gap-3 w-full">
          <button
            onClick={onCancel}
            disabled={busy}
            className="flex-1 h-12 rounded-[12px] border border-[#dce4e7] bg-white hover:bg-[#f8fafb] transition-colors"
            style={{
              fontFamily: "'Inter', sans-serif",
              fontSize: 14,
              fontWeight: 700,
              color: "#172126",
              cursor: "pointer",
            }}
          >
            Cancelar
          </button>
          <button
            onClick={onConfirm}
            disabled={busy}
            className="flex-1 h-12 rounded-[12px] border-none hover:opacity-90 transition-opacity"
            style={{
              fontFamily: "'Inter', sans-serif",
              fontSize: 14,
              fontWeight: 700,
              color: "white",
              background: "#c54b45",
              cursor: "pointer",
            }}
          >
            {busy ? "Guardando…" : `Sí, ${MUTATION_LABELS[action].toLowerCase()}`}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function Recepciones({
  onSelectTarima,
  onEdit,
  onResume,
}: {
  onSelectTarima?: (recId: string) => void;
  onEdit?: (id: string) => void;
  onResume?: (id: string) => void;
}) {
  const routerNavigate = useNavigate();
  const { navigate, editReception, setCurrentReception, transition } = useReceptionContext();
  const { closeSidebarOnMobile } = useUIContext();

  const { canQuery, canAccessWarehouse, hasAnyRole, user, profile } = useAuthorization();
  const { accessibleWarehouseIds, warehouseScopeKey } = useWarehouseScope();
  const useFirestore = isFeatureEnabled("USE_FIRESTORE_RECEPCIONES") && !!db && canQuery;
  const canManage = useFirestore && hasAnyRole(["ADMIN", "SUPER_ADMIN"]);

  // A member without warehouses has no scope: there is no default fallback.
  const canQueryAnyWarehouse = useFirestore && accessibleWarehouseIds.length > 0;

  // Warehouse selector state
  const [selectedWarehouse, setSelectedWarehouse] = useState<string>("all");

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

  // Firestore services — initialize lazily when canQuery becomes true so we
  // don't get stuck with null if the profile resolved after the first render.
  const [fsServices, setFsServices] = useState<ReturnType<typeof createFirestoreServices> | null>(
    null,
  );

  useEffect(() => {
    if (useFirestore && db && !fsServices) {
      setFsServices(createFirestoreServices(db, ORG_ID));
    }
  }, [useFirestore, db, fsServices]);

  // Local state (fallback)
  const [listaLocal, setListaLocal] = useState<ReceptionView[]>(recepcionesLocal);
  const [mutationTarget, setMutationTarget] = useState<{
    id: string;
    action: ReceptionMutation;
  } | null>(null);
  const [mutationBusy, setMutationBusy] = useState(false);
  const [optionsBusy, setOptionsBusy] = useState<string | null>(null);
  const [mutationOptions, setMutationOptions] = useState<Record<string, ReceptionMutationOptions>>(
    {},
  );
  const [loadingFs, setLoadingFs] = useState(false);
  const [errorFs, setErrorFs] = useState<string | null>(null);
  const [qrActionError, setQrActionError] = useState<string | null>(null);
  const [qrActionBusy, setQrActionBusy] = useState<string | null>(null);
  const [resumeBusyId, setResumeBusyId] = useState<string | null>(null);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const [qrPrintSet, setQrPrintSet] = useState<{ folio: string; identifiers: string[] } | null>(
    null,
  );

  // Estados de filtro
  const [searchText, setSearchText] = useState("");
  const [filterEstado, setFilterEstado] = useState<
    "todos" | "Completada" | "En proceso" | "Con incidencia" | "Borrador" | "Cancelada" | "Oculta"
  >("todos");

  // Load Firestore data when feature flag is enabled
  useEffect(() => {
    if (!canQueryAnyWarehouse || !fsServices) return;

    setLoadingFs(true);
    setErrorFs(null);

    if (queryWarehouseIds.length === 0) {
      // No accessible warehouse: there is nothing to query.
      setListaLocal([]);
      setLoadingFs(false);
      return;
    }

    const loadReceptions = async () => {
      const results = await Promise.allSettled(
        queryWarehouseIds.map((warehouseId) => fsServices.receptions.getByWarehouse(warehouseId)),
      );

      const fulfilled = results.filter(
        (result): result is PromiseFulfilledResult<{ data: ReceptionDoc[]; lastDoc?: any; hasMore: boolean }> =>
          result.status === "fulfilled",
      );

      if (fulfilled.length === 0) {
        const rejection = results.find((result) => result.status === "rejected");
        const reason = rejection && rejection.status === "rejected" ? rejection.reason : null;
        console.error("Error loading receptions:", reason);
        setErrorFs(
          isPermissionDenied(reason)
            ? "No tenés permisos para consultar las recepciones de tus almacenes."
            : reason instanceof Error
              ? reason.message
              : "No se pudieron consultar las recepciones.",
        );
        setLoadingFs(false);
        return;
      }

      // Partial failures keep the successful warehouses visible.
      const allReceptions = mergeById(
        fulfilled.flatMap((result) => (result.value as { data: ReceptionDoc[] }).data)
      );
      setListaLocal(allReceptions.map(toReceptionView));
      setLoadingFs(false);
    };

    void loadReceptions();
    // `queryWarehouseIds` is content-keyed through the scope key, so a fresh
    // array identity with the same content does not retrigger the read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canQueryAnyWarehouse, fsServices, warehouseScopeKey, selectedWarehouse]);

  useEffect(() => {
    if (!qrPrintSet) return;
    const timer = window.setTimeout(() => window.print(), 100);
    return () => window.clearTimeout(timer);
  }, [qrPrintSet]);

  // The warehouse-scoped server read populates this list when Firestore is enabled.
  const lista = listaLocal;

  // Lista filtrada
  const listaFiltrada = lista.filter((rec) => {
    const matchesSearch =
      searchText === "" ||
      (rec.displayId || rec.id || "").toLowerCase().includes(searchText.toLowerCase()) ||
      (rec.proveedor || "").toLowerCase().includes(searchText.toLowerCase()) ||
      (rec.producto || "").toLowerCase().includes(searchText.toLowerCase());
    const matchesEstado =
      filterEstado === "todos"
        ? !rec.hidden && rec.estado !== "Cancelada"
        : filterEstado === "Oculta"
          ? !!rec.hidden
          : !rec.hidden && rec.estado === filterEstado;
    const matchesWarehouse = selectedWarehouse === "all" || rec.warehouseId === selectedWarehouse;
    return matchesSearch && matchesEstado && matchesWarehouse;
  });

  async function handleReceptionQrAction(recId: string, action: "print" | "download") {
    setQrActionBusy(recId);
    setQrActionError(null);
    try {
      if (!fsServices || !canQueryAnyWarehouse) {
        throw new Error(
          "Conectate con permisos de almacén para acceder a los QR de esta recepción.",
        );
      }
      const reception = await fsServices.receptions.getById(recId);
      if (!reception) throw new Error("No se encontró la recepción seleccionada.");

      const registeredPallets = await fsServices.pallets.getByReception(reception.id, [
        reception.warehouseId,
      ]);
      const identifiers = [
        ...new Set([
          ...registeredPallets.map((pallet) => pallet.qrIdentifier),
          ...(reception.plannedPallets ?? []).map((pallet) => pallet.qrIdentifier),
        ]),
      ].sort((left, right) => {
        const leftNumber = Number(left.match(/-(\d+)$/)?.[1] ?? 0);
        const rightNumber = Number(right.match(/-(\d+)$/)?.[1] ?? 0);
        return leftNumber - rightNumber || left.localeCompare(right);
      });
      const expectedCount = reception.palletCount ?? reception.plannedPallets?.length;
      if (identifiers.length === 0) throw new Error("Esta recepción todavía no tiene códigos QR.");
      if (expectedCount && identifiers.length < expectedCount) {
        throw new Error(
          "No se cargaron todos los códigos QR. Revisá la conexión e intentá nuevamente.",
        );
      }

      const folio = reception.folio || reception.purchaseOrderNumber || reception.id;
      if (action === "print") setQrPrintSet({ folio, identifiers });
      else await downloadTarimaQrBatch(identifiers, folio);
    } catch (error) {
      setQrActionError(error instanceof Error ? error.message : "No se pudieron procesar los QR.");
    } finally {
      setQrActionBusy(null);
    }
  }

  async function navigateToReception(
    recId: string,
    intent: ResumeTargetScreen | "resume",
  ): Promise<void> {
    setResumeBusyId(recId);
    setResumeError(null);

    // Tracks the operation that failed so a permission denial is reported
    // against the operation that actually caused it.
    let failureSource: ResumeFailureSource = "read";

    try {
      if (!fsServices) {
        throw resumeFailure("service");
      }

      const doc = await fsServices.receptions.getById(recId);
      if (!doc) throw new Error("No se encontró la recepción seleccionada.");

      // Check access to the reception's actual warehouse
      const receptionWarehouseId = doc.warehouseId;
      const canAccessReceptionWarehouse = canAccessWarehouse(receptionWarehouseId);
      if (!canAccessReceptionWarehouse) {
        throw resumeFailure("warehouse");
      }

      let target: ResumeTargetScreen | null = null;
      let mergedData: ReceptionData | null = null;

      if (intent === "editar-recepcion") {
        target = intent;
        failureSource = "read";
        mergedData = await loadReceptionDataForResume(fsServices, recId, [receptionWarehouseId]);
      } else {
        failureSource = "read";
        // The merged data carries the REAL pallet statuses, read from the
        // pallets/ subcollection. They are more reliable than the document
        // array, which the capture flow does not update.
        mergedData = await loadReceptionDataForResume(fsServices, recId, [receptionWarehouseId]);
        const plannedPallets = mergedData.plannedPallets?.length
          ? mergedData.plannedPallets
          : doc.plannedPallets;
        target = intent === "resume" ? resolveResumeTarget(doc.status, plannedPallets) : intent;

        // A no-plan draft routes to the editor without changing its status.
        // All other draft resumes enter capture and must advance first.
        if (doc.status === "DRAFT" && target !== "editar-recepcion") {
          const actorUserId = user?.uid ?? profile?.userId ?? "";
          if (!actorUserId) {
            throw new Error("No hay una sesión iniciada para continuar la recepción.");
          }
          failureSource = "update";
          await fsServices.receptions.advanceToInProgress(
            doc.id,
            actorUserId,
            `op-resume-${Date.now()}`,
          );
        }
      }

      if (!target) {
        throw new Error("La recepción seleccionada no se puede reanudar.");
      }

      if (target === "editar-recepcion") {
        editReception(doc.id, { ...doc, ...(mergedData ?? {}) } as unknown as ReceptionData);
      } else {
        setCurrentReception(mergedData);
        transition("pallets");
        if (target === "completada") {
          // The confirmation button lives on the completed screen, and the
          // phase machine only accepts "pallets" -> "finalDocument" ->
          // "completed". `setCurrentReception` reset the phase to "planning".
          transition("finalDocument");
          transition("completed");
        }
      }

      navigate(target, "recepciones");
      routerNavigate(`/${target}`, { replace: true });
      closeSidebarOnMobile();
    } catch (error) {
      // The original error is always logged: the message shown to the user is
      // a summary, the console keeps the cause.
      console.error("[Recepciones] No se pudo continuar la recepción", error);
      setResumeError(describeResumeError(error, failureSource));
    } finally {
      setResumeBusyId((currentId) => (currentId === recId ? null : currentId));
    }
  }

  function handleSelectTarima(recId: string) {
    if (onSelectTarima) {
      onSelectTarima(recId);
      return;
    }
    void navigateToReception(recId, "editar-recepcion");
  }

  function handleEdit(recId: string) {
    if (onEdit) {
      onEdit(recId);
      return;
    }
    void navigateToReception(recId, "editar-recepcion");
  }

  function handleResume(recId: string) {
    if (onResume) {
      onResume(recId);
      return;
    }
    void navigateToReception(recId, "resume");
  }

  async function loadMutationOptions(receptionId: string) {
    if (!canManage || !fsServices) return;
    setOptionsBusy(receptionId);
    setErrorFs(null);
    try {
      const options = await fsServices.receptions.mutationOptions(receptionId);
      setMutationOptions((previous) => ({ ...previous, [receptionId]: options }));
    } catch (error) {
      setErrorFs(error instanceof Error ? error.message : "No se pudieron cargar las acciones.");
    } finally {
      setOptionsBusy(null);
    }
  }

  async function confirmMutation() {
    if (!mutationTarget || !canManage || !fsServices || mutationBusy) return;
    setMutationBusy(true);
    setErrorFs(null);
    try {
      await fsServices.receptions.mutateReception(
        mutationTarget.id,
        mutationTarget.action,
        crypto.randomUUID(),
      );
      setMutationTarget(null);
      setMutationOptions((previous) => {
        const next = { ...previous };
        delete next[mutationTarget.id];
        return next;
      });
      // Refresh from all accessible warehouses
      const allReceptions: any[] = [];
      for (const warehouseId of accessibleWarehouseIds) {
        const warehouseReceptions = await fsServices.receptions.getByWarehouse(warehouseId);
        allReceptions.push(...(warehouseReceptions as { data: ReceptionDoc[] }).data);
      }
      setListaLocal(allReceptions.map(toReceptionView));
    } catch (error) {
      setErrorFs(error instanceof Error ? error.message : "No se pudo actualizar la recepción.");
    } finally {
      setMutationBusy(false);
    }
  }

  return (
    <>
      {mutationTarget && (
        <DeleteModal
          id={mutationTarget.id}
          action={mutationTarget.action}
          busy={mutationBusy}
          onConfirm={() => void confirmMutation()}
          onCancel={() => setMutationTarget(null)}
        />
      )}
      {qrActionError && (
        <div
          role="alert"
          className="mx-4 mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 md:mx-7"
        >
          {qrActionError}
          <button type="button" className="ml-3 underline" onClick={() => setQrActionError(null)}>
            Cerrar
          </button>
        </div>
      )}
      {resumeError && (
        <div
          role="alert"
          className="mx-4 mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 md:mx-7"
        >
          {resumeError}
          <button type="button" className="ml-3 underline" onClick={() => setResumeError(null)}>
            Cerrar
          </button>
        </div>
      )}
      {qrActionBusy && (
        <div role="status" className="mx-4 mt-3 text-sm font-semibold text-[#3276a8] md:mx-7">
          Preparando códigos QR de {qrActionBusy}…
        </div>
      )}
      {qrPrintSet && (
        <div id="reception-list-qr-print" aria-hidden="true">
          {Array.from({ length: Math.ceil(qrPrintSet.identifiers.length / 4) }, (_, page) => (
            <section className="reception-list-qr-page" key={page}>
              {qrPrintSet.identifiers.slice(page * 4, page * 4 + 4).map((identifier) => {
                const number = Number(identifier.match(/-(\d+)$/)?.[1]) || 1;
                return (
                  <article className="reception-list-qr-label" key={identifier}>
                    <QRCodeSVG value={identifier} size={210} level="H" marginSize={2} />
                    <strong>
                      Tarima {number} de {qrPrintSet.identifiers.length}
                    </strong>
                    <span>{qrPrintSet.folio}</span>
                    <span>{identifier}</span>
                  </article>
                );
              })}
            </section>
          ))}
        </div>
      )}
      <div className="flex flex-col gap-5 items-start p-4 md:p-7 size-full overflow-y-auto">
        <div className="flex items-center justify-between w-full">
          <div className="flex gap-3 items-center">
            <div className="bg-white border border-[#dce4e7] flex h-10 items-center px-4 rounded-[10px] gap-2">
              <span className="text-[#607078] text-[13px]">🔍</span>
              <input
                type="text"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                placeholder="Buscar recepción..."
                className="bg-transparent outline-none text-[13px] w-[200px] text-[#172126] placeholder-[#607078]"
                style={{ fontFamily: "'Inter', sans-serif", fontWeight: 400 }}
              />
            </div>
            <div className="bg-white border border-[#dce4e7] flex h-10 items-center px-4 rounded-[10px] relative">
              <select
                aria-label="Filtrar por estado"
                value={filterEstado}
                onChange={(e) =>
                  setFilterEstado(
                    e.target.value as
                      | "todos"
                      | "Completada"
                      | "En proceso"
                      | "Con incidencia"
                      | "Borrador"
                      | "Cancelada"
                      | "Oculta",
                  )
                }
                className="bg-transparent outline-none text-[13px] text-[#172126] appearance-none pr-8 cursor-pointer"
                style={{ fontFamily: "'Inter', sans-serif", fontWeight: 400 }}
              >
                <option value="todos">Activas</option>
                <option value="Completada">Completada</option>
                <option value="En proceso">En proceso</option>
                <option value="Con incidencia">Con incidencia</option>
                <option value="Borrador">Borrador</option>
                <option value="Cancelada">Canceladas</option>
                <option value="Oculta">Ocultas</option>
              </select>
              <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[#607078] pointer-events-none">
                ▼
              </span>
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

          <div className="bg-[#16343f] text-white rounded-[10px] px-4 py-[6px] flex items-center gap-2">
            <span className="text-[13px] font-bold" style={{ fontFamily: "'Inter', sans-serif" }}>
              {listaFiltrada.length}
            </span>
            <span className="text-[13px] font-medium" style={{ fontFamily: "'Inter', sans-serif" }}>
              recepciones
            </span>
            {useFirestore && (
              <span className="bg-white/20 px-2 py-0.5 rounded text-[10px] font-medium">
                Firestore
              </span>
            )}
          </div>
        </div>

        {/* Loading / Error states for Firestore */}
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
            Cargando recepciones desde Firestore...
          </div>
        )}
        {useFirestore && errorFs && (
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
            <button
              onClick={() => {
                setLoadingFs(true);
                setErrorFs(null);
                Promise.allSettled(
                  queryWarehouseIds.map((warehouseId) =>
                    fsServices?.receptions?.getByWarehouse(warehouseId),
                  ),
                )
                  .then((results) => {
                    const fulfilled = results.filter(
                      (result): result is PromiseFulfilledResult<{ data: ReceptionDoc[]; lastDoc?: any; hasMore: boolean }> =>
                        result.status === "fulfilled",
                    );
                    if (fulfilled.length === 0) {
                      const rejection = results.find((result) => result.status === "rejected");
                      const reason =
                        rejection && rejection.status === "rejected" ? rejection.reason : null;
                      setErrorFs(
                        isPermissionDenied(reason)
                          ? "No tenés permisos para consultar las recepciones de tus almacenes."
                          : reason instanceof Error
                            ? reason.message
                            : "No se pudieron consultar las recepciones.",
                      );
                      setLoadingFs(false);
                      return;
                    }
                    const allReceptions = mergeById(
                      fulfilled.flatMap((result) => (result.value as { data: ReceptionDoc[] }).data)
                    );
                    const converted = allReceptions.map(toReceptionView);
                    setListaLocal(converted);
                    setLoadingFs(false);
                  })
                  .catch((e: Error) => {
                    setErrorFs(e.message);
                    setLoadingFs(false);
                  });
              }}
              className="ml-2 underline text-[11px]"
            >
              Reintentar
            </button>
          </div>
        )}

        {useFirestore && accessibleWarehouseIds.length === 0 ? (
          <div className="w-full rounded-[16px] border border-[#dce4e7] bg-white px-6 py-12 flex flex-col items-center gap-2 text-center">
            <p
              className="text-[15px] font-bold text-[#607078]"
              style={{ fontFamily: "'Inter', sans-serif" }}
            >
              No tienes almacenes asignados
            </p>
            <p
              className="text-[13px] text-[#aab8be] max-w-sm"
              style={{ fontFamily: "'Inter', sans-serif" }}
            >
              Pide a un administrador que te asigne un almacén para ver las recepciones.
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-3 w-full">
            {listaFiltrada.map((rec) => (
              <Panel
                key={rec.id}
                role="button"
                tabIndex={0}
                aria-label={`Abrir recepción ${rec.displayId || rec.id}`}
                className="flex items-center justify-between px-4 md:px-5 py-3 md:py-4 w-full hover:shadow-[0px_12px_20px_rgba(22,52,63,0.12)] transition-shadow touch-target cursor-pointer"
                onClick={() => handleSelectTarima(rec.id)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    handleSelectTarima(rec.id);
                  }
                }}
              >
                <div className="flex flex-col gap-1 items-start flex-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <p
                      className="font-bold text-[#172126] text-base md:text-[15px] whitespace-nowrap"
                      style={{
                        fontFamily: "'Inter', sans-serif",
                        fontWeight: 700,
                      }}
                    >
                      {rec.displayId || rec.id}
                    </p>
                    {rec.warehouseId && !accessibleWarehouseIds.includes(rec.warehouseId) && (
                      <span
                        className="px-2 py-0.5 text-[10px] font-medium bg-[#fce9e7] text-[#c54b45] rounded"
                        style={{ fontFamily: "'Inter', sans-serif" }}
                        title="Almacén no está en la configuración actual"
                      >
                        Almacén inactivo
                      </span>
                    )}
                    <p
                      className="text-[#607078] text-base md:text-[13px]"
                      style={{
                        fontFamily: "'Inter', sans-serif",
                        fontWeight: 400,
                      }}
                    >
                      ·
                    </p>
                    <p
                      className="text-[#172126] text-base md:text-[13px] truncate"
                      style={{
                        fontFamily: "'Inter', sans-serif",
                        fontWeight: 400,
                      }}
                    >
                      {rec.proveedor}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 md:gap-3">
                    <p
                      className="text-[#607078] text-sm md:text-[12px] truncate"
                      style={{
                        fontFamily: "'Inter', sans-serif",
                        fontWeight: 400,
                      }}
                    >
                      {rec.producto}
                    </p>
                    <p
                      className="text-[#607078] text-sm md:text-[12px]"
                      style={{
                        fontFamily: "'Inter', sans-serif",
                        fontWeight: 400,
                      }}
                    >
                      {rec.tarimas} tarimas · {rec.fecha}
                    </p>
                    {rec.incidencias > 0 && (
                      <span
                        className="bg-[#fce9e7] text-[#c54b45] text-xs md:text-[11px] font-bold px-2 py-1 rounded-full flex-shrink-0"
                        style={{
                          fontFamily: "'Inter', sans-serif",
                          fontWeight: 700,
                        }}
                      >
                        {rec.incidencias} incidencia
                        {rec.incidencias !== 1 ? "s" : ""}
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-3 shrink-0 ml-4 md:ml-4">
                  <StatusBadge
                    label={rec.estado}
                    indicatorSrc={rec.img}
                    backgroundColor={rec.bg}
                    labelColor={rec.color}
                  />
                  {rec.canResume && (
                    <button
                      type="button"
                      aria-label={`Reanudar recepción ${rec.displayId || rec.id}`}
                      aria-busy={resumeBusyId === rec.id}
                      disabled={resumeBusyId === rec.id}
                      className="text-xs font-bold text-[#3276a8] underline"
                      onClick={(event) => {
                        event.stopPropagation();
                        handleResume(rec.id);
                      }}
                    >
                      Reanudar
                    </button>
                  )}
                  <RowMenu
                    canEdit={rec.estado === "Borrador"}
                    onEdit={() => handleEdit(rec.id)}
                    onPrint={() => void handleReceptionQrAction(rec.id, "print")}
                    onDownload={() => void handleReceptionQrAction(rec.id, "download")}
                    canManage={canManage}
                    options={mutationOptions[rec.id]}
                    optionsLoading={optionsBusy === rec.id}
                    onOpen={() => void loadMutationOptions(rec.id)}
                    onMutation={(action) => setMutationTarget({ id: rec.id, action })}
                  />
                </div>
              </Panel>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
