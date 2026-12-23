/**
 * Regression: BatchDetail warehouse-access gate
 *
 * Production incident (2026-12-22): clicking "Ver" on the Etiquetado
 * historial opened /etiquetado/<batchId> and rendered
 * "Acceso denegado — No tiene permiso para ver este lote. El lote pertenece
 * a otro almacén", because the gate compared the raw membership array
 * (`profile.warehouseIds`) instead of the canonical access policy, while the
 * dashboard lists batches through the global-role catalog scope.
 *
 * Required coverage:
 *  - persisted state: the batch document (`warehouseId: piloto-1`) as the
 *    callable returns it;
 *  - visible outcome: detail renders or denial renders, per canonical policy;
 *  - correct transition: while the membership is still resolving the screen
 *    must stay in loading state and must never show the denial screen.
 */
import { render, screen, waitFor, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLabelingBatch } from "@/hooks/useLabelingBatch";
import {
  canAccessWarehouseForProfile,
  useAuth,
  type AccessStatus,
  type UserProfile,
} from "@/context/AuthContext";
import { BatchDetail } from "./BatchDetail";

vi.mock("@/lib/firebase", () => ({
  auth: {},
  db: undefined,
  app: undefined,
  googleProvider: {},
  isFirebaseConfigured: () => false,
}));

vi.mock("@/hooks/useLabelingBatch", () => ({
  useLabelingBatch: vi.fn(),
}));

vi.mock("@/context/AuthContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/context/AuthContext")>();
  return { ...actual, useAuth: vi.fn() };
});

// The global setup stubs `useParams` to `{}`; BatchDetail needs the batch id
// from the route. A stable navigate keeps the load effect from re-running.
const navigate = vi.fn();
vi.mock("react-router-dom", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return {
    ...actual,
    useNavigate: () => navigate,
    useParams: () => ({ batchId: "k8cycNt36I12EjQbFbWq" }),
  };
});

/** Persisted batch state (mirrors labelingBatches/k8cycNt36I12EjQbFbWq). */
const BATCH = {
  batchId: "k8cycNt36I12EjQbFbWq",
  warehouseId: "piloto-1",
  status: "draft",
  labelingCompanyName: "PRUEBA QA D",
  receiverName: "QA RECEPTOR",
  deliveredByName: "QA ENTREGA",
  createdAt: "2026-12-22T18:10:45.816Z",
};

/** ADMIN membership WITHOUT `piloto-1` (the sucommbc@gmail.com shape). */
const adminWithoutPiloto: UserProfile = {
  userId: "u-admin-without-piloto",
  organizationId: "org_exepa_001",
  role: "ADMIN",
  warehouseId: "wh_tehuacan_1",
  warehouseIds: ["wh_tehuacan_1", "wh_tehuacan_2"],
  status: "ACTIVE",
};

/** Non-global membership WITHOUT `piloto-1` (must stay denied). */
const gerenteSinPiloto: UserProfile = {
  userId: "u-gerente-without-piloto",
  organizationId: "org_exepa_001",
  role: "GERENTE_ALMACEN",
  warehouseId: "wh_tehuacan_1",
  warehouseIds: ["wh_tehuacan_1"],
  status: "ACTIVE",
};

/** Non-global membership WITH `piloto-1` (must render). */
const gerenteConPiloto: UserProfile = {
  userId: "u-gerente-with-piloto",
  organizationId: "org_exepa_001",
  role: "GERENTE_ALMACEN",
  warehouseId: "piloto-1",
  warehouseIds: ["piloto-1"],
  status: "ACTIVE",
};

const loadBatchDetail = vi.fn().mockResolvedValue(undefined);

interface AuthOverrides {
  loading?: boolean;
  accessStatus?: AccessStatus;
  profile?: UserProfile | null;
}

function setAuthState({ loading = false, accessStatus = "ACTIVE", profile = null }: AuthOverrides) {
  vi.mocked(useAuth).mockReturnValue({
    user: null,
    profile,
    loading,
    accessStatus,
    authError: null,
    login: vi.fn().mockResolvedValue(undefined),
    register: vi.fn().mockResolvedValue(undefined),
    loginWithGoogle: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn(),
    hasRole: vi.fn(() => false),
    // The real canonical policy — BatchDetail must go through it.
    canAccessWarehouse: (warehouseId: string) =>
      canAccessWarehouseForProfile(accessStatus, profile, warehouseId),
  } as unknown as ReturnType<typeof useAuth>);
}

function setBatchState() {
  vi.mocked(useLabelingBatch).mockReturnValue({
    loadBatchDetail,
    currentBatch: BATCH,
    status: BATCH.status,
    lines: new Map(),
    isLoading: false,
    error: null,
    submitToLabeling: vi.fn(),
  } as unknown as ReturnType<typeof useLabelingBatch>);
}

function renderBatchDetail() {
  return render(<BatchDetail />);
}

/** Wait for the load effect to run, then let its promise chain settle. */
async function settle() {
  await waitFor(() => expect(loadBatchDetail).toHaveBeenCalledTimes(1));
  await new Promise((resolve) => setTimeout(resolve, 25));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  setBatchState();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("BatchDetail warehouse access gate", () => {
  it("renders the batch detail for a global ADMIN whose membership lacks the batch warehouse", async () => {
    setAuthState({ profile: adminWithoutPiloto });

    renderBatchDetail();
    await settle();

    expect(screen.getByText("Detalle del Lote")).toBeInTheDocument();
    expect(screen.queryByText("Acceso denegado")).toBeNull();
  });

  it("denies a non-global member whose membership lacks the batch warehouse", async () => {
    setAuthState({ profile: gerenteSinPiloto });

    renderBatchDetail();
    await settle();

    expect(screen.getByText("Acceso denegado")).toBeInTheDocument();
    expect(screen.queryByText("Detalle del Lote")).toBeNull();
  });

  it("renders the batch detail for a non-global member whose membership includes the batch warehouse", async () => {
    setAuthState({ profile: gerenteConPiloto });

    renderBatchDetail();
    await settle();

    expect(screen.getByText("Detalle del Lote")).toBeInTheDocument();
    expect(screen.queryByText("Acceso denegado")).toBeNull();
  });

  it("stays in loading state while the membership is resolving (direct URL open)", async () => {
    setAuthState({ loading: true, accessStatus: "UNAUTHENTICATED", profile: null });

    renderBatchDetail();
    await settle();

    expect(screen.getByText("Cargando detalles del lote...")).toBeInTheDocument();
    expect(screen.queryByText("Acceso denegado")).toBeNull();
  });
});
