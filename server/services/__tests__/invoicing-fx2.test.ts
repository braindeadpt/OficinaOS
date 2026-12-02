import { marginVatCents } from "@shared/fiscal.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installInvoicingCloudShim } from "./invoicing-cloud-shim.js";

const mocks = vi.hoisted(() => ({ decryptSecret: vi.fn() }));
vi.mock("../../lib/crypto.js", () => ({
  decryptSecret: mocks.decryptSecret,
}));

import { issueInvoiceForSale } from "../invoicing.service.js";

const log = {
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
} as never;

function jsonRes(status: number, body: object | null) {
  return Promise.resolve({
    json: () => Promise.resolve(body),
    ok: status >= 200 && status < 300,
    status,
  } as Response);
}

function fakePrisma(fiscalRegion: string, items: object[] = []) {
  return {
    customer: { update: vi.fn() },
    job: {
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    jobPart: { findMany: vi.fn(async () => []) },
    jobRepair: { findMany: vi.fn(async () => []) },
    sale: {
      findUnique: vi.fn(async () => ({
        customer: null,
        id: "s1",
        invoiceDocId: null,
        items:
          items.length > 0
            ? items
            : [
                {
                  itemCode: "SRV-REPARACAO",
                  lineTotal: 116,
                  name: "Reparação",
                  quantity: 1,
                  unitPrice: 116,
                },
              ],
        payments: [
          {
            amount:
              items.length > 0
                ? items.reduce(
                    (sum, item) =>
                      sum + Number((item as { lineTotal?: number }).lineTotal),
                    0
                  )
                : 116,
          },
        ],
        saleCode: "VND-1",
      })),
      update: vi.fn(),
    },
    shopSettings: {
      findUnique: vi.fn(async () => ({
        cloudEntitlements: ["invoicing"],
        cloudSyncedAt: new Date(),
        fiscalRegion,
        cloudApiUrl: "https://cloud.example.test",
        cloudShopTokenEncrypted: "enc-cloud-token",
        invoicingEnabled: true,
        invoicingTaxName: "IVA23",
      })),
    },
  } as never;
}

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.decryptSecret.mockReturnValue("secret-api-key");
  fetchSpy = vi.fn();
  installInvoicingCloudShim(fetchSpy);
});

function mockIx(region: string) {
  const rate = { ACORES: 16, CONTINENTE: 23, MADEIRA: 22 }[region] ?? 23;
  const taxName = `IVA${rate}`;
  fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("/taxes.json")) {
      return jsonRes(200, {
        taxes: [
          { name: taxName, value: rate },
          { name: "IVA0", value: 0 },
        ],
      });
    }
    if (u.includes("simplified_invoices.json") && init?.method === "POST") {
      return jsonRes(200, {
        simplified_invoice: {
          id: 10,
          inverted_sequence_number: "FS 2026/1",
          permalink: "https://ix/doc",
        },
      });
    }
    return jsonRes(200, {});
  });
}

function createPayload() {
  const createCall = fetchSpy.mock.calls.find(
    ([url, init]) =>
      String(url).includes("simplified_invoices.json") &&
      (init as RequestInit | undefined)?.method === "POST"
  );
  if (!createCall) {
    throw new Error("document create call not found");
  }
  return JSON.parse(String((createCall?.[1] as RequestInit).body));
}

describe("FX2 — IVA regional e regime da margem (InvoiceXpress simulado)", () => {
  it.each([
    ["ACORES", "IVA16"],
    ["MADEIRA", "IVA22"],
    ["CONTINENTE", "IVA23"],
  ])("loja em %s emite serviço com %s", async (region, taxName) => {
    mockIx(region);
    await issueInvoiceForSale(fakePrisma(region), "s1", log);
    const payload = createPayload();
    expect(payload.invoice.items[0]).toMatchObject({
      code: "SRV-REPARACAO",
      name: "SRV-REPARACAO",
      tax: { name: taxName },
    });
  });

  it("usado de retoma sai a 0% com M13 e menção do regime da margem", async () => {
    mockIx("CONTINENTE");
    await issueInvoiceForSale(
      fakePrisma("CONTINENTE", [
        {
          itemCode: "RET-2026-000001",
          lineTotal: 223,
          name: "iPhone 12 usado",
          quantity: 1,
          taxExemptionReason: "M13",
          tradeInId: "ti-1",
          unitPrice: 223,
        },
      ]),
      "s1",
      log
    );
    const payload = createPayload();
    expect(payload.invoice.items[0]).toMatchObject({
      code: "RET-2026-000001",
      tax: { name: "IVA0" },
      tax_exemption: "M13",
    });
    expect(payload.invoice.items[0].description).toContain(
      "Regime da margem de lucro – Bens em segunda mão"
    );
    expect(payload.invoice.observations).toContain("Regime da margem");
    expect(payload.invoice.tax_exemption).toBe("M13");
  });

  it("margem 123 € no Continente apura 23 € de IVA; margem negativa apura 0", () => {
    expect(marginVatCents(12_300, 23)).toBe(2300);
    expect(marginVatCents(-500, 23)).toBe(0);
  });

  it("conta com «Isento» a 0 % → linha M13 emitida com esse imposto", async () => {
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, {
          taxes: [
            { name: "IVA23", value: 23 },
            { name: "Isento", value: 0 },
          ],
        });
      }
      if (u.includes("simplified_invoices.json") && init?.method === "POST") {
        return jsonRes(200, {
          simplified_invoice: { id: 10, inverted_sequence_number: "FS 2026/1" },
        });
      }
      return jsonRes(200, {});
    });
    await issueInvoiceForSale(
      fakePrisma("CONTINENTE", [
        {
          itemCode: "RET-2026-000001",
          lineTotal: 223,
          name: "iPhone 12 usado",
          quantity: 1,
          taxExemptionReason: "M13",
          tradeInId: "ti-1",
          unitPrice: 223,
        },
      ]),
      "s1",
      log
    );
    const payload = createPayload();
    expect(payload.invoice.items[0].tax).toEqual({ name: "Isento" });
    expect(payload.invoice.items[0].tax_exemption).toBe("M13");
  });

  it("conta com «IVA0» a 0 % → linha M13 emitida com esse imposto", async () => {
    mockIx("CONTINENTE");
    await issueInvoiceForSale(
      fakePrisma("CONTINENTE", [
        {
          itemCode: "RET-2026-000001",
          lineTotal: 223,
          name: "iPhone 12 usado",
          quantity: 1,
          taxExemptionReason: "M13",
          tradeInId: "ti-1",
          unitPrice: 223,
        },
      ]),
      "s1",
      log
    );
    expect(createPayload().invoice.items[0].tax).toEqual({ name: "IVA0" });
  });

  it("«Isento» tem preferência sobre «IVA0» quando ambos existem", async () => {
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, {
          taxes: [
            { name: "IVA23", value: 23 },
            { name: "IVA0", value: 0 },
            { name: "Isento", value: 0 },
          ],
        });
      }
      if (u.includes("simplified_invoices.json") && init?.method === "POST") {
        return jsonRes(200, {
          simplified_invoice: { id: 10, inverted_sequence_number: "FS 2026/1" },
        });
      }
      return jsonRes(200, {});
    });
    await issueInvoiceForSale(
      fakePrisma("CONTINENTE", [
        {
          itemCode: "RET-2026-000001",
          lineTotal: 223,
          name: "iPhone 12 usado",
          quantity: 1,
          taxExemptionReason: "M13",
          tradeInId: "ti-1",
          unitPrice: 223,
        },
      ]),
      "s1",
      log
    );
    expect(createPayload().invoice.items[0].tax).toEqual({ name: "Isento" });
  });

  it("outro imposto de 0 % com nome livre é usado quando falta «Isento»/«IVA0»", async () => {
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return jsonRes(200, {
          taxes: [
            { name: "IVA23", value: 23 },
            { name: "Isenção marginal", value: 0 },
          ],
        });
      }
      if (u.includes("simplified_invoices.json") && init?.method === "POST") {
        return jsonRes(200, {
          simplified_invoice: { id: 10, inverted_sequence_number: "FS 2026/1" },
        });
      }
      return jsonRes(200, {});
    });
    await issueInvoiceForSale(
      fakePrisma("CONTINENTE", [
        {
          itemCode: "RET-2026-000001",
          lineTotal: 223,
          name: "iPhone 12 usado",
          quantity: 1,
          taxExemptionReason: "M13",
          tradeInId: "ti-1",
          unitPrice: 223,
        },
      ]),
      "s1",
      log
    );
    expect(createPayload().invoice.items[0].tax).toEqual({
      name: "Isenção marginal",
    });
  });

  it("conta sem nenhum imposto a 0 % → erro claro e nada emitido", async () => {
    fetchSpy.mockImplementation((url: string) => {
      if (String(url).includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      return jsonRes(200, {});
    });
    await expect(
      issueInvoiceForSale(
        fakePrisma("CONTINENTE", [
          {
            itemCode: "RET-2026-000001",
            lineTotal: 223,
            name: "iPhone 12 usado",
            quantity: 1,
            taxExemptionReason: "M13",
            tradeInId: "ti-1",
            unitPrice: 223,
          },
        ]),
        "s1",
        log
      )
    ).rejects.toMatchObject({
      code: "INVOICING_REGION_TAX_MISSING",
      details: { context: "zero" },
    });
    expect(
      fetchSpy.mock.calls.some(
        ([url, init]) =>
          String(url).includes("simplified_invoices.json") &&
          (init as RequestInit | undefined)?.method === "POST"
      )
    ).toBe(false);
  });

  it("imposto da região em falta no InvoiceXpress → erro claro e nada emitido", async () => {
    fetchSpy.mockImplementation((url: string) => {
      if (String(url).includes("/taxes.json")) {
        return jsonRes(200, { taxes: [{ name: "IVA23", value: 23 }] });
      }
      return jsonRes(200, {});
    });
    await expect(
      issueInvoiceForSale(fakePrisma("MADEIRA"), "s1", log)
    ).rejects.toMatchObject({ code: "INVOICING_REGION_TAX_MISSING" });
    expect(
      fetchSpy.mock.calls.some(
        ([url, init]) =>
          String(url).includes("simplified_invoices.json") &&
          (init as RequestInit | undefined)?.method === "POST"
      )
    ).toBe(false);
  });
});
