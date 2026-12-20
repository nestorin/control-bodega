import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Paso1 } from "@/screens/Embarques";
import { uploadShipmentEvidence } from "@/services/shipmentEvidence";

const uploadBytes = vi.hoisted(() => vi.fn());
vi.mock("firebase/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("firebase/storage")>();
  return {
    ...actual,
    ref: (_storage: unknown, path: string) => path,
    uploadBytes,
  };
});

vi.mock("@/hooks/useOcr", () => ({
  useOcr: () => ({
    runOcr: vi.fn(),
    loading: false,
    result: null,
    error: null,
    clear: vi.fn(),
  }),
}));

const catalog = [
  {
    id: "prod-1",
    nombre: "Producto canónico",
    sku: "P-001",
    categoria: "General",
    unidad: "cajas" as const,
    activo: true,
  },
];

function state() {
  return {
    id: "p-1",
    nombre: "",
    productId: undefined,
    cantidad: 10,
    unidad: "cajas" as const,
    precioUnitario: 0,
    piezasPorCaja: "",
    cajasPorTarima: "",
    tarimasDeclaradas: 0,
  };
}

describe("Embarques product selection", () => {
  it("accepts a visible catalog selection and advances with the canonical product id", () => {
    let current = {
      id: "EMB-1",
      folio: "FAC-1",
      cliente: "Cliente",
      bodega: "Tehuacan-1",
      productos: [state()],
      tarimasEscaneadas: [],
      evidencePhotos: {
        loadedTrailer: [],
        trailerBox: "",
        internalSeal: "",
        externalSeal: "",
        signedDocument: "",
        invoice: "factura.jpg",
        carrier: "",
      },
      status: "programado" as const,
      paso: 1 as const,
      fechaCreacion: "2026-01-01",
    };
    const onChange = vi.fn((next) => {
      current = next;
    });
    const onNext = vi.fn();
    const view = render(
      <Paso1
        embarque={current}
        onChange={onChange}
        onNext={onNext}
        catalogoProductos={catalog}
        catalogoConversiones={[]}
        conversionSource="fallback"
      />,
    );

    fireEvent.change(screen.getByPlaceholderText("Buscar producto del catálogo…"), {
      target: { value: "Producto" },
    });
    fireEvent.mouseDown(screen.getByText("Producto canónico"));
    view.rerender(
      <Paso1
        embarque={current}
        onChange={onChange}
        onNext={onNext}
        catalogoProductos={catalog}
        catalogoConversiones={[]}
        conversionSource="fallback"
      />,
    );

    expect(screen.getByPlaceholderText("Buscar producto del catálogo…")).toHaveValue(
      "Producto canónico",
    );
    expect(current.productos[0].productId).toBe("prod-1");
    expect(screen.getByRole("button", { name: /Continuar a carga/ })).not.toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /Continuar a carga/ }));
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it("passes declared pallet counts to the next step as one atomic shipment update", () => {
    let current = {
      id: "EMB-2",
      folio: "FAC-2",
      cliente: "Cliente",
      bodega: "Tehuacan-2",
      productos: [
        {
          ...state(),
          nombre: "Producto canónico",
          productId: "prod-1",
          cantidad: 6,
        },
      ],
      tarimasEscaneadas: [],
      evidencePhotos: {
        loadedTrailer: [],
        trailerBox: "",
        internalSeal: "",
        externalSeal: "",
        signedDocument: "",
        invoice: "factura.jpg",
        carrier: "",
      },
      status: "programado" as const,
      paso: 1 as const,
      fechaCreacion: "2026-01-01",
    };
    const onChange = vi.fn((next) => {
      current = next;
    });
    const onNext = vi.fn();
    const props = () => ({
      embarque: current,
      onChange,
      onNext,
      catalogoProductos: catalog,
      catalogoConversiones: [],
      conversionSource: "fallback" as const,
    });
    const view = render(<Paso1 {...props()} />);

    fireEvent.change(screen.getByPlaceholderText("—"), { target: { value: "1" } });
    view.rerender(<Paso1 {...props()} />);
    onChange.mockClear();

    fireEvent.click(screen.getByRole("button", { name: /Continuar a carga/ }));

    expect(onChange).not.toHaveBeenCalled();
    expect(onNext).toHaveBeenCalledWith(
      expect.objectContaining({
        productos: [expect.objectContaining({ tarimasDeclaradas: 1 })],
      }),
    );
  });
});

describe("Embarques shipment preparation", () => {
  function embarque(overrides: Record<string, unknown> = {}) {
    return {
      id: "EMB-1",
      folio: "FAC-1",
      cliente: "Cliente",
      bodega: "Tehuacan-1",
      productos: [state()],
      tarimasEscaneadas: [],
      evidencePhotos: {
        loadedTrailer: [],
        trailerBox: "",
        internalSeal: "",
        externalSeal: "",
        signedDocument: "",
        invoice: "factura.jpg",
        carrier: "",
      },
      status: "programado" as const,
      paso: 1 as const,
      fechaCreacion: "2026-01-01",
      ...overrides,
    };
  }

  it("explains what is missing while the continue button is disabled", () => {
    render(
      <Paso1
        embarque={embarque({
          folio: "",
          cliente: "",
          evidencePhotos: {
            loadedTrailer: [],
            trailerBox: "",
            internalSeal: "",
            externalSeal: "",
            signedDocument: "",
            invoice: "",
            carrier: "",
          },
        })}
        onChange={vi.fn()}
        onNext={vi.fn()}
        catalogoProductos={catalog}
        catalogoConversiones={[]}
        conversionSource="fallback"
        onInvoiceUpload={vi.fn(async () => {})}
      />,
    );

    const button = screen.getByRole("button", { name: /Continuar a carga/ });
    expect(button).toBeDisabled();
    const notice = screen.getByTestId("shipment-missing-requirements");
    expect(notice).toHaveTextContent("folio");
    expect(notice).toHaveTextContent("cliente");
    expect(notice).toHaveTextContent("factura");
    expect(notice).toHaveTextContent("producto sin resolver");
  });

  it("shows a visible message when the invoice upload fails", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const view = render(
      <Paso1
        embarque={embarque()}
        onChange={vi.fn()}
        onNext={vi.fn()}
        catalogoProductos={catalog}
        catalogoConversiones={[]}
        conversionSource="fallback"
        onInvoiceUpload={vi.fn(async () => {
          throw new Error("La factura debe ser una imagen JPG, PNG o WebP o un PDF");
        })}
      />,
    );

    const input = view.container.querySelector('input[type="file"]');
    expect(input).not.toBeNull();
    fireEvent.change(input as HTMLInputElement, {
      target: { files: [new File(["invoice"], "invoice.png", { type: "image/png" })] },
    });

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "La factura debe ser una imagen JPG, PNG o WebP o un PDF",
      );
    });
    consoleError.mockRestore();
  });

  it("accepts a PDF invoice without an upload error so the operator can advance", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("crypto", { randomUUID: () => "00000000-0000-4000-8000-0000000000ff" });
    uploadBytes.mockReset().mockResolvedValue({});

    let current = embarque({
      productos: [{ ...state(), productId: "prod-1" }],
      evidencePhotos: {
        loadedTrailer: [],
        trailerBox: "",
        internalSeal: "",
        externalSeal: "",
        signedDocument: "",
        invoice: "",
        carrier: "",
      },
    });
    const onChange = vi.fn((next) => {
      current = next;
    });
    const onInvoiceUpload = vi.fn(async (file: File) => {
      const path = await uploadShipmentEvidence(
        {} as never,
        "org-1",
        "warehouse-2",
        "shipment-3",
        "invoice",
        file,
      );
      onChange({ ...current, evidencePhotos: { ...current.evidencePhotos, invoice: path } });
    });

    const paso1 = (embarqueState: typeof current) => (
      <Paso1
        embarque={embarqueState}
        onChange={onChange}
        onNext={vi.fn()}
        catalogoProductos={catalog}
        catalogoConversiones={[]}
        conversionSource="fallback"
        onInvoiceUpload={onInvoiceUpload}
      />
    );

    const view = render(paso1(current));
    const input = view.container.querySelector('input[type="file"]');
    expect(input).not.toBeNull();
    expect(input).toHaveAttribute("accept", "image/jpeg,image/png,image/webp,application/pdf");

    fireEvent.change(input as HTMLInputElement, {
      target: { files: [new File(["%PDF-1.4"], "factura.pdf", { type: "application/pdf" })] },
    });

    await waitFor(() => {
      expect(onInvoiceUpload).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(current.evidencePhotos.invoice).toContain("invoice.pdf");
    });

    // The PDF invoice is stored as-is: no upload error is shown to the operator.
    expect(screen.queryByRole("alert")).toBeNull();
    expect(uploadBytes).toHaveBeenCalledWith(
      expect.stringContaining("invoice.pdf"),
      expect.anything(),
      { contentType: "application/pdf" },
    );

    view.rerender(paso1(current));
    expect(screen.getByRole("button", { name: /Continuar a carga/ })).not.toBeDisabled();
    consoleError.mockRestore();
  });

  it("has min=0 on quantity input to prevent negative values", () => {
    let current = embarque({
      productos: [{ ...state() }],
    });
    const onChange = vi.fn();
    const onNext = vi.fn();

    // Need product name for product to resolve
    current = {
      ...current,
      productos: [{ ...state(), nombre: "Producto test", productId: "prod-1" }],
    };

    render(
      <Paso1
        embarque={current}
        onChange={onChange}
        onNext={onNext}
        catalogoProductos={catalog}
        catalogoConversiones={[]}
        conversionSource="fallback"
      />,
    );

    // Find the quantity input - it has placeholder "0"
    const cantInput = screen.getByPlaceholderText("0");
    expect(cantInput).toHaveAttribute("type", "number");
    expect(cantInput).toHaveAttribute("min", "0");
  });

  it("shows zero total for zero quantity, not negative", () => {
    // Create product with quantity=0 but still having a name for validation
    let current = embarque({
      productos: [
        {
          ...state(),
          nombre: "producto-test",
          productId: "prod-1",
          cantidad: 0,
          precioUnitario: 100,
        },
      ],
    });
    const onChange = vi.fn();
    const onNext = vi.fn();

    render(
      <Paso1
        embarque={current}
        onChange={onChange}
        onNext={onNext}
        catalogoProductos={catalog}
        catalogoConversiones={[]}
        conversionSource="fallback"
      />,
    );

    // The total should show $0.00
    const totalLabel = screen.getByText("Precio total");
    expect(totalLabel).toBeInTheDocument();
    const totalContainer = totalLabel.closest("div");
    expect(totalContainer).toBeInTheDocument();

    // The total should show 0.00, not negative
    const totalText = totalContainer!.textContent || "";
    expect(totalText).toContain("0.00");
    expect(totalText).not.toMatch(/-\$/);
  });

  it("does NOT create shipment in Firestore when form is opened, only on continue", () => {
    // This is a regression test for the bug where opening "Nuevo embarque"
    // immediately created a draft shipment in Firestore, appearing as a real
    // Programado shipment in the list.

    const createShipment = vi.fn().mockResolvedValue({ id: "shipment-created" });
    const onChange = vi.fn();
    const onNext = vi.fn();

    // Start with all required fields filled
    let current = embarque({
      folio: "FAC-TEST-001",
      cliente: "Cliente Test",
      evidencePhotos: {
        invoice: "invoice.jpg",
      },
      productos: [{ ...state(), nombre: "Producto test", productId: "prod-1" }],
    });

    render(
      <Paso1
        embarque={current}
        onChange={onChange}
        onNext={onNext}
        catalogoProductos={catalog}
        catalogoConversiones={[]}
        conversionSource="fallback"
        useFirestore={true}
        fsServices={{
          shipments: {
            createShipment,
          },
        }}
      />,
    );

    // Form is loaded - createShipment should NOT have been called yet
    expect(createShipment).not.toHaveBeenCalled();

    // Click "Continuar a carga de mercancía"
    fireEvent.click(screen.getByRole("button", { name: /Continuar a carga/ }));

    // Now createShipment should have been called
    expect(createShipment).toHaveBeenCalledTimes(1);
    const callArgs = createShipment.mock.calls[0][0];
    expect(callArgs.paso).toBe(2);
    // Note: status is set by the backend in createShipment(), not passed in data

    // operationId should be a valid string starting with "op-"
    const operationId = createShipment.mock.calls[0][2];
    expect(operationId).toMatch(/^op-\d+$/);
  });

  it("does NOT increase shipment count when form opens without Firestore", () => {
    // When Firestore is not available, the form should work purely locally
    // and not create any persistent records

    const onChange = vi.fn();
    const onNext = vi.fn();

    let current = embarque({
      productos: [{ ...state(), nombre: "producto-test", productId: "prod-1" }],
    });

    render(
      <Paso1
        embarque={current}
        onChange={onChange}
        onNext={onNext}
        catalogoProductos={catalog}
        catalogoConversiones={[]}
        conversionSource="fallback"
        // No useFirestore prop - works in local-only mode
      />,
    );

    // Form is loaded without Firestore
    expect(onChange).not.toHaveBeenCalled();

    // Click continue should just call onNext with the local draft
    fireEvent.click(screen.getByRole("button", { name: /Continuar a carga/ }));

    // onNext should be called but no Firestore write should happen
    expect(onNext).toHaveBeenCalledTimes(1);
  });
});
