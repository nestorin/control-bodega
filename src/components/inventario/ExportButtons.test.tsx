import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExportButtons } from "./ExportButtons";
import type { GridData } from "@/types/csvImport";

const gridData: GridData = {
  rows: [
    {
      productId: "product-1",
      productName: "Agua mineral",
      productSku: "AG-1",
      monthlyCajas: Array(12).fill(1),
      monthlyTarimas: Array(12).fill(2),
      rowTotalCajas: 12,
      rowTotalTarimas: 24,
    },
  ],
  columnTotalsCajas: Array(12).fill(1),
  columnTotalsTarimas: Array(12).fill(2),
  grandTotalCajas: 12,
  grandTotalTarimas: 24,
  filters: { warehouseId: "warehouse-1", year: 2026 },
  lastUpdated: new Date("2026-12-01T00:00:00Z"),
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Inventory grid export units", () => {
  it.each([
    ["cajas", "Total (cajas)"],
    ["tarimas", "Total (tarimas)"],
  ] as const)("labels CSV and PDF totals in %s mode", async (viewMode, header) => {
    let csvBlob: Blob | undefined;
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn((blob: Blob) => {
        csvBlob = blob;
        return "blob:inventory-grid";
      }),
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const printDocument = { write: vi.fn(), close: vi.fn() };
    vi.spyOn(window, "open").mockReturnValue({
      document: printDocument,
      focus: vi.fn(),
      print: vi.fn(),
    } as unknown as Window);

    render(
      <ExportButtons
        gridData={gridData}
        filters={{ warehouseId: "warehouse-1", year: 2026 }}
        viewMode={viewMode}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /CSV/ }));
    expect(csvBlob).toBeInstanceOf(Blob);
    expect(await csvBlob!.text()).toContain(header);

    fireEvent.click(screen.getByRole("button", { name: /PDF/ }));
    expect(printDocument.write).toHaveBeenCalledWith(expect.stringContaining(`<th>${header}</th>`));
  });
});
