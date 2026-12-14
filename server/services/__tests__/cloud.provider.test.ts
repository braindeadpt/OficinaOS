import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCloudInvoicingProvider } from "../invoicing/cloud.provider.js";
import type { CreateInvoiceInput } from "../invoicing/provider.js";
import { ProviderError } from "../invoicing/provider.js";

function jsonRes(status: number, body: object | null) {
  return Promise.resolve({
    json: () => Promise.resolve(body),
    ok: status >= 200 && status < 300,
    status,
  } as Response);
}

function bytesRes(status: number, bytes: Uint8Array, contentLength?: number) {
  return Promise.resolve({
    arrayBuffer: () => Promise.resolve(bytes.buffer.slice(0)),
    body: null,
    headers: {
      get: (name: string) =>
        name === "content-length" && contentLength !== undefined
          ? String(contentLength)
          : null,
    },
    ok: status >= 200 && status < 300,
    status,
  } as unknown as Response);
}

const provider = () =>
  createCloudInvoicingProvider({
    apiUrl: "https://cloud.example.test/",
    token: "shop-token",
  });

const invoiceInput: CreateInvoiceInput = {
  customer: null,
  date: "2026-12-02",
  dueDate: "2026-12-02",
  kind: "FR",
  lines: [
    {
      description: "Serviço",
      itemCode: "SRV",
      quantity: 1,
      taxExternalId: "IVA23",
      unitPriceNet: 10,
    },
  ],
  payments: [],
  reference: "VND-1",
};

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
});

describe("CloudInvoicingProvider — endpoints", () => {
  it("createDocument chama o caminho, método, corpo e Authorization certos", async () => {
    fetchSpy.mockResolvedValueOnce(
      await jsonRes(200, { document: { externalId: "d1", kind: "FR" } })
    );

    const created = await provider().createDocument(invoiceInput);

    expect(created.externalId).toBe("d1");
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://cloud.example.test/invoicing/documents");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      authorization: "Bearer shop-token",
      "content-type": "application/json",
    });
    expect(JSON.parse(String(init.body))).toMatchObject({
      idempotencyKey: "VND-1",
      reference: "VND-1",
    });
  });

  it("cada método simples usa o caminho e o método do contrato", async () => {
    fetchSpy.mockImplementation(async () =>
      jsonRes(200, {
        customer: { externalId: "c1" },
        customers: [],
        document: { externalId: "d1" },
        documents: [],
        ok: true,
        taxes: [],
      })
    );
    const p = provider();

    await p.listTaxes();
    await p.findCustomerByCode("OFX-1");
    await p.createCustomer({ name: "Cliente" });
    await p.updateCustomer("c1", { name: "Cliente" });
    await p.findDocumentsByReference("VND-1", "FR", "sale:s1");
    await p.getDocument("d1", "FR");
    await p.finalizeDocument("d1", "FR");
    await p.settleDocument("d1", "FR");
    await p.discardDraftDocument("d1", "FR");
    await p.sendDocumentByEmail("d1", "FR", {
      body: "corpo",
      email: "c@example.com",
      subject: "assunto",
    });

    const calls = fetchSpy.mock.calls as [string, RequestInit][];
    expect(calls.map(([url, init]) => [init.method ?? "GET", url])).toEqual([
      ["GET", "https://cloud.example.test/invoicing/taxes"],
      ["POST", "https://cloud.example.test/invoicing/customers/find"],
      ["POST", "https://cloud.example.test/invoicing/customers"],
      ["PUT", "https://cloud.example.test/invoicing/customers/c1"],
      [
        "GET",
        "https://cloud.example.test/invoicing/documents?kind=FR&reference=VND-1&idempotencyKey=sale%3As1",
      ],
      ["GET", "https://cloud.example.test/invoicing/documents/FR/d1"],
      ["POST", "https://cloud.example.test/invoicing/documents/FR/d1/finalize"],
      ["POST", "https://cloud.example.test/invoicing/documents/FR/d1/settle"],
      ["POST", "https://cloud.example.test/invoicing/documents/FR/d1/discard"],
      ["POST", "https://cloud.example.test/invoicing/documents/FR/d1/email"],
    ]);
    for (const [, init] of calls) {
      expect(init.headers).toMatchObject({
        authorization: "Bearer shop-token",
      });
    }
  });

  it("métodos Moloni usam os caminhos e corpos do contrato Cloud", async () => {
    fetchSpy.mockImplementation(async () =>
      jsonRes(200, {
        authorizeUrl: "https://moloni.example.test/authorize",
        companies: [{ id: "10", name: "Empresa" }],
        documentSets: [{ id: "20", name: "Série" }],
        ok: true,
        paymentMethods: [{ id: "30", name: "Numerário" }],
      })
    );
    const p = provider();

    await expect(p.startMoloni()).resolves.toEqual({
      authorizeUrl: "https://moloni.example.test/authorize",
    });
    await expect(p.listMoloniCompanies()).resolves.toEqual([
      { id: "10", name: "Empresa" },
    ]);
    await expect(p.listMoloniOptions("10")).resolves.toEqual({
      documentSets: [{ id: "20", name: "Série" }],
      paymentMethods: [{ id: "30", name: "Numerário" }],
    });
    await expect(
      p.chooseMoloniCompany({
        companyId: "10",
        documentSetId: "20",
        paymentMethodId: "30",
      })
    ).resolves.toBeUndefined();

    const calls = fetchSpy.mock.calls as [string, RequestInit][];
    expect(calls.map(([url, init]) => [init.method ?? "GET", url])).toEqual([
      ["POST", "https://cloud.example.test/shops/invoicing/moloni/start"],
      ["GET", "https://cloud.example.test/shops/invoicing/moloni/companies"],
      [
        "GET",
        "https://cloud.example.test/shops/invoicing/moloni/options?companyId=10",
      ],
      ["POST", "https://cloud.example.test/shops/invoicing/moloni/company"],
    ]);
    expect(JSON.parse(String(calls[3][1].body))).toEqual({
      companyId: "10",
      documentSetId: "20",
      paymentMethodId: "30",
    });
  });
});

describe("CloudInvoicingProvider — mapeamento de erros", () => {
  async function createError(
    status: number,
    body: object | null
  ): Promise<unknown> {
    fetchSpy.mockResolvedValueOnce(await jsonRes(status, body));
    return await provider()
      .createDocument(invoiceInput)
      .catch((error: unknown) => error);
  }

  it("504, rede, 5xx sem envelope e JSON inválido são ambíguos", async () => {
    expect(await createError(504, null)).toMatchObject({
      ambiguous: true,
      kind: "ambiguous",
    });
    fetchSpy.mockRejectedValueOnce(new TypeError("network down"));
    await expect(provider().createDocument(invoiceInput)).rejects.toMatchObject(
      { ambiguous: true, kind: "network" }
    );
    expect(await createError(500, null)).toMatchObject({
      ambiguous: true,
      kind: "ambiguous",
    });
    fetchSpy.mockResolvedValueOnce(await jsonRes(200, null));
    await expect(provider().createDocument(invoiceInput)).rejects.toMatchObject(
      { ambiguous: true, kind: "ambiguous" }
    );
  });

  it("5xx com envelope é ambíguo salvo 502 explicitamente não ambíguo", async () => {
    expect(
      await createError(500, {
        error: { code: "INTERNAL_ERROR", kind: "provider" },
      })
    ).toMatchObject({ ambiguous: true, kind: "provider" });

    expect(
      await createError(502, {
        error: {
          ambiguous: false,
          code: "INVOICING_PROVIDER_FAILED",
          conflict: true,
          fields: [{ field: "email", message: "inválido" }],
          kind: "validation",
        },
      })
    ).toMatchObject({
      ambiguous: false,
      conflict: true,
      fields: [{ field: "email", message: "inválido" }],
      kind: "validation",
    });

    expect(
      await createError(502, {
        error: { code: "INVOICING_PROVIDER_FAILED", kind: "validation" },
      })
    ).toMatchObject({ ambiguous: true, kind: "validation" });
  });

  it("409 conflict é ProviderError de conflito", async () => {
    expect(
      await createError(409, { error: { conflict: true, kind: "provider" } })
    ).toMatchObject({ conflict: true, kind: "provider" });
  });

  it("409 INVOICING_PENDING_ISSUANCE preserva referências e recuperação", async () => {
    fetchSpy.mockResolvedValueOnce(
      await jsonRes(409, {
        error: {
          ambiguous: true,
          code: "INVOICING_PENDING_ISSUANCE",
          conflict: true,
          references: ["VND-1", "REP-2"],
        },
      })
    );

    await expect(provider().createDocument(invoiceInput)).rejects.toMatchObject(
      {
        code: "INVOICING_PENDING_ISSUANCE",
        details: {
          ambiguous: true,
          conflict: true,
          references: ["VND-1", "REP-2"],
        },
      }
    );
  });

  it("409 INVOICING_NOT_CONNECTED vira INVOICING_NOT_CONFIGURED", async () => {
    fetchSpy.mockResolvedValueOnce(
      await jsonRes(409, { error: { code: "INVOICING_NOT_CONNECTED" } })
    );
    await expect(provider().createDocument(invoiceInput)).rejects.toMatchObject(
      { code: "INVOICING_NOT_CONFIGURED" }
    );
  });

  it("403 de módulo vira CLOUD_MODULE_REQUIRED e 401 vira token rejeitado", async () => {
    fetchSpy.mockResolvedValueOnce(
      await jsonRes(403, { error: { code: "MODULE_NOT_ENTITLED" } })
    );
    await expect(provider().createDocument(invoiceInput)).rejects.toMatchObject(
      { code: "CLOUD_MODULE_REQUIRED" }
    );

    fetchSpy.mockResolvedValueOnce(await jsonRes(401, null));
    await expect(provider().createDocument(invoiceInput)).rejects.toMatchObject(
      { code: "CLOUD_TOKEN_REJECTED" }
    );
  });

  it("429 não é ambíguo e pede para tentar dentro de um minuto", async () => {
    fetchSpy.mockResolvedValueOnce(await jsonRes(429, null));
    const err = await provider()
      .createDocument(invoiceInput)
      .catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ ambiguous: false, kind: "provider" });
    expect((err as Error).message).toBe("tenta dentro de um minuto");
  });
});

describe("CloudInvoicingProvider — PDF", () => {
  it("devolve bytes do PDF", async () => {
    const bytes = new Uint8Array([37, 80, 68, 70]);
    fetchSpy.mockResolvedValueOnce(await bytesRes(200, bytes));

    const pdf = await provider().getDocumentPdf("d1", "FR");

    expect([...pdf.bytes]).toEqual([37, 80, 68, 70]);
    const [url] = fetchSpy.mock.calls[0] as [string];
    expect(url).toBe(
      "https://cloud.example.test/invoicing/documents/FR/d1/pdf"
    );
  });

  it("um PDF acima de 20 MB falha", async () => {
    fetchSpy.mockResolvedValueOnce(
      await bytesRes(200, new Uint8Array(1), 20 * 1024 * 1024 + 1)
    );

    await expect(provider().getDocumentPdf("d1", "FR")).rejects.toMatchObject({
      kind: "provider",
    });
  });
});

describe("CloudInvoicingProvider — ligação", () => {
  it("testConnection só responde ok quando status é connected", async () => {
    fetchSpy.mockResolvedValueOnce(
      await jsonRes(200, {
        account: "loja",
        capabilities: { customers: true, sendEmail: true },
        provider: "invoicexpress",
        status: "connected",
      })
    );
    await expect(provider().testConnection()).resolves.toEqual({ ok: true });

    fetchSpy.mockResolvedValueOnce(
      await jsonRes(200, {
        capabilities: {},
        provider: "invoicexpress",
        status: "needs_reauth",
      })
    );
    await expect(provider().testConnection()).resolves.toEqual({ ok: false });
  });

  it.each([
    [503, "MOLONI_NOT_CONFIGURED"],
    [409, "INVOICING_NEEDS_REAUTH"],
    [409, "INVOICING_CAPABILITY_UNAVAILABLE"],
    [409, "INVOICING_DOCUMENT_DRAFT"],
  ])("mapeia %i %s para AppError", async (status, code) => {
    fetchSpy.mockResolvedValueOnce(await jsonRes(status, { error: { code } }));

    await expect(provider().startMoloni()).rejects.toMatchObject({ code });
  });

  it("INVOICING_PENDING_ISSUANCE preserva as referências", async () => {
    fetchSpy.mockResolvedValueOnce(
      await jsonRes(409, {
        error: {
          code: "INVOICING_PENDING_ISSUANCE",
          references: ["VND-1", "REP-2"],
        },
      })
    );

    await expect(provider().startMoloni()).rejects.toMatchObject({
      code: "INVOICING_PENDING_ISSUANCE",
      details: { references: ["VND-1", "REP-2"] },
    });
  });
});

describe("CloudInvoicingProvider — notas de crédito falham fechado", () => {
  it("emissão sem externalId não conta como sucesso", async () => {
    fetchSpy.mockResolvedValueOnce(
      await jsonRes(200, { document: { number: "NC 1" } })
    );

    await expect(
      provider().createCreditNote("d1", "FR", {
        lines: [{ lineIndex: 0, quantity: 1 }],
        reason: "Devolução",
        reference: "VND-1-NC1",
      })
    ).rejects.toMatchObject({ ambiguous: true });
  });

  it("creditedByLine ausente é erro ambíguo; array vazio explícito é válido", async () => {
    fetchSpy.mockResolvedValueOnce(await jsonRes(200, { creditNotes: [] }));
    await expect(provider().listCreditNotes("d1", "FR")).rejects.toMatchObject({
      ambiguous: true,
    });

    fetchSpy.mockResolvedValueOnce(
      await jsonRes(200, { creditNotes: [], creditedByLine: [] })
    );
    await expect(provider().listCreditNotes("d1", "FR")).resolves.toEqual({
      creditNotes: [],
      creditedByLine: [],
    });
  });

  it("creditedByLine malformado falha fechado", async () => {
    fetchSpy.mockResolvedValueOnce(
      await jsonRes(200, {
        creditNotes: [],
        creditedByLine: [{ lineIndex: "0", quantity: 1 }],
      })
    );

    await expect(provider().listCreditNotes("d1", "FR")).rejects.toMatchObject({
      ambiguous: true,
    });
  });
});
