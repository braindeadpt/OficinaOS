import { beforeEach, describe, expect, it, vi } from "vitest";

const toBuffer = vi.fn(async (url: string) => Buffer.from(url, "utf8"));

vi.mock("qrcode", () => ({
  default: { toBuffer },
}));

describe("generateTrackingQr", () => {
  beforeEach(() => {
    toBuffer.mockClear();
  });

  it("builds a tracking URL without embedding phone4", async () => {
    const { generateTrackingQr } = await import("../receipt.service.js");
    const buf = await generateTrackingQr(
      "REP-2026-000001-AABBCCDD",
      "https://loja.example.com",
      "5678"
    );
    expect(buf).not.toBeNull();
    expect(toBuffer).toHaveBeenCalledWith(
      "https://loja.example.com/tracking/REP-2026-000001-AABBCCDD",
      expect.objectContaining({ type: "png", width: 200 })
    );
  });

  it("returns null when baseUrl is empty", async () => {
    const { generateTrackingQr } = await import("../receipt.service.js");
    expect(await generateTrackingQr("REP-2026-000001-AABBCCDD", "")).toBeNull();
    expect(toBuffer).not.toHaveBeenCalled();
  });
});
