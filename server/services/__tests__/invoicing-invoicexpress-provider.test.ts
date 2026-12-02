import { beforeEach, describe, expect, it, vi } from "vitest";
import { getInvoicingProvider } from "../invoicing/factory.js";
import { createInvoiceXpressProvider } from "../invoicing/invoicexpress.provider.js";
import type {
  CreateInvoiceInput,
  DocumentKind,
} from "../invoicing/provider.js";
import { ProviderError } from "../invoicing/provider.js";

function jsonRes(status: number, body: object | null) {
  return Promise.resolve({
    json: () => Promise.resolve(body),
    ok: status >= 200 && status < 300,
    status,
  } as Response);
}

function inputFor(kind: DocumentKind): CreateInvoiceInput {
  return {
    customer: {
      code: "OFX-c1",
      email: "cliente@example.com",
      name: "Cliente",
      taxId: "123456789",
    },
    date: "2026-12-02",
    dueDate: "2026-12-02",
    idempotencyKey: "sale:s1",
    kind,
    lines: [
      {
        description: "Serviço",
        itemCode: "SRV-REPARACAO",
        quantity: 1,
        taxExternalId: "IVA23",
        unitPriceNet: 100,
      },
    ],
    payments: [{ amount: 123, method: "CARD" }],
    reference: "VND-1",
  };
}

const envelopes: Record<DocumentKind, string> = {
  FR: "invoice_receipt",
  FS: "simplified_invoice",
  FT: "invoice",
};
const paths: Record<DocumentKind, string> = {
  FR: "invoice_receipts",
  FS: "simplified_invoices",
  FT: "invoices",
};

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
});

describe("InvoiceXpressProvider — createDocument", () => {
  it.each([
    "FR",
    "FS",
    "FT",
  ] as const)("cria %s no caminho e corpo v2 esperados", async (kind) => {
    fetchSpy.mockResolvedValueOnce(
      await jsonRes(200, { [envelopes[kind]]: { id: 42, state: "draft" } })
    );
    const provider = createInvoiceXpressProvider({
      account: "loja-fix",
      apiKey: "secret-key",
    });

    const created = await provider.createDocument(inputFor(kind));

    expect(created.externalId).toBe("42");
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      `https://loja-fix.app.invoicexpress.com/${paths[kind]}.json?api_key=secret-key`
    );
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "content-type": "application/json" });
    const body = JSON.parse(String(init.body));
    expect(body.proprietary_uid).toBe("sale:s1");
    expect(body.invoice).toMatchObject({
      client: {
        code: "OFX-c1",
        email: "cliente@example.com",
        fiscal_id: "123456789",
        name: "Cliente",
      },
      date: "02/12/2026",
      due_date: "02/12/2026",
      reference: "VND-1",
    });
    expect(body.invoice.items[0]).toEqual({
      code: "SRV-REPARACAO",
      description: "Serviço",
      name: "SRV-REPARACAO",
      quantity: 1,
      tax: { name: "IVA23" },
      unit_price: "100.0000",
    });
  });
});

describe("InvoiceXpressProvider — erros neutros", () => {
  it("422 validação → ProviderError validation com campos", async () => {
    fetchSpy.mockResolvedValueOnce(
      await jsonRes(422, { errors: { email: ["is invalid"] } })
    );
    const provider = createInvoiceXpressProvider({
      account: "loja-fix",
      apiKey: "secret-key",
    });

    const err = await provider
      .createDocument(inputFor("FR"))
      .catch((error: unknown) => error);

    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({
      ambiguous: false,
      fields: [{ field: "email", message: "is invalid" }],
      kind: "validation",
      providerStatus: 422,
    });
  });

  it("falha de rede → ProviderError network ambíguo", async () => {
    fetchSpy.mockRejectedValueOnce(new TypeError("network down"));
    const provider = createInvoiceXpressProvider({
      account: "loja-fix",
      apiKey: "secret-key",
    });

    await expect(provider.createDocument(inputFor("FR"))).rejects.toMatchObject(
      {
        ambiguous: true,
        kind: "network",
      }
    );
  });

  it("404 → ProviderError not_found", async () => {
    fetchSpy.mockResolvedValueOnce(await jsonRes(404, null));
    const provider = createInvoiceXpressProvider({
      account: "loja-fix",
      apiKey: "secret-key",
    });

    await expect(provider.getDocument("999", "FR")).rejects.toMatchObject({
      kind: "not_found",
      providerStatus: 404,
    });
  });
});

describe("InvoiceXpressProvider — estados e PDF", () => {
  it("finalizeDocument e settleDocument usam change-state separado", async () => {
    fetchSpy
      .mockResolvedValueOnce(
        await jsonRes(200, { simplified_invoice: { id: 55 } })
      )
      .mockResolvedValueOnce(
        await jsonRes(200, { simplified_invoice: { id: 55 } })
      );
    const provider = createInvoiceXpressProvider({
      account: "loja-fix",
      apiKey: "secret-key",
    });

    await provider.finalizeDocument("55", "FS");
    await provider.settleDocument("55", "FS");

    for (const [index, state] of [
      [0, "finalized"],
      [1, "settled"],
    ] as const) {
      const [url, init] = fetchSpy.mock.calls[index] as [string, RequestInit];
      expect(url).toContain("/simplified_invoices/55/change-state.json");
      expect(init.method).toBe("PUT");
      expect(JSON.parse(String(init.body))).toEqual({
        invoice: { state },
      });
    }
  });

  it("getDocumentPdf espera pelo 202, descarrega bytes e não devolve o URL", async () => {
    fetchSpy
      .mockResolvedValueOnce(await jsonRes(202, {}))
      .mockResolvedValueOnce(
        await jsonRes(200, { output: { pdfUrl: "https://pdf.example/doc" } })
      )
      .mockResolvedValueOnce({
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
        ok: true,
        status: 200,
      } as Response);
    const provider = createInvoiceXpressProvider({
      account: "loja-fix",
      apiKey: "secret-key",
    });

    const pdf = await provider.getDocumentPdf("55", "FS");

    expect(Array.from(pdf.bytes ?? [])).toEqual([1, 2, 3]);
    expect(pdf).not.toHaveProperty("url");
    expect(String(fetchSpy.mock.calls[0][0])).toContain("/api/pdf/55.json");
    expect(String(fetchSpy.mock.calls[2][0])).toBe("https://pdf.example/doc");
  });
});

describe("InvoiceXpressProvider — normalização defensiva", () => {
  it("listTaxes não aceita um imposto sem valor como 0%", async () => {
    fetchSpy.mockResolvedValueOnce(
      await jsonRes(200, {
        taxes: [
          { name: "Sem valor" },
          { name: "Isento", value: "0" },
          { name: "IVA0", value: 0 },
        ],
      })
    );
    const provider = createInvoiceXpressProvider({
      account: "loja-fix",
      apiKey: "secret-key",
    });

    await expect(provider.listTaxes()).resolves.toEqual([
      { externalId: "Isento", name: "Isento", value: "0" },
      { externalId: "IVA0", name: "IVA0", value: 0 },
    ]);
  });

  it("mantém campos omitidos fora do documento normalizado", async () => {
    fetchSpy.mockResolvedValueOnce(
      await jsonRes(200, { invoice_receipt: { id: 42, state: "final" } })
    );
    const provider = createInvoiceXpressProvider({
      account: "loja-fix",
      apiKey: "secret-key",
    });

    const doc = await provider.getDocument("42", "FR");

    expect(doc).toMatchObject({ externalId: "42", state: "final" });
    expect(doc).not.toHaveProperty("lines");
    expect(doc).not.toHaveProperty("netTotal");
    expect(doc).not.toHaveProperty("taxTotal");
  });

  it("create 2xx malformado é ambíguo para acionar a recuperação", async () => {
    fetchSpy.mockResolvedValueOnce(
      await jsonRes(200, {
        invoice_receipt: { id: 42, items: {}, state: "draft" },
      })
    );
    const provider = createInvoiceXpressProvider({
      account: "loja-fix",
      apiKey: "secret-key",
    });

    await expect(provider.createDocument(inputFor("FR"))).rejects.toMatchObject(
      { ambiguous: true, kind: "ambiguous" }
    );
  });
});

describe("getInvoicingProvider", () => {
  it("aceita o default InvoiceXpress e recusa outro fornecedor com erro claro", () => {
    expect(
      getInvoicingProvider({ account: "loja-fix", apiKey: "secret-key" })
        .provider
    ).toBe("invoicexpress");
    expect(() =>
      getInvoicingProvider({
        account: "loja-fix",
        apiKey: "secret-key",
        provider: "moloni",
      })
    ).toThrowError(
      expect.objectContaining({
        code: "INVOICING_NOT_CONFIGURED",
        details: expect.objectContaining({ provider: "moloni" }),
      })
    );
  });
});
