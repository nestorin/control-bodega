/**
 * PalletCapture — Unit tests for the shared pallet capture component
 *
 * Tests:
 * - Initial state with empty pallets
 * - Totals display
 * - Manual QR input with validation
 * - Scan button presence
 */

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { PalletCapture } from "@/components/labeling/PalletCapture";

// Mock authorization and warehouse scope
vi.mock("@/hooks/useAuthorization", () => ({
  useAuthorization: () => ({
    user: { uid: "test-user" },
    canQuery: true,
    warehouseIds: ["wh-test-1"],
  }),
  isPermissionDenied: () => false,
}));

vi.mock("@/hooks/useWarehouseScope", () => ({
  useWarehouseScope: () => ({
    accessibleWarehouseIds: ["wh-test-1"],
    warehouseScopeKey: "scope-test",
  }),
}));

vi.mock("@/lib/firebase", () => ({ db: {} }));
vi.mock("@/config/featureFlags", () => ({ isFeatureEnabled: () => false }));

describe("PalletCapture", () => {
  const mockOnScanSuccess = vi.fn();
  const mockOnChange = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders with initial empty state", () => {
    render(<PalletCapture onChange={mockOnChange} onScanSuccess={mockOnScanSuccess} />);

    expect(screen.getByLabelText("Escáner QR")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /iniciar escaneo/i })).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/pegar código qr/i)).toBeInTheDocument();
  });

  it("validates QR format for manual input", () => {
    render(<PalletCapture onChange={mockOnChange} onScanSuccess={mockOnScanSuccess} />);

    const input = screen.getByPlaceholderText(/pegar código qr/i);
    fireEvent.change(input, { target: { value: "INVALID-QR" } });

    const submitButton = screen.getByRole("button", { name: /agregar/i });
    fireEvent.click(submitButton);

    expect(screen.getByText(/debe empezar con tqr-/i)).toBeInTheDocument();
  });

  it("calls onScanSuccess when valid QR is submitted manually", async () => {
    mockOnScanSuccess.mockResolvedValue({
      qr: "TQR-MANUAL-1",
      palletId: "pallet-m-1",
      productId: "prod-1",
      productName: "Test Product",
      lot: "L-TEST",
      expiryDate: "2027-05-15",
      boxes: 10,
      warehouseId: "wh-1",
      status: "VALID",
      isDuplicate: false,
    });

    render(<PalletCapture onChange={mockOnChange} onScanSuccess={mockOnScanSuccess} />);

    const input = screen.getByPlaceholderText(/pegar código qr/i);
    fireEvent.change(input, { target: { value: "TQR-MANUAL-1" } });

    const submitButton = screen.getByRole("button", { name: /agregar/i });
    fireEvent.click(submitButton);

    expect(mockOnScanSuccess).toHaveBeenCalledWith("TQR-MANUAL-1");
  });
});
