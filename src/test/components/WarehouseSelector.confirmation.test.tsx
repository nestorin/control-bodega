/**
 * WarehouseSelector confirmation feedback test.
 *
 * Verifies that when a warehouse is selected, a confirmation badge
 * appears briefly to indicate the action was received.
 */
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach } from "vitest";
import "@testing-library/jest-dom";
import { WarehouseSelector } from "@/components/inventario/WarehouseSelector";

// Mock the useWarehouseScope hook
vi.mock("@/hooks/useWarehouseScope", () => ({
  useWarehouseScope: () => ({
    accessibleWarehouseIds: ["wh-tehuacan-1", "wh-tehuacan-2"],
  }),
}));

// Mock the catalogos context
vi.mock("@/context/CatalogosContext", () => ({
  useOptionalCatalogosContext: () => ({
    catalogoAlmacenes: [
      { id: "wh-tehuacan-1", nombre: "Tehuacan-1" },
      { id: "wh-tehuacan-2", nombre: "Tehuacan-2" },
    ],
  }),
}));

describe("WarehouseSelector confirmation feedback", () => {
  const handleChange = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does not show confirmation badge by default when mounted with warehouse value", () => {
    render(<WarehouseSelector value="wh-tehuacan-1" onChange={handleChange} />);

    // Initially, no confirmation should be visible
    expect(screen.queryByText("Almacén actualizado")).not.toBeInTheDocument();
  });

  it("shows confirmation badge when user selects a warehouse from 'Todos'", async () => {
    render(<WarehouseSelector value="all" onChange={handleChange} />);

    // Select a specific warehouse
    const select = screen.getByRole("combobox", { name: "Filtrar por almacén" });
    fireEvent.change(select, { target: { value: "wh-tehuacan-1" } });

    // Wait a tick for the state update
    await waitFor(() => {
      // Find the badge by its class and verify its content
      const badge = document.querySelector(".fade-in-out");
      expect(badge).toBeInTheDocument();
      expect(badge).toHaveTextContent("✓ Almacén actualizado");
    });

    expect(handleChange).toHaveBeenCalledWith("wh-tehuacan-1");
  });

  it("does not show confirmation badge when 'Todos' is selected", () => {
    render(<WarehouseSelector value="wh-tehuacan-1" onChange={handleChange} />);

    // Select 'Todos' option
    const select = screen.getByRole("combobox", { name: "Filtrar por almacén" });
    fireEvent.change(select, { target: { value: "all" } });

    // No confirmation badge should appear for 'all' option
    expect(screen.queryByText("Almacén actualizado")).not.toBeInTheDocument();
    expect(handleChange).toHaveBeenCalledWith("all");
  });
});
