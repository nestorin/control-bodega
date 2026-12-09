/**
 * EvidenciaDetalle — Migrated to new architecture (God Component Refactor Phase 7)
 *
 * Uses hooks directly instead of props:
 * - useReceptionFlow for navigation
 * - useUIContext for UI state
 */

import { useEffect, useRef, useState } from "react";
import {
  loadEvidenceBlob,
  resolveEvidenceStorageReference,
  versionedEvidenceFileName,
} from "@/services/evidenceStorage";
import { getBlob, ref, uploadBytes } from "firebase/storage";
import { db, storage } from "@/lib/firebase";
import { createFirestoreServices } from "@/services/firestore";
import { useAuthorization } from "@/hooks/useAuthorization";
import { downloadBlob } from "@/services/pdfGenerator";
import { generateEvidencePdf, type EvidencePalletRow } from "@/services/evidencePdf";
import {
  buildAuthenticatedEvidenceLink,
  buildEvidenceShareMessage,
} from "@/services/evidenceShare";
import { useReceptionFlow } from "@/hooks/useReceptionFlow";
import { useUIContext } from "@/context/UIContext";
import type { EvidenciaData } from "@/types";

function WhatsAppIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="white" xmlns="http://www.w3.org/2000/svg">
      <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347z" />
      <path d="M12.004 2C6.484 2 2 6.484 2 12.004c0 1.868.516 3.614 1.41 5.112L2 22l4.984-1.387A9.945 9.945 0 0 0 12.004 22C17.523 22 22 17.516 22 12.004 22 6.484 17.523 2 12.004 2zm0 18.122a8.094 8.094 0 0 1-4.122-1.126l-.296-.176-3.073.855.855-3.073-.196-.306A8.094 8.094 0 0 1 3.878 12c0-4.478 3.644-8.122 8.122-8.122S20.122 7.522 20.122 12c0 4.479-3.644 8.122-8.118 8.122z" />
    </svg>
  );
}

function EditablePhotoCard({
  label,
  src,
  loading = false,
  error = false,
  isPdf,
  editing,
  onFile,
}: {
  label: string;
  src: string | null;
  loading?: boolean;
  error?: boolean;
  isPdf?: boolean;
  editing: boolean;
  onFile: (file: File, url: string) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <div className="flex flex-col gap-2 flex-1">
      <p
        className="font-bold text-[#607078] text-[12px] uppercase tracking-wide"
        style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
      >
        {label}
      </p>
      <div
        onClick={() => editing && ref.current?.click()}
        className="rounded-[16px] overflow-hidden flex items-center justify-center relative group"
        style={{
          height: 180,
          background: src ? "transparent" : "#e7f0f2",
          border: src ? (editing ? "2px solid #3276a8" : "none") : "2px dashed #b9d9e4",
          cursor: editing ? "pointer" : "default",
        }}
      >
        {src ? (
          isPdf ? (
            // A document cannot be previewed as an image: the format is named
            // and the file is opened in a new tab.
            <div className="flex flex-col items-center justify-center gap-2 size-full">
              <span className="text-[13px] font-bold text-[#607078]">PDF</span>
              <a
                href={src}
                target="_blank"
                rel="noreferrer"
                onClick={(event) => event.stopPropagation()}
                className="text-[12px] font-semibold text-[#3276a8] underline"
              >
                Abrir documento
              </a>
            </div>
          ) : (
            <>
              <img src={src} alt={label} className="size-full object-cover" />
              {editing && (
                <div className="absolute inset-0 bg-[rgba(22,52,63,0.45)] flex flex-col items-center justify-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                  <svg
                    width="22"
                    height="22"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="white"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                    <circle cx="12" cy="13" r="4" />
                  </svg>
                  <span
                    className="text-white text-[11px] font-bold"
                    style={{ fontFamily: "'Inter', sans-serif" }}
                  >
                    Cambiar foto
                  </span>
                </div>
              )}
            </>
          )
        ) : (
          <div className="flex flex-col items-center gap-2">
            <svg
              width="32"
              height="32"
              viewBox="0 0 24 24"
              fill="none"
              stroke={editing ? "#3276a8" : "#607078"}
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
              <circle cx="12" cy="13" r="4" />
            </svg>
            <p
              className="text-[12px] text-center px-4"
              style={{
                fontFamily: "'Inter', sans-serif",
                fontWeight: 400,
                color: editing ? "#3276a8" : "#607078",
              }}
            >
              {editing
                ? "Toca para agregar foto"
                : loading
                  ? "Cargando foto…"
                  : error
                    ? "No se pudo cargar la foto"
                    : "Sin foto"}
            </p>
          </div>
        )}
        <input
          ref={ref}
          type="file"
          accept="image/*"
          capture="environment"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) onFile(f, URL.createObjectURL(f));
          }}
        />
      </div>
    </div>
  );
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start justify-between gap-4 py-[11px] border-b border-[#edf1f3] last:border-0">
      <p
        className="text-[#607078] text-[13px] shrink-0"
        style={{ fontFamily: "'Inter', sans-serif", fontWeight: 400 }}
      >
        {label}
      </p>
      <p
        className="font-semibold text-[#172126] text-[13px] text-right"
        style={{ fontFamily: "'Inter', sans-serif", fontWeight: 600 }}
      >
        {value}
      </p>
    </div>
  );
}

function EditRow({
  label,
  value,
  onChange,
  type = "text",
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
}) {
  return (
    <div className="flex flex-col gap-[5px] py-[8px] border-b border-[#edf1f3] last:border-0">
      <p
        className="text-[#607078] text-[12px] font-bold"
        style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
      >
        {label}
      </p>
      <input
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="bg-[#f4f7f8] border border-[#dce4e7] rounded-[8px] h-10 px-3 text-[#172126] text-[13px] outline-none focus:border-[#3276a8] transition-colors w-full"
        style={{ fontFamily: "'Inter', sans-serif", fontWeight: 600 }}
      />
    </div>
  );
}

/**
 * A stored evidence path can point to a picture OR to a document (a PDF
 * invoice, a purchase order). The fetched content type tells which one it is:
 * a document has no image preview, so the UI names the format and offers to
 * open it instead of rendering a broken image.
 */
type ProtectedEvidenceImage = {
  src: string | null;
  isPdf: boolean;
  loading: boolean;
  error: boolean;
};

function looksLikePdfPath(path: string): boolean {
  return /\.pdf($|[?#])/i.test(path) || path.toLowerCase().startsWith("data:application/pdf");
}

function evidenceExtension(file: File): "jpg" | "png" | "webp" {
  if (file.type === "image/png") return "png";
  if (file.type === "image/webp") return "webp";
  if (file.type !== "image/jpeg") throw new Error("La evidencia debe ser JPG, PNG o WebP");
  return "jpg";
}

function operationId(prefix: string): string {
  return `${prefix}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
}

function useProtectedEvidenceImage(path: string | null): ProtectedEvidenceImage {
  const [image, setImage] = useState<ProtectedEvidenceImage>({
    src: null,
    isPdf: false,
    loading: false,
    error: false,
  });

  useEffect(() => {
    if (!path) {
      setImage({ src: null, isPdf: false, loading: false, error: false });
      return;
    }
    // Previews are valid only in the active tab. New evidence always uses the
    // canonical protected Storage path below.
    if (path.startsWith("blob:") || path.startsWith("data:")) {
      setImage({ src: path, isPdf: looksLikePdfPath(path), loading: false, error: false });
      return;
    }
    let active = true;
    let objectUrl: string | null = null;
    setImage({ src: null, isPdf: false, loading: true, error: false });
    loadEvidenceBlob(path)
      .then((blob) => {
        objectUrl = URL.createObjectURL(blob);
        if (active) {
          setImage({
            src: objectUrl,
            isPdf: !blob.type.startsWith("image/"),
            loading: false,
            error: false,
          });
        }
      })
      .catch(() => {
        if (active) setImage({ src: null, isPdf: false, loading: false, error: true });
      });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [path]);

  return image;
}

function ProtectedEvidenceThumbnail({ path, label }: { path: string; label: string }) {
  const { src, isPdf, loading, error } = useProtectedEvidenceImage(path);
  if (!src)
    return loading || error ? (
      <span className="text-[10px] text-[#607078]">
        {loading ? "Cargando evidencia…" : "No se pudo cargar la evidencia"}
      </span>
    ) : null;
  return (
    <div className="flex flex-col gap-1">
      {isPdf ? (
        <div className="flex h-24 w-full flex-col items-center justify-center gap-1 rounded-lg border border-[#dce4e7] bg-[#f4f7f8]">
          <span className="text-[12px] font-bold text-[#607078]">PDF</span>
          <a
            href={src}
            target="_blank"
            rel="noreferrer"
            onClick={(event) => event.stopPropagation()}
            className="text-[11px] font-semibold text-[#3276a8] underline"
          >
            Abrir documento
          </a>
        </div>
      ) : (
        <img src={src} alt={label} className="h-24 w-full rounded-lg object-cover" />
      )}
      <span className="text-[10px] font-semibold text-[#607078]">{label}</span>
    </div>
  );
}

export default function EvidenciaDetalle() {
  // ============================================
  // New Architecture Hooks
  // ============================================
  const {
    navigate,
    selectedEvidencia,
    setSelectedEvidencia: ctxSetSelectedEvidencia,
  } = useReceptionFlow();

  const { closeSidebarOnMobile } = useUIContext();
  const { canQuery, hasAnyRole, user } = useAuthorization();
  const canManageEvidence = canQuery && hasAnyRole(["ADMIN", "SUPER_ADMIN"]);

  // ============================================
  // Legacy Props Fallback (for migration period)
  // ============================================
  const ev = selectedEvidencia;
  const onBackLegacy = () => {
    ctxSetSelectedEvidencia(null);
    closeSidebarOnMobile();
    navigate("evidencias");
  };
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<EvidenciaData | null>(ev ? ev : null);
  const [pendingFiles, setPendingFiles] = useState<{ trailer?: File; product?: File }>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [downloadError, setDownloadError] = useState<string | null>(null);

  function operationId(action: string): string {
    return `ev-${action}-${Date.now()}`;
  }

  function evidenceExtension(file: File): string {
    return file.name.split(".").pop() ?? "jpg";
  }

  // Sync draft with selectedEvidencia changes
  useEffect(() => {
    if (ev) {
      setDraft(ev);
    }
  }, [ev]);

  const trailerPhoto = useProtectedEvidenceImage(draft?.fotoTrailer ?? null);
  const productPhoto = useProtectedEvidenceImage(draft?.fotoProducto ?? null);
  const purchaseOrderPhoto = useProtectedEvidenceImage(draft?.purchaseOrderPhoto ?? null);
  const supplierInvoicePhoto = useProtectedEvidenceImage(draft?.supplierInvoicePhoto ?? null);

  function field(key: keyof EvidenciaData) {
    return String(draft?.[key] ?? "");
  }
  function set(key: keyof EvidenciaData) {
    return (v: string) =>
      setDraft((d): EvidenciaData | null => {
        if (!d) return d;
        return { ...d, [key]: key === "tarimas" ? Number(v) : v };
      });
  }

  async function persistEdits() {
    if (!draft || !canManageEvidence || !db || !storage) {
      setSaveError("Solo ADMIN y SUPER_ADMIN pueden editar evidencias.");
      return;
    }
    if (!draft.receptionId && !draft.shipmentId) {
      setSaveError("Esta evidencia no tiene una operación persistida para actualizar.");
      return;
    }

    setSaving(true);
    setSaveError(null);
    const services = createFirestoreServices(db, "org_exepa_001");
    try {
      if (draft.receptionId) {
        const base = `organizations/org_exepa_001/warehouses/${draft.warehouse}/receptions/${draft.receptionId}/evidence`;
        const patch: { trailer?: string; product?: string } = {};
        for (const [slot, file] of Object.entries(pendingFiles) as Array<
          ["trailer" | "product", File]
        >) {
          // Every change writes a NEW versioned file. The previous one stays in
          // Storage: an evidence file is the physical proof of a custody event
          // and is never overwritten. Firestore holds the reference to the
          // version that is currently valid.
          const path = `${base}/${versionedEvidenceFileName(slot, evidenceExtension(file))}`;
          await uploadBytes(ref(storage, path), file, { contentType: file.type });
          patch[slot] = path;
        }
        // 1) Persistir fotos en Storage vía saveEvidence (callable dueño de evidencePhotos)
        await services.receptions.saveEvidence(
          draft.receptionId,
          patch,
          operationId("edit-reception-evidence"),
          {
            productName: draft.item,
            supplierName: draft.proveedor,
            logisticsProvider: draft.proveedorLogistico,
            purchaseOrderNumber: draft.ocFolio,
            palletCount: draft.tarimas,
          },
        );
        // 2) Persistir campos de texto editables en el documento de recepción
        await services.receptions.updateReception(
          draft.receptionId,
          {
            productName: draft.item,
            supplierName: draft.proveedor,
            logisticsProvider: draft.proveedorLogistico,
            purchaseOrderNumber: draft.ocFolio,
            palletCount: draft.tarimas,
            scheduledDate: draft.fecha,
          },
          actorUserId(draft),
          operationId("edit-reception-fields"),
        );
        const next = { ...draft, ...patch };
        if (patch.trailer) next.fotoTrailer = patch.trailer;
        if (patch.product) next.fotoProducto = patch.product;
        setDraft(next);
        ctxSetSelectedEvidencia(next);
      } else if (draft.shipmentId) {
        const base = `organizations/org_exepa_001/warehouses/${draft.warehouse}/shipments/${draft.shipmentId}/evidence`;
        const patch: { trailerBox?: string; externalSeal?: string } = {};
        if (pendingFiles.trailer) {
          const path = `${base}/${versionedEvidenceFileName("trailer-box", evidenceExtension(pendingFiles.trailer))}`;
          await uploadBytes(ref(storage, path), pendingFiles.trailer, {
            contentType: pendingFiles.trailer.type,
          });
          patch.trailerBox = path;
        }
        if (pendingFiles.product) {
          const path = `${base}/${versionedEvidenceFileName("external-seal", evidenceExtension(pendingFiles.product))}`;
          await uploadBytes(ref(storage, path), pendingFiles.product, {
            contentType: pendingFiles.product.type,
          });
          patch.externalSeal = path;
        }
        // 1) Persistir fotos en Storage vía saveEvidence
        await services.shipments.saveEvidence(
          draft.shipmentId,
          patch,
          user?.uid ?? "",
          operationId("edit-shipment-evidence"),
          { evidenceMetadata: { clientName: draft.proveedor, folio: draft.ocFolio } },
        );
        // 2) Persistir campos de texto editables en el documento de envío
        await services.shipments.update(
          draft.shipmentId,
          {
            clientName: draft.proveedor,
          },
          user?.uid ?? "",
          operationId("edit-shipment-fields"),
        );
        const next = { ...draft };
        if (patch.trailerBox) next.fotoTrailer = patch.trailerBox;
        if (patch.externalSeal) next.fotoProducto = patch.externalSeal;
        setDraft(next);
        ctxSetSelectedEvidencia(next);
      }
      setPendingFiles({});
      setEditing(false);
    } catch (error) {
      console.error("Evidence edit failed:", error);
      setSaveError(error instanceof Error ? error.message : "No se pudo guardar la evidencia.");
    } finally {
      setSaving(false);
    }
  }

  function actorUserId(draft: EvidenciaData): string {
    return (draft.responsible || user?.uid) ?? "";
  }

  async function deleteEvidence() {
    if (!draft || !canManageEvidence || !db) {
      setSaveError("Solo ADMIN y SUPER_ADMIN pueden borrar evidencias.");
      return;
    }
    setSaving(true);
    setSaveError(null);
    const services = createFirestoreServices(db, "org_exepa_001");
    try {
      if (draft.receptionId) {
        await services.receptions.saveEvidence(
          draft.receptionId,
          {
            trailer: null,
            product: null,
            documentation: null,
            purchaseOrder: null,
            supplierInvoice: null,
          },
          operationId("delete-reception-evidence"),
        );
      } else if (draft.shipmentId) {
        await services.shipments.saveEvidence(
          draft.shipmentId,
          {},
          user?.uid ?? "",
          operationId("delete-shipment-evidence"),
          { clearEvidence: true },
        );
      }
      // SOFT DELETE: the evidence record is cleared in Firestore, but the
      // stored files are NEVER deleted. An evidence file is the physical proof
      // of a custody event: once it exists, removing it would destroy the
      // trail. Firestore holds the reference to the CURRENT picture, so the
      // app always resolves the right file, and every previous version stays
      // available in Storage.
      ctxSetSelectedEvidencia(null);
      navigate("evidencias");
    } catch (error) {
      console.error("Evidence deletion failed:", error);
      setSaveError(error instanceof Error ? error.message : "No se pudo borrar la evidencia.");
    } finally {
      setSaving(false);
      setShowDeleteConfirm(false);
    }
  }

  function sendWhatsApp() {
    if (!draft) return;
    const d = draft;
    const evidenceLink = d.receptionId ? buildAuthenticatedEvidenceLink(d.receptionId) : null;
    const msg = buildEvidenceShareMessage({
      receptionId: d.receptionId || d.id,
      supplier: d.proveedor,
      item: d.item,
      palletCount: d.tarimas,
      evidenceLink,
    });
    window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`, "_blank");
  }

  async function downloadEvidence() {
    if (!draft) return;
    setDownloadError(null);
    try {
      const blob = await generateEvidencePdf({
        evidenceId: draft?.evidenceId || draft?.id,
        receptionId: draft?.receptionId || draft?.id,
        date: [draft?.fecha, draft?.hora].filter(Boolean).join(" "),
        item: draft?.item,
        supplier: draft?.proveedor,
        logisticsProvider: draft?.proveedorLogistico,
        purchaseOrderNumber: draft?.purchaseOrderNumber || draft?.ocFolio,
        lot: draft?.lote,
        expiryDate: draft?.caducidad,
        receivedPalletCount: draft?.tarimas,
        trailerPhoto: trailerPhoto.src,
        productPhoto: productPhoto.src,
        purchaseOrderPhoto: purchaseOrderPhoto.src,
        supplierInvoicePhoto: supplierInvoicePhoto.src,
        operationType: draft?.source,
        warehouse: draft?.warehouse,
        responsible: draft?.responsible,
        invoiceReference: draft?.invoiceReference,
        pallets: draft?.pallets || [],
      });
      downloadBlob(
        blob,
        `Evidencia-${(draft.evidenceId || draft.id).replace(/[^a-zA-Z0-9-]/g, "-")}.pdf`,
      );
    } catch (error) {
      console.error("Evidence PDF download failed:", error);
      setDownloadError(
        "No se pudo descargar la evidencia. Verificá tu conexión e intentá nuevamente.",
      );
    }
  }

  async function downloadDocument() {
    if (!storage || !draft?.documento) return;
    setDownloadError(null);
    try {
      const path = draft!.documento;
      const blob = await getBlob(resolveEvidenceStorageReference(storage, path));
      const extension = path.split(".").pop() || "pdf";
      downloadBlob(
        blob,
        `Documento-${draft!.receptionId || draft!.shipmentId || draft!.id}.${extension}`,
      );
    } catch (error) {
      console.error("Evidence document download failed:", error);
      setDownloadError("No se pudo descargar la orden de compra o factura.");
    }
  }

  if (!draft) {
    return (
      <main className="mx-auto max-w-3xl p-6" role="status" aria-live="polite">
        <h1 className="text-xl font-semibold">Evidencia no encontrada</h1>
        <p className="mt-2 text-gray-600">No se pudo cargar la evidencia seleccionada.</p>
      </main>
    );
  }

  return (
    <div className="flex flex-col lg:flex-row gap-4 lg:gap-6 p-4 lg:p-7 size-full overflow-y-auto">
      {/* Left column — photos */}
      <div className="lg:w-[360px] lg:shrink-0 w-full lg:flex-none flex flex-col gap-4">
        <div className="bg-white shadow-[0px_8px_12px_rgba(22,52,63,0.08)] flex flex-col gap-4 p-4 lg:p-5 rounded-[20px] w-full">
          <div className="flex items-center justify-between w-full gap-3 flex-wrap">
            <p
              className="font-extrabold text-[#172126] text-[16px] lg:text-[18px]"
              style={{ fontFamily: "'Inter', sans-serif", fontWeight: 800 }}
            >
              Fotos de evidencia
            </p>
            <div
              className="flex gap-[6px] items-center px-3 py-[6px] rounded-full shrink-0"
              style={{ backgroundColor: draft?.bg }}
            >
              <img alt="" className="size-[7px]" src={draft.img} />
              <p
                className="font-bold text-[12px] lg:text-[13px] whitespace-nowrap"
                style={{
                  fontFamily: "'Inter', sans-serif",
                  fontWeight: 700,
                  color: draft?.color,
                }}
              >
                {draft?.estado}
              </p>
            </div>
          </div>

          {(draft?.evidenceImages?.length ?? 0) > 0 && (
            <div className="grid grid-cols-2 gap-3">
              {draft!.evidenceImages!.map((path, index) => (
                <ProtectedEvidenceThumbnail
                  key={`${path}-${index}`}
                  path={path}
                  label={`Evidencia ${index + 1}`}
                />
              ))}
            </div>
          )}

          {editing && (
            <div className="bg-[#fff8e6] border border-[#f2b84b] rounded-[10px] px-3 py-2 w-full">
              <p
                className="text-[#7a5c00] text-[11px] lg:text-[12px]"
                style={{ fontFamily: "'Inter', sans-serif", fontWeight: 500 }}
              >
                Toca cada foto para cambiarla
              </p>
            </div>
          )}

          <div className="flex flex-col lg:flex-row gap-3 w-full">
            <EditablePhotoCard
              label="Mercancía en tráiler"
              src={trailerPhoto.src}
              isPdf={trailerPhoto.isPdf}
              loading={trailerPhoto.loading}
              error={trailerPhoto.error}
              editing={editing}
              onFile={(file, url) => {
                setPendingFiles((current) => ({ ...current, trailer: file }));
                setDraft((d) => (d ? { ...d, fotoTrailer: url } : d));
              }}
            />
            <EditablePhotoCard
              label="Producto y caducidad"
              src={productPhoto.src}
              isPdf={productPhoto.isPdf}
              loading={productPhoto.loading}
              error={productPhoto.error}
              editing={editing}
              onFile={(file, url) => {
                setPendingFiles((current) => ({ ...current, product: file }));
                setDraft((d) => (d ? { ...d, fotoProducto: url } : d));
              }}
            />
          </div>

          {draft?.documento && (
            <div className="rounded-xl border border-[#dce4e7] bg-[#f4f7f8] p-3">
              <p className="text-xs font-bold text-[#607078]">Orden de compra o factura</p>
              <button
                type="button"
                onClick={() => void downloadDocument()}
                className="mt-2 min-h-11 rounded-lg bg-white px-3 text-sm font-semibold text-[#3276a8] underline"
              >
                Descargar documento
              </button>
            </div>
          )}

          {!editing && (
            <div className="bg-[#e7f0f2] border border-[#3276a8] rounded-[12px] px-4 py-3 w-full">
              <p
                className="text-[#3276a8] text-[11px] lg:text-[12px]"
                style={{
                  fontFamily: "'Inter', sans-serif",
                  fontWeight: 500,
                  lineHeight: 1.5,
                }}
              >
                Estas fotos son exclusivas de la evidencia y fueron capturadas al inicio del proceso
                de recepción.
              </p>
            </div>
          )}

          <button
            onClick={onBackLegacy}
            className="flex items-center gap-2 w-full h-11 justify-center rounded-[12px] border border-[#dce4e7] bg-white hover:bg-[#f8fafb] transition-colors touch-target"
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
            <span
              className="font-bold text-[#172126] text-[13px] lg:text-[14px]"
              style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
            >
              Volver a evidencias
            </span>
          </button>
        </div>
      </div>

      {/* Right column */}
      <div className="flex-1 min-w-0 flex flex-col gap-4 lg:gap-[14px]">
        {saveError && (
          <p className="rounded-lg bg-[#fce9e7] px-3 py-2 text-sm text-[#c54b45]" role="alert">
            {saveError}
          </p>
        )}
        {/* Header card */}
        <div className="bg-white shadow-[0px_8px_12px_rgba(22,52,63,0.08)] flex flex-col gap-3 items-start p-4 lg:p-5 rounded-[20px] w-full">
          <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between w-full gap-3">
            <div className="flex flex-col gap-1 min-w-0">
              <p
                className="font-bold text-[#607078] text-[10px] lg:text-[11px] uppercase tracking-wide"
                style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
              >
                EVIDENCIA DE RECEPCIÓN
              </p>
              <p
                className="font-extrabold text-[#172126] text-[20px] lg:text-[26px] truncate"
                style={{ fontFamily: "'Inter', sans-serif", fontWeight: 800 }}
              >
                {draft.id}
              </p>
              <p
                className="text-[#607078] text-[12px] lg:text-[14px]"
                style={{ fontFamily: "'Inter', sans-serif", fontWeight: 400 }}
              >
                {draft.fecha} · {draft.hora}
              </p>
            </div>
            <div className="flex flex-wrap gap-2 shrink-0">
              {editing ? (
                <>
                  <button
                    onClick={() => {
                      setEditing(false);
                      setPendingFiles({});
                      setDraft(ev ?? null);
                      // Cancelling discards the attempt, so the previous error
                      // must not survive the edit session.
                      setSaveError(null);
                    }}
                    disabled={saving}
                    className="flex items-center gap-2 h-9 lg:h-10 px-3 lg:px-4 rounded-[10px] border border-[#dce4e7] bg-white hover:bg-[#f4f7f8] transition-colors touch-target"
                  >
                    <span
                      className="text-[12px] lg:text-[13px] font-bold text-[#607078] whitespace-nowrap"
                      style={{
                        fontFamily: "'Inter', sans-serif",
                        fontWeight: 700,
                      }}
                    >
                      Cancelar
                    </span>
                  </button>
                  <button
                    onClick={() => void persistEdits()}
                    disabled={saving}
                    className="flex items-center gap-2 h-9 lg:h-10 px-4 rounded-[10px] bg-[#16343f] hover:bg-[#1e4456] transition-colors touch-target"
                  >
                    <svg
                      width="13"
                      height="13"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="white"
                      strokeWidth="2.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <polyline points="20 6 9 17 4 12" />
                    </svg>
                    <span
                      className="text-[12px] lg:text-[13px] font-bold text-white whitespace-nowrap"
                      style={{
                        fontFamily: "'Inter', sans-serif",
                        fontWeight: 700,
                      }}
                    >
                      Guardar
                    </span>
                  </button>
                </>
              ) : (
                <>
                  {canManageEvidence && (
                    <button
                      onClick={() => setEditing(true)}
                      className="flex items-center gap-2 h-9 lg:h-10 px-3 lg:px-4 rounded-[10px] border border-[#dce4e7] bg-white hover:bg-[#f4f7f8] transition-colors touch-target"
                    >
                      <svg
                        width="13"
                        height="13"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="#172126"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                        <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                      </svg>
                      <span
                        className="text-[12px] lg:text-[13px] font-bold text-[#172126] whitespace-nowrap"
                        style={{
                          fontFamily: "'Inter', sans-serif",
                          fontWeight: 700,
                        }}
                      >
                        Editar
                      </span>
                    </button>
                  )}
                  <button
                    onClick={() => window.print()}
                    className="flex items-center gap-2 h-9 lg:h-10 px-3 lg:px-4 rounded-[10px] border border-[#dce4e7] bg-white hover:bg-[#f4f7f8] transition-colors touch-target"
                  >
                    <span className="text-[12px] lg:text-[13px] font-bold text-[#172126] whitespace-nowrap">
                      Imprimir
                    </span>
                  </button>
                  <button
                    onClick={downloadEvidence}
                    className="flex items-center gap-2 h-9 lg:h-10 px-3 lg:px-4 rounded-[10px] border border-[#dce4e7] bg-white hover:bg-[#f4f7f8] transition-colors touch-target"
                  >
                    <span className="text-[12px] lg:text-[13px] font-bold text-[#172126] whitespace-nowrap">
                      Descargar PDF
                    </span>
                  </button>
                  {canManageEvidence && (
                    <button
                      onClick={() => setShowDeleteConfirm(true)}
                      className="flex items-center gap-2 h-9 lg:h-10 px-3 lg:px-4 rounded-[10px] border border-[#fce9e7] bg-[#fce9e7] hover:bg-[#f9d8d5] transition-colors touch-target"
                    >
                      <svg
                        width="13"
                        height="13"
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
                      <span
                        className="text-[12px] lg:text-[13px] font-bold text-[#c54b45] whitespace-nowrap"
                        style={{
                          fontFamily: "'Inter', sans-serif",
                          fontWeight: 700,
                        }}
                      >
                        Borrar
                      </span>
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>

        {/* Delete confirmation modal */}
        {showDeleteConfirm && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4"
            style={{
              background: "rgba(22,52,63,0.45)",
              backdropFilter: "blur(4px)",
            }}
            onClick={() => setShowDeleteConfirm(false)}
          >
            <div
              className="bg-white rounded-[20px] lg:rounded-[24px] shadow-[0px_24px_48px_rgba(22,52,63,0.2)] p-5 lg:p-8 flex flex-col gap-4 lg:gap-6 items-center w-full max-w-[360px]"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex flex-col items-center gap-3">
                <div
                  className="bg-[#fce9e7] rounded-full flex items-center justify-center"
                  style={{ width: 50, height: 50 }}
                >
                  <svg
                    width="22"
                    height="22"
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
                  className="font-extrabold text-[#172126] text-[16px] lg:text-[18px] text-center"
                  style={{
                    fontFamily: "'Inter', sans-serif",
                    fontWeight: 800,
                    margin: 0,
                  }}
                >
                  ¿Borrar evidencia?
                </p>
                <p
                  className="text-[#607078] text-[13px] lg:text-[14px] text-center"
                  style={{
                    fontFamily: "'Inter', sans-serif",
                    fontWeight: 400,
                    margin: 0,
                    lineHeight: 1.5,
                  }}
                >
                  Se eliminará el registro <strong style={{ color: "#172126" }}>{draft.id}</strong>.
                  Los archivos quedan guardados en el almacén: la evidencia física nunca se borra.
                </p>
              </div>
              <div className="flex flex-col lg:flex-row gap-3 w-full">
                <button
                  onClick={() => setShowDeleteConfirm(false)}
                  className="flex-1 h-11 lg:h-12 rounded-[12px] border border-[#dce4e7] bg-white hover:bg-[#f8fafb] transition-colors touch-target"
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
                  onClick={() => void deleteEvidence()}
                  disabled={saving}
                  className="flex-1 h-11 lg:h-12 rounded-[12px] border-none hover:opacity-90 transition-opacity touch-target"
                  style={{
                    fontFamily: "'Inter', sans-serif",
                    fontSize: 14,
                    fontWeight: 700,
                    color: "white",
                    background: "#c54b45",
                    cursor: "pointer",
                  }}
                >
                  Sí, borrar
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Info card */}
        <div className="bg-white shadow-[0px_8px_12px_rgba(22,52,63,0.08)] flex flex-col items-start px-4 lg:px-5 pt-4 pb-4 lg:pt-4 lg:pb-4 rounded-[20px] w-full">
          {downloadError && (
            <p className="mb-3 text-[13px] text-[#c54b45]" role="alert">
              {downloadError}
            </p>
          )}
          <p
            className="font-bold text-[#172126] text-[14px] lg:text-[15px] pb-2"
            style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
          >
            {editing ? "✏️ Editando información" : "Información de la mercancía"}
          </p>
          <div className="w-full">
            {editing ? (
              <>
                {draft.source !== "shipment" && (
                  <EditRow label="Ítem recibido" value={field("item")} onChange={set("item")} />
                )}
                <EditRow
                  label="Proveedor de mercancía"
                  value={field("proveedor")}
                  onChange={set("proveedor")}
                />
                {draft.source !== "shipment" && (
                  <EditRow
                    label="Proveedor logístico"
                    value={field("proveedorLogistico")}
                    onChange={set("proveedorLogistico")}
                  />
                )}
                <EditRow
                  label="Orden de compra"
                  value={field("ocFolio")}
                  onChange={set("ocFolio")}
                />
                {draft.source !== "shipment" && <InfoRow label="Lote" value={draft.lote} />}
                {draft.source !== "shipment" ? (
                  <EditRow
                    label="Tarimas recibidas"
                    value={field("tarimas")}
                    onChange={set("tarimas")}
                    type="number"
                  />
                ) : (
                  <InfoRow label="Tarimas embarcadas" value={`${draft.tarimas} tarimas`} />
                )}
                {draft.source !== "shipment" && (
                  <InfoRow label="Caducidad del producto" value={draft.caducidad} />
                )}
                <InfoRow
                  label={draft.source === "shipment" ? "Fecha de embarque" : "Fecha de recepción"}
                  value={`${draft.fecha} · ${draft.hora}`}
                />
              </>
            ) : (
              <>
                <InfoRow
                  label={draft?.source === "shipment" ? "Ítem embarcado" : "Ítem recibido"}
                  value={draft?.item ?? ""}
                />
                <InfoRow label="Proveedor de mercancía" value={draft?.proveedor ?? ""} />
                {draft?.source !== "shipment" && (
                  <InfoRow label="Proveedor logístico" value={draft?.proveedorLogistico ?? ""} />
                )}
                <InfoRow label="Orden de compra" value={draft?.ocFolio ?? ""} />
                {draft?.source !== "shipment" && <InfoRow label="Lote" value={draft?.lote ?? ""} />}
                <InfoRow
                  label={draft?.source === "shipment" ? "Tarimas embarcadas" : "Tarimas recibidas"}
                  value={`${draft?.tarimas ?? 0} tarimas`}
                />
                {draft?.source !== "shipment" && (
                  <InfoRow label="Caducidad del producto" value={draft?.caducidad ?? ""} />
                )}
                <InfoRow
                  label={draft?.source === "shipment" ? "Fecha de embarque" : "Fecha de recepción"}
                  value={`${draft?.fecha ?? ""} · ${draft?.hora ?? ""}`}
                />
              </>
            )}
          </div>
          {!editing && (
            <div className="pt-4 w-full">
              <button
                onClick={sendWhatsApp}
                className="flex gap-2 h-[48px] w-full items-center justify-center rounded-[12px] cursor-pointer transition-opacity hover:opacity-90 touch-target"
                style={{ background: "#25D366" }}
              >
                <WhatsAppIcon />
                <span
                  className="font-bold text-white text-[13px] lg:text-[14px] whitespace-nowrap"
                  style={{ fontFamily: "'Inter', sans-serif", fontWeight: 700 }}
                >
                  Enviar evidencia por WhatsApp
                </span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
