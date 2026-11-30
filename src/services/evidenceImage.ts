/**
 * Evidence files are not always pictures: a shipment invoice or a signed
 * document can be the ORIGINAL PDF the operator uploaded.
 *
 * `pdf.addImage` cannot embed a PDF (it throws), so a PDF evidence entry is
 * rasterized with pdf.js: only its FIRST PAGE becomes an image for the report.
 * The stored file itself is never modified.
 */

export type EvidenceImageEntry = {
  kind: "image";
  data: string;
  format: "JPEG" | "PNG";
};

export type EvidenceTextEntry = {
  kind: "text";
  text: string;
};

export type EvidenceEntry = EvidenceImageEntry | EvidenceTextEntry;

/** True when a content type describes a PDF document. */
export function isPdfContentType(contentType: string | null | undefined): boolean {
  return (contentType ?? "").toLowerCase().includes("application/pdf");
}

/** True when a URL points to a PDF file. */
export function isPdfUrl(url: string): boolean {
  return /\.pdf($|[?#])/i.test(url);
}

/** The line printed when a PDF cannot be rasterized. */
export function evidenceFallbackText(label: string, url: string): string {
  return `${label} (documento PDF): ${url}`;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Evidence photo could not be read"));
    reader.readAsDataURL(blob);
  });
}

/**
 * Rasterizes the first page of a PDF and returns it as a PNG data URL.
 *
 * Returns null when the PDF cannot be rendered (no canvas, broken file,
 * unsupported browser): the caller degrades to a text line instead of failing
 * the whole report.
 */
export async function rasterizePdfFirstPage(blob: Blob): Promise<string | null> {
  try {
    // The imports are dynamic on purpose: a report that only carries images
    // must not pay for (nor fail because of) the PDF renderer.
    const pdfjsLib = await import("pdfjs-dist");
    const workerModule = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
    pdfjsLib.GlobalWorkerOptions.workerSrc = workerModule.default;

    const data = new Uint8Array(await blob.arrayBuffer());
    const pdf = await pdfjsLib.getDocument({ data }).promise;
    const page = await pdf.getPage(1);
    const viewport = page.getViewport({ scale: 1.5 });

    const canvas = document.createElement("canvas");
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const context = canvas.getContext("2d");
    if (!context) return null;

    await page.render({ canvas, canvasContext: context, viewport }).promise;
    return canvas.toDataURL("image/png");
  } catch (error) {
    console.error("PDF rasterization failed:", error);
    return null;
  }
}

/**
 * Loads an evidence entry for a PDF report.
 *
 * - An image becomes the data URL that `pdf.addImage` expects.
 * - A PDF becomes a rasterized first page, or a text line when it cannot be
 *   rendered. A PDF entry NEVER breaks the report.
 */
export async function loadEvidenceEntry(url: string, label: string): Promise<EvidenceEntry> {
  let response: Response;
  try {
    response = await fetch(url);
  } catch (error) {
    if (isPdfUrl(url)) return { kind: "text", text: evidenceFallbackText(label, url) };
    throw error;
  }

  const responseType = response.headers?.get?.("content-type") ?? null;
  if (!response.ok) {
    if (isPdfUrl(url) || isPdfContentType(responseType)) {
      return { kind: "text", text: evidenceFallbackText(label, url) };
    }
    throw new Error("Evidence photo download failed (" + response.status + ")");
  }

  const blob = await response.blob();
  if (isPdfContentType(blob.type) || isPdfContentType(responseType) || isPdfUrl(url)) {
    const raster = await rasterizePdfFirstPage(blob);
    if (raster) return { kind: "image", data: raster, format: "PNG" };
    return { kind: "text", text: evidenceFallbackText(label, url) };
  }

  const data = await blobToDataUrl(blob);
  return { kind: "image", data, format: blob.type.toLowerCase().includes("png") ? "PNG" : "JPEG" };
}
