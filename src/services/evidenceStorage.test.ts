import { describe, expect, it, vi } from "vitest";
import { resolveEvidenceStorageReference, versionedEvidenceFileName } from "./evidenceStorage";

vi.mock("firebase/storage", () => ({
  getBlob: vi.fn(),
  ref: vi.fn((_storage: unknown, path: string) => ({ fullPath: path })),
}));

const storage = { app: { options: { storageBucket: "example-bucket.appspot.com" } } } as never;
const canonicalPath =
  "organizations/org_exepa_001/warehouses/wh-1/receptions/rec-1/evidence/trailer.jpg";

describe("resolveEvidenceStorageReference", () => {
  it("accepts canonical app-owned evidence paths", () => {
    expect(resolveEvidenceStorageReference(storage, canonicalPath)).toEqual({
      fullPath: canonicalPath,
    });
  });

  it("accepts an encoded legacy download URL only for the configured bucket and evidence paths", () => {
    const encodedPath = encodeURIComponent(canonicalPath);
    const url = `https://firebasestorage.googleapis.com/v0/b/example-bucket.appspot.com/o/${encodedPath}?alt=media&token=legacy`;
    expect(resolveEvidenceStorageReference(storage, url)).toEqual({ fullPath: url });
  });

  it.each([
    "https://example.com/evidence.jpg",
    `https://firebasestorage.googleapis.com/v0/b/other-bucket/o/${encodeURIComponent(canonicalPath)}?alt=media`,
    `https://firebasestorage.googleapis.com/v0/b/example-bucket.appspot.com/o/${encodeURIComponent("organizations/org_exepa_001/warehouses/wh-1/receptions/rec-1/evidence/untrusted.jpg")}`,
    "https://firebasestorage.googleapis.com/v0/b/%ZZ/o/invalid",
  ])("rejects untrusted or malformed storage URLs", (url) => {
    expect(() => resolveEvidenceStorageReference(storage, url)).toThrow();
  });

  it("accepts a versioned evidence path", () => {
    const versionedPath =
      "organizations/org_exepa_001/warehouses/wh-1/receptions/rec-1/evidence/trailer-l8x2k3jd9f.jpg";
    expect(resolveEvidenceStorageReference(storage, versionedPath)).toEqual({
      fullPath: versionedPath,
    });
  });

  it.each([
    "organizations/org_exepa_001/warehouses/wh-1/receptions/rec-1/evidence/trailer-../secret.jpg",
    "organizations/org_exepa_001/warehouses/wh-1/receptions/rec-1/evidence/trailer-abc.def.jpg",
  ])("rejects an evidence path with an unsafe version suffix", (path) => {
    expect(() => resolveEvidenceStorageReference(storage, path)).toThrow();
  });
});

describe("versionedEvidenceFileName", () => {
  it("keeps the slot and produces a name the resolver accepts", () => {
    const name = versionedEvidenceFileName("trailer", "jpg");
    expect(name).toMatch(/^trailer-[A-Za-z0-9]{1,40}\.jpg$/);

    const path = `organizations/org_exepa_001/warehouses/wh-1/receptions/rec-1/evidence/${name}`;
    expect(resolveEvidenceStorageReference(storage, path)).toEqual({ fullPath: path });
  });

  it("never repeats a name for two consecutive edits", () => {
    const first = versionedEvidenceFileName("trailer", "jpg");
    const second = versionedEvidenceFileName("trailer", "jpg");
    expect(first).not.toBe(second);
  });
});
