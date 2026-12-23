/**
 * Regression test for the false-success path in RecibirEtiquetado.
 *
 * BUG: the three registerReturn call sites were sync fire-and-forget and
 * then unconditionally cleared `scannedAssignment`, so a failed backend call
 * looked like a success and the operator lost the scan. The screen must only
 * clear the form when the action resolves true, and must render the context
 * error it previously swallowed.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  registerReturn: vi.fn(),
  setError: vi.fn(),
  error: null as string | null,
}));

vi.mock("@/hooks/useLabelingBatch", () => ({
  useLabelingBatch: () => ({
    currentBatch: { batchId: "batch-1" },
    status: "in_progress",
    lines: new Map(),
    assignments: new Map([
      [
        "assignment-1",
        {
          assignmentId: "assignment-1",
          batchId: "batch-1",
          sourceQr: "TQR-OC123-1",
          trackingKey: "CL0201|LOT|2027-08-31",
          sourceBoxes: 10,
          confirmedBoxes: 10,
          status: "confirmed",
        },
      ],
    ]),
    isLoading: false,
    error: mocks.error,
    registerReturn: mocks.registerReturn,
    setError: mocks.setError,
  }),
}));
vi.mock("@/hooks/useLabelingCatalog", () => ({
  useLabelingCatalog: () => ({ availablePallets: [], catalogosLoading: false }),
}));
vi.mock("@/components/labeling/QRScanner", () => ({
  QRScanner: () => null,
}));
vi.mock("@/components/labeling/DiscrepancyDialog", () => ({
  DiscrepancyDialog: () => null,
}));

import { RecibirEtiquetado } from "./RecibirEtiquetado";

const FORM_TITLE = "Información de la Entrega (solo lectura)";

async function scanAssignment() {
  fireEvent.change(screen.getByPlaceholderText("Escribí o pegá el código"), {
    target: { value: "TQR-OC123-1" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Validar código" }));
  await screen.findByText(FORM_TITLE);
}

describe("RecibirEtiquetado return gating", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.error = null;
    mocks.registerReturn.mockResolvedValue({ returnId: "ret-1" });
    render(<RecibirEtiquetado />);
  });

  it("keeps the scanned assignment when registerReturn fails", async () => {
    mocks.registerReturn.mockResolvedValue(false);
    await scanAssignment();

    fireEvent.click(screen.getByRole("button", { name: /Registrar Recepción/ }));

    await waitFor(() => expect(mocks.registerReturn).toHaveBeenCalledTimes(1));
    // The action resolved false: the form must NOT be cleared.
    expect(screen.getByText(FORM_TITLE)).toBeInTheDocument();
  });

  it("clears the scanned assignment only after registerReturn resolves true", async () => {
    await scanAssignment();

    fireEvent.click(screen.getByRole("button", { name: /Registrar Recepción/ }));

    await waitFor(() => expect(mocks.registerReturn).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByText(FORM_TITLE)).not.toBeInTheDocument());
  });

  it("renders the context error as an alert", () => {
    mocks.error = "No se encontró entrega asociada a este QR";
    render(<RecibirEtiquetado />);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "No se encontró entrega asociada a este QR",
    );
  });
});
