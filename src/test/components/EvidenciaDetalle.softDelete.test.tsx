import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom";

const mocks = vi.hoisted(() => ({
  uploadBytes: vi.fn(),
  deleteObject: vi.fn(),
  getBlob: vi.fn(),
  saveReceptionEvidence: vi.fn(),
  saveShipmentEvidence: vi.fn(),
  updateReception: vi.fn(),
  updateShipment: vi.fn(),
}));

vi.mock("@/lib/firebase", () => ({ db: {}, storage: {} }));
vi.mock("firebase/storage", () => ({
  ref: (_storage: unknown, path: string) => path,
  uploadBytes: mocks.uploadBytes,
  deleteObject: mocks.deleteObject,
  getBlob: mocks.getBlob,
}));
vi.mock("@/hooks/useAuthorization", () => ({
  useAuthorization: () => ({
    user: { uid: "admin-1" },
    canQuery: true,
    hasAnyRole: (roles: string[]) => roles.includes("ADMIN"),
    isPermissionDenied: () => false,
  }),
}));
vi.mock("@/services/firestore", () => ({
  createFirestoreServices: () => ({
    receptions: {
      saveEvidence: mocks.saveReceptionEvidence,
      updateReception: mocks.updateReception,
    },
    shipments: {
      saveEvidence: mocks.saveShipmentEvidence,
      update: mocks.updateShipment,
    },
  }),
}));
vi.mock("@/config/featureFlags", () => ({ isFeatureEnabled: () => true }));
vi.mock("@/services/pdfGenerator", () => ({ downloadBlob: vi.fn() }));
vi.mock("@/services/evidenceStorage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/evidenceStorage")>();
  return {
    ...actual,
    loadEvidenceBlob: vi.fn(async () => new Blob(["photo"], { type: "image/jpeg" })),
  };
});

import { renderWithAppProviders } from "../utils/renderWithAppProviders";
import EvidenciaDetalle from "@/screens/EvidenciaDetalle";
import type { EvidenciaData } from "@/types";

const EVIDENCE_ROOT =
  "organizations/org_exepa_001/warehouses/wh_tehuacan_2/receptions/rec-1/evidence";
const CANONICAL_PATH = `${EVIDENCE_ROOT}/trailer.jpg`;

const evidencia: EvidenciaData = {
  id: "EV-001",
  proveedor: "Proveedor SA",
  proveedorLogistico: "SAICAM",
  item: "AGUA MINERAL",
  tarimas: 1,
  caducidad: "2027-01-01",
  lote: "L-1",
  ocFolio: "OC-1",
  fecha: "2026-12-03",
  hora: "10:00",
  estado: "Pendiente",
  color: "#ffffff",
  bg: "#eeeeee",
  img: "",
  receptionId: "rec-1",
  warehouse: "wh_tehuacan_2",
  fotoTrailer: CANONICAL_PATH,
  responsable: "admin-1",
};

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

describe("EvidenciaDetalle: the stored evidence file is never deleted", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    URL.createObjectURL = vi.fn(() => "blob:preview");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it("clears the Firestore record and keeps the file in Storage", async () => {
    renderWithAppProviders(<EvidenciaDetalle />, {
      initialReceptionState: { selectedEvidencia: evidencia },
    });

    fireEvent.click(screen.getByRole("button", { name: "Borrar" }));
    fireEvent.click(screen.getByRole("button", { name: "Sí, borrar" }));

    await waitFor(() => {
      expect(mocks.saveReceptionEvidence).toHaveBeenCalledTimes(1);
    });

    const [receptionId, patch] = mocks.saveReceptionEvidence.mock.calls[0];
    expect(receptionId).toBe("rec-1");
    expect(patch.trailer).toBeNull();
    expect(patch.product).toBeNull();
    expect(patch.documentation).toBeNull();

    // The physical evidence stays in Storage: only the Firestore pointer is cleared.
    expect(mocks.deleteObject).not.toHaveBeenCalled();
  });

  it("writes a new versioned file when a picture is changed", async () => {
    renderWithAppProviders(<EvidenciaDetalle />, {
      initialReceptionState: { selectedEvidencia: evidencia },
    });

    fireEvent.click(screen.getByRole("button", { name: "Editar" }));

    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    const file = new File(["photo"], "trailer.jpg", { type: "image/jpeg" });
    fireEvent.change(input, { target: { files: [file] } });

    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));

    await waitFor(() => {
      expect(mocks.uploadBytes).toHaveBeenCalledTimes(1);
    });

    const uploadedPath = mocks.uploadBytes.mock.calls[0][0] as string;
    // A change never overwrites the previous file: it writes a new version
    // next to it and Firestore points at the new one.
    expect(uploadedPath).not.toBe(CANONICAL_PATH);
    expect(uploadedPath).toMatch(new RegExp(`^${EVIDENCE_ROOT}/trailer-[A-Za-z0-9]{1,40}\\.jpg$`));
    expect(mocks.deleteObject).not.toHaveBeenCalled();

    const [, patch] = mocks.saveReceptionEvidence.mock.calls[0];
    expect(patch.trailer).toBe(uploadedPath);
  });
});
