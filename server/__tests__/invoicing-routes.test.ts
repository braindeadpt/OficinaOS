import { AppError, isAppError } from "@shared/errors/app-error.js";
import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoicingRoutes } from "../routes/invoicing.js";
import { saleRoutes } from "../routes/sales.js";
import { settingsRoutes } from "../routes/settings.js";

const mocks = vi.hoisted(() => ({
  createCreditNoteForSale: vi.fn(),
  fetchDocumentCreditNotes: vi.fn(),
  fetchDocumentDetail: vi.fn(),
  fetchDocumentPdf: vi.fn(),
  invoicingEmailAvailable: vi.fn().mockResolvedValue(true),
  isSaleInvoiceOutcomeUnknown: vi.fn().mockReturnValue(false),
  issueInvoiceForJob: vi.fn(),
  issueInvoiceForSale: vi.fn(),
  recheckDocumentSettlement: vi.fn(),
  sendDocumentEmail: vi.fn(),
  verifyDocumentTypeForReconciliation: vi.fn(),
}));

vi.mock("../services/invoicing.service.js", () => ({
  fetchDocumentCreditNotes: mocks.fetchDocumentCreditNotes,
  fetchDocumentDetail: mocks.fetchDocumentDetail,
  fetchDocumentPdf: mocks.fetchDocumentPdf,
  invoicingEmailAvailable: mocks.invoicingEmailAvailable,
  isSaleInvoiceOutcomeUnknown: mocks.isSaleInvoiceOutcomeUnknown,
  issueInvoiceForJob: mocks.issueInvoiceForJob,
  issueInvoiceForSale: mocks.issueInvoiceForSale,
  recheckDocumentSettlement: mocks.recheckDocumentSettlement,
  sendDocumentEmail: mocks.sendDocumentEmail,
  verifyDocumentTypeForReconciliation:
    mocks.verifyDocumentTypeForReconciliation,
}));

vi.mock("../services/credit-note.service.js", () => ({
  createCreditNoteForSale: mocks.createCreditNoteForSale,
  createCreditNoteForJob: vi.fn(),
  listCreditNotesForEntity: vi.fn(async () => ({ items: [] })),
}));

vi.mock("../lib/crypto.js", () => ({
  decryptSecret: vi.fn((value: string) =>
    value === "enc-cloud-token" ? "cloud-token" : ""
  ),
  encryptSecret: vi.fn((value: string) => `enc:${value}`),
}));

interface SettingsRow {
  cloudApiUrl: string | null;
  cloudEntitlements: unknown;
  cloudShopTokenEncrypted: string | null;
  cloudSyncedAt: Date | null;
  invoicingEnabled: boolean;
  invoicingTaxExternalId: string | null;
  invoicingTaxName: string;
}

function fakePrisma(overrides: Partial<SettingsRow> = {}) {
  const row: SettingsRow = {
    cloudApiUrl: "https://cloud.example.test",
    cloudEntitlements: ["invoicing"],
    cloudShopTokenEncrypted: "enc-cloud-token",
    cloudSyncedAt: new Date(),
    invoicingEnabled: true,
    invoicingTaxExternalId: null,
    invoicingTaxName: "IVA23",
    ...overrides,
  };
  const upsert = vi.fn(
    ({ create, update }: { create: object; update: object }) =>
      Promise.resolve({ ...create, ...row, ...update })
  );
  return {
    row,
    upsert,
    prisma: {
      customer: {
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      job: {
        findFirst: vi.fn(async (_args?: unknown) => null),
        findMany: vi.fn(async (_args?: unknown) => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      sale: {
        findFirst: vi.fn(async (_args?: unknown) => null),
        findMany: vi.fn(async (_args?: unknown) => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      shopSettings: {
        findUnique: vi.fn(async () => ({ ...row })),
        upsert,
      },
    },
  };
}

function buildApp(
  prisma: unknown,
  user: { id: string; role: string } | null = { id: "u1", role: "OWNER" }
) {
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    if (isAppError(error)) {
      reply.status(error.status).send({
        code: error.code,
        message: error.message,
        details: error.details,
      });
    } else {
      reply.status(500).send({
        code: "INTERNAL_ERROR",
        message: error instanceof Error ? error.message : "Internal error",
      });
    }
  });
  app.decorate("auth", {
    api: {
      userHasPermission: ({ body }: { body: { permissions?: unknown } }) => {
        const permissions = body.permissions as
          | { parts?: string[] }
          | undefined;
        const deniedStockWrite =
          user?.role !== "OWNER" &&
          permissions?.parts?.includes("manageCatalog") === true;
        return Promise.resolve({ error: null, success: !deniedStockWrite });
      },
    },
  } as never);
  app.decorate("prisma", prisma as never);
  app.addHook("onRequest", (req, _r, done) => {
    (req as { user: unknown }).user = user;
    (req as { locale: string }).locale = "en";
    done();
  });
  app.register(invoicingRoutes, { prefix: "/api/invoicing" });
  app.register(saleRoutes, { prefix: "/api/sales" });
  app.register(settingsRoutes, { prefix: "/api/settings" });
  return app;
}

function jsonResponse(status: number, body: object | null): Response {
  return {
    json: () => Promise.resolve(body),
    ok: status >= 200 && status < 300,
    status,
  } as Response;
}

function jsonResponsePromise(
  status: number,
  body: object | null
): Promise<Response> {
  return Promise.resolve(jsonResponse(status, body));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createCreditNoteForSale.mockResolvedValue({
    note: { id: "cn-1", status: "issued" },
  });
  mocks.fetchDocumentCreditNotes.mockResolvedValue({
    creditNotes: [],
    creditedByLine: [],
  });
  mocks.fetchDocumentDetail.mockResolvedValue({
    externalId: "55",
    lines: [
      {
        description: "Capa",
        itemCode: "CAPA",
        quantity: 1,
        taxRateValue: 23,
        unitPriceNet: 10,
      },
    ],
    netTotal: 10,
    permalink: "https://cloud.example.test/public/55",
    reference: "VND-1",
    taxTotal: 2.3,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string | URL) => {
      const href = String(url);
      if (href.endsWith("/shops/invoicing-connection")) {
        return jsonResponsePromise(200, {
          account: "loja-fix",
          accountKey: "loja-fix",
          capabilities: {},
          provider: "invoicexpress",
          status: "connected",
        });
      }
      if (href.endsWith("/shops/invoicing-credentials")) {
        return jsonResponsePromise(200, { ok: true });
      }
      return jsonResponsePromise(200, {});
    })
  );
});

describe("GET /api/invoicing/status", () => {
  it("401 without a session", async () => {
    const { prisma } = fakePrisma();
    const app = buildApp(prisma, null);
    const res = await app.inject({
      method: "GET",
      url: "/api/invoicing/status",
    });
    expect(res.statusCode).toBe(401);
  });

  it("reports enabled only when module + config are all present", async () => {
    const { prisma } = fakePrisma();
    const app = buildApp(prisma);
    const res = await app.inject({
      method: "GET",
      url: "/api/invoicing/status",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      emailAvailable: true,
      enabled: true,
      module: true,
    });
  });

  it("enabled=false when the module is disabled", async () => {
    for (const patch of [{ invoicingEnabled: false }] as const) {
      const { prisma } = fakePrisma(patch);
      const app = buildApp(prisma);
      const res = await app.inject({
        method: "GET",
        url: "/api/invoicing/status",
      });
      expect(res.json().enabled).toBe(false);
      expect(res.json().module).toBe(true);
    }
  });

  it("never leaks the API key in the response", async () => {
    const { prisma } = fakePrisma();
    const app = buildApp(prisma);
    const res = await app.inject({
      method: "GET",
      url: "/api/invoicing/status",
    });
    expect(JSON.stringify(res.json())).not.toContain("v1:enc");
  });
});

describe("POST /api/sales/:id/invoice", () => {
  it("401 without a session", async () => {
    const { prisma } = fakePrisma();
    const app = buildApp(prisma, null);
    const res = await app.inject({
      method: "POST",
      url: "/api/sales/s1/invoice",
    });
    expect(res.statusCode).toBe(401);
    expect(mocks.issueInvoiceForSale).not.toHaveBeenCalled();
  });

  it("201 with the issued document refs", async () => {
    mocks.issueInvoiceForSale.mockResolvedValueOnce({
      docId: "42",
      docType: "FS",
      number: "FS 2026/1",
      permalink: "https://ix/1",
    });
    const { prisma } = fakePrisma();
    const app = buildApp(prisma);
    const res = await app.inject({
      method: "POST",
      url: "/api/sales/s1/invoice",
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().number).toBe("FS 2026/1");
    expect(mocks.issueInvoiceForSale).toHaveBeenCalledWith(
      expect.anything(),
      "s1",
      expect.anything(),
      expect.objectContaining({})
    );
  });

  it("409 ALREADY_INVOICED propagates as an error", async () => {
    mocks.issueInvoiceForSale.mockRejectedValueOnce(
      new AppError("ALREADY_INVOICED")
    );
    const { prisma } = fakePrisma();
    const app = buildApp(prisma);
    const res = await app.inject({
      method: "POST",
      url: "/api/sales/s1/invoice",
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("ALREADY_INVOICED");
  });
});

describe("POST /api/sales/:id/credit-note — validação", () => {
  it("rejeita lineIndex repetido com 400 e erro claro", async () => {
    const { prisma } = fakePrisma();
    const app = buildApp(prisma);

    const res = await app.inject({
      method: "POST",
      payload: {
        lines: [
          { lineIndex: 0, quantity: 1 },
          { lineIndex: 0, quantity: 1 },
        ],
        reason: "Linha repetida",
        returnStock: true,
      },
      url: "/api/sales/s1/credit-note",
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("VALIDATION_ERROR");
    expect(res.json().details.errors.lines).toContain(
      "validations.credit_note_duplicate_line"
    );
  });
});

describe("liquidações pendentes", () => {
  it("lista reparações e vendas com liquidação pendente", async () => {
    const { prisma } = fakePrisma();
    vi.mocked(prisma.job.findMany).mockResolvedValueOnce([
      {
        customer: { name: "Cliente Reparação" },
        id: "j1",
        invoiceDocId: "55",
        invoiceDocType: "FS",
        invoiceNumber: "FS 1",
        invoicedAt: new Date("2026-01-02T10:00:00Z"),
        jobCode: "REP-1",
      },
    ] as never);
    vi.mocked(prisma.sale.findMany).mockResolvedValueOnce([
      {
        customer: { name: "Cliente Venda" },
        id: "s1",
        invoiceDocId: "56",
        invoiceDocType: "FS",
        invoiceNumber: "FS 2",
        invoicedAt: new Date("2026-01-03T10:00:00Z"),
        saleCode: "VND-1",
      },
    ] as never);
    const app = buildApp(prisma);

    const res = await app.inject({
      method: "GET",
      url: "/api/invoicing/pending-settlements",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().items).toMatchObject([
      { code: "VND-1", docId: "56", entity: "sale" },
      { code: "REP-1", docId: "55", entity: "job" },
    ]);
  });

  it("settle rejeita NC com 400 antes de qualquer vínculo", async () => {
    const { prisma } = fakePrisma();
    const app = buildApp(prisma);

    const res = await app.inject({
      method: "POST",
      url: "/api/invoicing/documents/NC/55/settle",
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("VALIDATION_ERROR");
    expect(mocks.recheckDocumentSettlement).not.toHaveBeenCalled();
  });

  it("settle exige o tipo local do documento e uma pendência registada", async () => {
    mocks.recheckDocumentSettlement.mockResolvedValueOnce({ settled: true });
    const { prisma } = fakePrisma();
    vi.mocked(prisma.job.findFirst).mockImplementation((args?: unknown) => {
      const where = (args as { where: { invoiceDocType?: string } }).where;
      return Promise.resolve(
        where.invoiceDocType === "FS"
          ? { id: "j1", invoiceSettlementPending: true }
          : null
      );
    });
    const app = buildApp(prisma);

    const ok = await app.inject({
      method: "POST",
      url: "/api/invoicing/documents/FS/55/settle",
    });
    expect(ok.statusCode).toBe(200);
    expect(mocks.recheckDocumentSettlement).toHaveBeenCalledWith(
      expect.anything(),
      "55",
      "FS"
    );
    expect(prisma.job.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { invoiceDocId: "55", invoiceDocType: "FS" },
      })
    );

    mocks.recheckDocumentSettlement.mockClear();
    const wrongType = await app.inject({
      method: "POST",
      url: "/api/invoicing/documents/FR/55/settle",
    });
    expect(wrongType.statusCode).toBe(404);
    expect(mocks.recheckDocumentSettlement).not.toHaveBeenCalled();
  });

  it("reconcilia um vínculo antigo sem tipo antes de servir o PDF", async () => {
    mocks.fetchDocumentPdf.mockResolvedValueOnce(Buffer.from("pdf"));
    const { prisma } = fakePrisma();
    vi.mocked(prisma.job.findFirst).mockImplementation((args?: unknown) => {
      const where = (args as { where: { invoiceDocType?: string | null } })
        .where;
      if (where.invoiceDocType === null) {
        return Promise.resolve({
          id: "j1",
          invoiceSettlementPending: false,
          jobCode: "REP-1",
        });
      }
      return Promise.resolve(null);
    });
    const app = buildApp(prisma);

    const res = await app.inject({
      method: "GET",
      url: "/api/invoicing/documents/FS/55/pdf",
    });

    expect(res.statusCode).toBe(200);
    expect(mocks.verifyDocumentTypeForReconciliation).toHaveBeenCalledWith(
      expect.anything(),
      { docId: "55", docType: "FS", reference: "REP-1" }
    );
    expect(prisma.job.updateMany).toHaveBeenCalledWith({
      data: { invoiceDocType: "FS" },
      where: { id: "j1", invoiceDocType: null },
    });
    expect(mocks.fetchDocumentPdf).toHaveBeenCalledWith(
      expect.anything(),
      "55",
      "FS"
    );
  });

  it("settle reconhece uma liquidação já confirmada sem novo write", async () => {
    const { prisma } = fakePrisma();
    vi.mocked(prisma.sale.findFirst).mockResolvedValueOnce({
      id: "s1",
      invoiceSettlementPending: false,
    } as never);
    const app = buildApp(prisma);

    const res = await app.inject({
      method: "POST",
      url: "/api/invoicing/documents/FS/55/settle",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ pending: false, settled: true });
    expect(mocks.recheckDocumentSettlement).not.toHaveBeenCalled();
  });
});

describe("GET /api/settings/invoicing/moloni/config-check", () => {
  it("proxy do taxId e devolve apenas a lista fechada de campos stale", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string | URL) => {
        if (String(url).includes("/shops/invoicing/moloni/config-check")) {
          return jsonResponsePromise(200, {
            ok: false,
            stale: ["documentSet", "tax"],
          });
        }
        return jsonResponsePromise(500, null);
      })
    );
    const { prisma } = fakePrisma();
    const app = buildApp(prisma);

    const res = await app.inject({
      method: "GET",
      url: "/api/settings/invoicing/moloni/config-check?taxId=999",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ok: false,
      stale: ["documentSet", "tax"],
    });
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(String(url)).toBe(
      "https://cloud.example.test/shops/invoicing/moloni/config-check?taxId=999"
    );
    expect(init.headers).toMatchObject({
      authorization: "Bearer cloud-token",
    });
  });

  it.each([
    ["404 da Cloud antiga", 404, null],
    ["lista malformed", 200, { ok: false, stale: ["unknown-field"] }],
    ["erro 5xx da Cloud", 503, { error: { code: "INTERNAL_ERROR" } }],
  ])("falha fechada sem inventar aviso: %s", async (_label, cloudStatus, cloudBody) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => jsonResponsePromise(cloudStatus, cloudBody))
    );
    const { prisma } = fakePrisma();
    const app = buildApp(prisma);

    const res = await app.inject({
      method: "GET",
      url: "/api/settings/invoicing/moloni/config-check?taxId=999",
    });

    expect(res.statusCode).toBe(502);
    expect(res.json().code).toBe("CLOUD_REQUEST_FAILED");
    expect(JSON.stringify(res.json())).not.toContain("unknown-field");
  });

  it("rejeita taxId fora do formato antes de chamar a Cloud", async () => {
    const { prisma } = fakePrisma();
    const app = buildApp(prisma);

    const res = await app.inject({
      method: "GET",
      url: "/api/settings/invoicing/moloni/config-check?taxId=bad%20id",
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("VALIDATION_ERROR");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("PUT /api/settings/invoicing — credenciais na Cloud", () => {
  it("envia conta/chave uma vez para a Cloud e nunca as grava no Prisma", async () => {
    const { prisma, upsert } = fakePrisma();
    const app = buildApp(prisma);
    const res = await app.inject({
      method: "PUT",
      url: "/api/settings/invoicing",
      payload: {
        account: "loja-fix",
        apiKey: "plain-secret-key",
        enabled: true,
        fiscalRegion: "CONTINENTE",
        taxExternalId: "IVA23",
        taxName: "IVA23",
      },
    });

    expect(res.statusCode).toBe(200);
    const calls = vi.mocked(fetch).mock.calls as [string, RequestInit][];
    const credentialCall = calls.find(
      ([url, init]) =>
        url.endsWith("/shops/invoicing-credentials") && init.method === "POST"
    );
    expect(credentialCall).toBeDefined();
    expect(credentialCall?.[1].headers).toMatchObject({
      authorization: "Bearer cloud-token",
    });
    expect(JSON.parse(String(credentialCall?.[1].body))).toEqual({
      account: "loja-fix",
      apiKey: "plain-secret-key",
      provider: "invoicexpress",
    });

    expect(upsert).toHaveBeenCalled();
    const persisted = JSON.stringify(upsert.mock.calls);
    expect(persisted).not.toContain("plain-secret-key");
    expect(persisted).not.toContain("loja-fix");
    expect(persisted).not.toContain("invoicingApiKeyEncrypted");
    expect(persisted).not.toContain("invoicingAccount");
  });

  it("INVALID_CREDENTIALS da Cloud aparece no campo apiKey e nada é gravado", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string | URL) => {
        if (String(url).endsWith("/shops/invoicing-credentials")) {
          return jsonResponsePromise(400, {
            error: { code: "INVALID_CREDENTIALS" },
          });
        }
        return jsonResponsePromise(200, {});
      })
    );
    const { prisma, upsert } = fakePrisma();
    const app = buildApp(prisma);
    const res = await app.inject({
      method: "PUT",
      payload: { account: "loja-fix", apiKey: "chave-errada" },
      url: "/api/settings/invoicing",
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("VALIDATION_ERROR");
    expect(res.json().details.errors.apiKey).toEqual([
      "validations.invoicing_credentials_rejected",
    ]);
    expect(upsert).toHaveBeenCalled();
    expect(JSON.stringify(upsert.mock.calls)).toContain(
      '"invoicingTaxExternalId":null'
    );
  });

  it("conta sem chave (ou chave sem conta) é validação local", async () => {
    const { prisma, upsert } = fakePrisma();
    const app = buildApp(prisma);
    const res = await app.inject({
      method: "PUT",
      payload: { apiKey: "plain-secret-key" },
      url: "/api/settings/invoicing",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().details.errors.account).toEqual(["validations.required"]);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("envia credenciais Vendus uma vez para a Cloud e nunca as grava no Prisma", async () => {
    const { prisma, upsert } = fakePrisma();
    const app = buildApp(prisma);
    const res = await app.inject({
      method: "PUT",
      payload: {
        apiKey: "vendus-secret-key",
        enabled: false,
        provider: "vendus",
        vendusMode: "tests",
        vendusPaymentMethodId: "55",
        vendusRegisterId: "11",
      },
      url: "/api/settings/invoicing",
    });

    expect(res.statusCode).toBe(200);
    const calls = vi.mocked(fetch).mock.calls as [string, RequestInit][];
    const credentialCall = calls.find(
      ([url, init]) =>
        url.endsWith("/shops/invoicing-credentials") && init.method === "POST"
    );
    expect(credentialCall).toBeDefined();
    expect(JSON.parse(String(credentialCall?.[1].body))).toEqual({
      apiKey: "vendus-secret-key",
      mode: "tests",
      paymentMethodId: "55",
      provider: "vendus",
      registerId: "11",
    });
    expect(upsert).toHaveBeenCalled();
    const persisted = JSON.stringify(upsert.mock.calls);
    expect(persisted).not.toContain("vendus-secret-key");
    expect(persisted).not.toContain("vendusApiKeyEncrypted");
  });

  it("credenciais Vendus sem caixa/meio/modo são validação local", async () => {
    const { prisma, upsert } = fakePrisma();
    const app = buildApp(prisma);
    const res = await app.inject({
      method: "PUT",
      payload: { apiKey: "vendus-secret-key", provider: "vendus" },
      url: "/api/settings/invoicing",
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().details.errors.vendusConfiguration).toEqual([
      "validations.required",
    ]);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("caixa Vendus não API devolve erro no campo vendusRegisterId", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string | URL) => {
        if (String(url).endsWith("/shops/invoicing-credentials")) {
          return jsonResponsePromise(400, {
            error: {
              code: "INVALID_BODY",
              message: "A caixa escolhida não é uma caixa API ativa do Vendus.",
            },
          });
        }
        return jsonResponsePromise(200, {});
      })
    );
    const { prisma } = fakePrisma();
    const app = buildApp(prisma);
    const res = await app.inject({
      method: "PUT",
      payload: {
        apiKey: "vendus-secret-key",
        provider: "vendus",
        vendusMode: "normal",
        vendusPaymentMethodId: "55",
        vendusRegisterId: "12",
      },
      url: "/api/settings/invoicing",
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().details.errors.vendusRegisterId).toEqual([
      "validations.vendus_register_not_api",
    ]);
  });

  it("enabled:true exige ligação connected à Cloud", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string | URL) => {
        if (String(url).endsWith("/shops/invoicing-connection")) {
          return jsonResponsePromise(200, {
            account: "loja-fix",
            accountKey: "loja-fix",
            capabilities: {},
            provider: "invoicexpress",
            status: "needs_reauth",
          });
        }
        return jsonResponsePromise(200, { ok: true });
      })
    );
    const { prisma, upsert } = fakePrisma();
    const app = buildApp(prisma);
    const res = await app.inject({
      method: "PUT",
      payload: { enabled: true },
      url: "/api/settings/invoicing",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("INVOICING_NOT_CONFIGURED");
    expect(upsert).not.toHaveBeenCalled();
  });
});

describe("POST /api/settings/invoicing/vendus/options", () => {
  it("valida a chave na Cloud e devolve caixas/meios sem a persistir", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string | URL) => {
        if (String(url).endsWith("/shops/invoicing-vendus-options")) {
          return jsonResponsePromise(200, {
            account: { id: "123", name: "Loja" },
            paymentMethods: [{ id: "55", status: "on", title: "Numerário" }],
            registers: [
              { id: "11", mode: "normal", title: "API", type: "api" },
            ],
          });
        }
        return jsonResponsePromise(200, {});
      })
    );
    const { prisma, upsert } = fakePrisma();
    const app = buildApp(prisma);
    const res = await app.inject({
      method: "POST",
      payload: { apiKey: "vendus-secret-key" },
      url: "/api/settings/invoicing/vendus/options",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().registers).toHaveLength(1);
    const calls = vi.mocked(fetch).mock.calls as [string, RequestInit][];
    const optionsCall = calls.find(
      ([url, init]) =>
        url.endsWith("/shops/invoicing-vendus-options") &&
        init.method === "POST"
    );
    expect(JSON.parse(String(optionsCall?.[1].body))).toEqual({
      apiKey: "vendus-secret-key",
    });
    expect(upsert).not.toHaveBeenCalled();
    expect(JSON.stringify(upsert.mock.calls)).not.toContain(
      "vendus-secret-key"
    );
  });
});

it("falha da Cloud na procura não é reportada como chave rejeitada", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string | URL) => {
      if (String(url).endsWith("/shops/invoicing-vendus-options")) {
        return jsonResponsePromise(500, {
          error: { code: "VENDUS_UPSTREAM_FAILED" },
        });
      }
      return jsonResponsePromise(200, {});
    })
  );
  const { prisma } = fakePrisma();
  const app = buildApp(prisma);
  const res = await app.inject({
    method: "POST",
    payload: { apiKey: "vendus-secret-key" },
    url: "/api/settings/invoicing/vendus/options",
  });

  expect(res.statusCode).not.toBe(400);
  expect(res.json().code).toBe("CLOUD_REQUEST_FAILED");
  expect(res.json().details?.errors?.apiKey).toBeUndefined();
});

it("rejeição explícita da chave continua a aparecer no campo apiKey", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string | URL) => {
      if (String(url).endsWith("/shops/invoicing-vendus-options")) {
        return jsonResponsePromise(400, {
          error: { code: "INVALID_CREDENTIALS" },
        });
      }
      return jsonResponsePromise(200, {});
    })
  );
  const { prisma } = fakePrisma();
  const app = buildApp(prisma);
  const res = await app.inject({
    method: "POST",
    payload: { apiKey: "vendus-secret-key" },
    url: "/api/settings/invoicing/vendus/options",
  });

  expect(res.statusCode).toBe(400);
  expect(res.json().code).toBe("VALIDATION_ERROR");
  expect(res.json().details.errors.apiKey).toEqual([
    "validations.invoicing_credentials_rejected",
  ]);
});

describe("PUT /api/settings/invoicing — configuração Vendus explícita", () => {
  it("configuração Vendus sem chave é recusada em vez de omitida com sucesso", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => jsonResponsePromise(200, {}))
    );
    const { prisma, upsert } = fakePrisma();
    const app = buildApp(prisma);
    const res = await app.inject({
      method: "PUT",
      payload: {
        provider: "vendus",
        vendusMode: "tests",
        vendusPaymentMethodId: "55",
        vendusRegisterId: "11",
      },
      url: "/api/settings/invoicing",
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("VALIDATION_ERROR");
    expect(res.json().details.errors.apiKey).toEqual(["validations.required"]);
    expect(upsert).not.toHaveBeenCalled();
    const calls = vi.mocked(fetch).mock.calls as [string, RequestInit][];
    expect(
      calls.some(([url]) => url.endsWith("/shops/invoicing-credentials"))
    ).toBe(false);
  });
  it("campos Vendus com outro serviço são recusados em vez de ignorados", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => jsonResponsePromise(200, {}))
    );
    const { prisma, upsert } = fakePrisma();
    const app = buildApp(prisma);
    const res = await app.inject({
      method: "PUT",
      payload: {
        account: "loja-fix",
        apiKey: "chave-invoicexpress",
        provider: "invoicexpress",
        vendusMode: "tests",
      },
      url: "/api/settings/invoicing",
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("VALIDATION_ERROR");
    expect(upsert).not.toHaveBeenCalled();
    const calls = vi.mocked(fetch).mock.calls as [string, RequestInit][];
    expect(
      calls.some(([url]) => url.endsWith("/shops/invoicing-credentials"))
    ).toBe(false);
  });
});

describe("PUT /api/settings/invoicing — loja não emparelhada", () => {
  it("sem URL/token Cloud o erro é CLOUD_NOT_PAIRED e nunca outcome desconhecido", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => jsonResponsePromise(200, {}))
    );
    const { prisma } = fakePrisma({
      cloudApiUrl: null,
      cloudShopTokenEncrypted: null,
    });
    const app = buildApp(prisma);
    const res = await app.inject({
      method: "PUT",
      payload: { account: "loja-fix", apiKey: "chave-qualquer" },
      url: "/api/settings/invoicing",
    });

    expect(res.json().code).toBe("CLOUD_NOT_PAIRED");
    expect(res.json().code).not.toBe("INVOICING_SAVE_OUTCOME_UNKNOWN");
  });
});

describe("PUT /api/settings/invoicing — provider vendus com legacy", () => {
  it("provider vendus com conta+chave legacy mas sem campos vendus não chega ao legacy", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => jsonResponsePromise(200, {}))
    );
    const { prisma } = fakePrisma();
    const app = buildApp(prisma);
    const res = await app.inject({
      method: "PUT",
      payload: {
        account: "loja-fix",
        apiKey: "chave-legacy-valida",
        provider: "vendus",
      },
      url: "/api/settings/invoicing",
    });

    // Comportamento esperado: nunca a substituição InvoiceXpress.
    const calls = vi.mocked(fetch).mock.calls as [string, RequestInit][];
    const credCalls = calls.filter(([url]) =>
      url.endsWith("/shops/invoicing-credentials")
    );
    for (const [, init] of credCalls) {
      expect(String(init?.body)).not.toContain("chave-legacy-valida");
    }
    expect(res.statusCode).toBe(400);
  });
});

describe("PUT /api/settings/invoicing — transições sobrepostas", () => {
  it("a segunda gravação só entra na Cloud depois da primeira terminar", async () => {
    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        if (String(url).endsWith("/shops/invoicing-credentials")) {
          const key = String(JSON.parse(String(init?.body)).apiKey);
          events.push(`start:${key}`);
          if (key === "primeira-chave") {
            await firstGate;
          }
          events.push(`end:${key}`);
        }
        return jsonResponsePromise(200, {});
      })
    );
    const { prisma } = fakePrisma();
    const app = buildApp(prisma);
    const first = app.inject({
      method: "PUT",
      payload: { account: "conta", apiKey: "primeira-chave" },
      url: "/api/settings/invoicing",
    });
    for (
      let i = 0;
      i < 100 && !events.includes("start:primeira-chave");
      i += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(events).toContain("start:primeira-chave");
    const second = app.inject({
      method: "PUT",
      payload: { account: "conta", apiKey: "segunda-chave" },
      url: "/api/settings/invoicing",
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    // Com a primeira transição retida na Cloud, a segunda nem sequer começa.
    expect(events).not.toContain("start:segunda-chave");
    releaseFirst();
    const [firstRes, secondRes] = await Promise.all([first, second]);
    expect(firstRes.statusCode).toBe(200);
    expect(secondRes.statusCode).toBe(200);
    expect(events.indexOf("end:primeira-chave")).toBeLessThan(
      events.indexOf("start:segunda-chave")
    );
  });
});

describe("GET /api/settings/invoicing/taxes", () => {
  it("devolve os impostos reais lidos pela Cloud", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string | URL) => {
        if (String(url).endsWith("/invoicing/taxes")) {
          return jsonResponsePromise(200, {
            taxes: [{ externalId: "101", name: "IVA Normal", value: 23 }],
          });
        }
        return jsonResponsePromise(200, {});
      })
    );
    const { prisma } = fakePrisma();
    const app = buildApp(prisma);
    const res = await app.inject({
      method: "GET",
      url: "/api/settings/invoicing/taxes",
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().taxes).toEqual([
      { externalId: "101", name: "IVA Normal", value: 23 },
    ]);
  });
});

describe("GET /api/settings/invoicing — ligação Cloud", () => {
  it("devolve provider/status/account e nunca hasApiKey", async () => {
    const { prisma } = fakePrisma();
    const app = buildApp(prisma);
    const res = await app.inject({
      method: "GET",
      url: "/api/settings/invoicing",
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.provider).toBe("invoicexpress");
    expect(body.status).toBe("connected");
    expect(body.account).toBe("loja-fix");
    expect(body.hasApiKey).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("plain-secret-key");
  });

  it("se a Cloud não responder, status é unknown", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("network down")))
    );
    const { prisma } = fakePrisma();
    const app = buildApp(prisma);
    const res = await app.inject({
      method: "GET",
      url: "/api/settings/invoicing",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("unknown");
  });
});

describe("DELETE /api/settings/invoicing/connection", () => {
  it("apaga credenciais na Cloud e desativa a faturação local", async () => {
    const { prisma, upsert } = fakePrisma();
    const app = buildApp(prisma);
    const res = await app.inject({
      method: "DELETE",
      url: "/api/settings/invoicing/connection",
    });

    expect(res.statusCode).toBe(200);
    const calls = vi.mocked(fetch).mock.calls as [string, RequestInit][];
    const deleteCall = calls.find(
      ([url, init]) =>
        url.endsWith("/shops/invoicing-credentials") && init.method === "DELETE"
    );
    expect(deleteCall).toBeDefined();
    expect(deleteCall?.[1].headers).toMatchObject({
      authorization: "Bearer cloud-token",
    });
    expect(JSON.stringify(upsert.mock.calls[0][0])).toContain(
      '"invoicingEnabled":false'
    );
  });
});

describe("PR A — rotas de documentos e permissões da NC", () => {
  it("parâmetros inválidos nas leituras do documento dão 400, nunca 500", async () => {
    const { prisma } = fakePrisma();
    const app = buildApp(prisma);

    for (const url of [
      "/api/invoicing/documents/FR/bad%24id",
      "/api/invoicing/documents/FR/bad%24id/credit-notes",
      "/api/invoicing/documents/FR/bad%24id/pdf",
    ]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe("VALIDATION_ERROR");
    }
  });

  it("o proxy projeta só linhas e totais — permalink e referência não saem", async () => {
    const { prisma } = fakePrisma();
    vi.mocked(prisma.job.findFirst).mockResolvedValue({
      id: "j1",
      invoiceSettlementPending: false,
    } as never);
    const app = buildApp(prisma);

    const res = await app.inject({
      method: "GET",
      url: "/api/invoicing/documents/FR/55",
    });

    expect(res.statusCode).toBe(200);
    const document = res.json().document;
    expect(document).toMatchObject({
      lines: [
        {
          description: "Capa",
          quantity: 1,
          taxRateValue: 23,
          unitPriceNet: 10,
        },
      ],
      netTotal: 10,
      taxTotal: 2.3,
    });
    expect(document.permalink).toBeUndefined();
    expect(document.reference).toBeUndefined();
    expect(document.externalId).toBeUndefined();
  });

  it("returnStock=true exige a permissão dos movimentos de stock", async () => {
    const { prisma } = fakePrisma();
    const app = buildApp(prisma, { id: "fd1", role: "FRONT_DESK" });

    const res = await app.inject({
      method: "POST",
      payload: {
        lines: [{ lineIndex: 0, quantity: 1 }],
        reason: "Devolução",
        returnStock: true,
      },
      url: "/api/sales/s1/credit-note",
    });

    expect(res.statusCode).toBe(403);
    expect(mocks.createCreditNoteForSale).not.toHaveBeenCalled();
  });

  it("quem só tem payments:create emite a NC com returnStock=false", async () => {
    const { prisma } = fakePrisma();
    const app = buildApp(prisma, { id: "fd1", role: "FRONT_DESK" });

    const res = await app.inject({
      method: "POST",
      payload: {
        lines: [{ lineIndex: 0, quantity: 1 }],
        reason: "Devolução sem stock",
        returnStock: false,
      },
      url: "/api/sales/s1/credit-note",
    });

    expect(res.statusCode).toBe(201);
    expect(mocks.createCreditNoteForSale).toHaveBeenCalledOnce();
  });
});
