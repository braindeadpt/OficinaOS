import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  decryptSecret: vi.fn(),
}));

vi.mock("../../lib/crypto.js", () => ({
  decryptSecret: mocks.decryptSecret,
}));

import { resettleJobIssuanceLock } from "../invoicing.service.js";

const SETTINGS = {
  cloudApiUrl: "https://cloud.example.test",
  cloudEntitlements: ["invoicing"],
  cloudShopTokenEncrypted: "enc-cloud-token",
  cloudSyncedAt: new Date(),
  invoicingEnabled: true,
  invoicingTaxName: "IVA23",
};

function jsonRes(status: number, body: object | null) {
  return Promise.resolve({
    json: () => Promise.resolve(body),
    ok: status >= 200 && status < 300,
    status,
  } as Response);
}

let fetchSpy: ReturnType<typeof vi.fn>;

const LOCKED_JOB = {
  id: "j1",
  invoiceDocId: null,
  invoiceIssuingAt: new Date(),
  jobCode: "JOB-77",
  customer: {
    email: "ana@example.com",
    id: "c1",
    name: "Ana",
    taxId: "123456789",
  },
};

function fakePrisma(jobRow: object | null = LOCKED_JOB) {
  return {
    job: {
      findUnique: vi.fn(async () => jobRow),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    jobPart: { findMany: vi.fn(async () => [{ totalCost: 30 }]) },
    jobRepair: { findMany: vi.fn(async () => [{ price: 99 }]) },
    shopSettings: {
      findUnique: vi.fn(async () => ({ ...SETTINGS })),
    },
  };
}

function mockCloud(opts: {
  down?: boolean;
  draft?: boolean;
  unknownDraftWithLines?: boolean;
  withDoc?: boolean;
}) {
  const documentState = () => {
    if (opts.unknownDraftWithLines) {
      return;
    }
    return opts.draft ? "draft" : "final";
  };
  fetchSpy.mockImplementation((url: string | URL) => {
    const u = String(url);
    if (opts.down) {
      return Promise.reject(new TypeError("network down"));
    }
    if (u.endsWith("/shops/invoicing-connection")) {
      return jsonRes(200, {
        account: "loja-fix",
        accountKey: "loja-fix",
        capabilities: { customers: true, sendEmail: true },
        provider: "invoicexpress",
        status: "connected",
      });
    }
    if (u.includes("/invoicing/documents?")) {
      const withDoc = u.includes("kind=FR") && opts.withDoc;
      return jsonRes(200, {
        documents: withDoc
          ? [
              {
                externalId: "555",
                idempotencyKey: "job:j1",
                kind: "FR",
                number: "FR 2026/9",
                permalink: "https://provider.example/lnk",
                ...(opts.unknownDraftWithLines
                  ? {
                      lines: [
                        {
                          itemCode: "ART-GENERICO",
                          quantity: 1,
                          taxName: "IVA23",
                          taxRateValue: 23,
                          unitPriceNet: 100,
                        },
                      ],
                      netTotal: 100,
                      taxTotal: 23,
                    }
                  : {}),
                reference: "JOB-77",
                state: documentState(),
              },
            ]
          : [],
      });
    }
    if (u.endsWith("/invoicing/documents/FR/555/finalize")) {
      return jsonRes(409, {
        error: { conflict: true, kind: "provider" },
      });
    }
    if (u.endsWith("/invoicing/documents/FR/555")) {
      return jsonRes(200, {
        document: {
          externalId: "555",
          globalDiscount: { value: 10, valueType: "percentage" },
          kind: "FR",
          number: "FR 2026/9",
          permalink: "https://provider.example/lnk",
          state: "final",
        },
      });
    }
    return jsonRes(500, null);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.decryptSecret.mockReturnValue("cloud-token");
  fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
});

describe("resettleJobIssuanceLock — janela de ambiguidade sem expiração", () => {
  it("documento existe no provider → adota-o e devolve invoiced", async () => {
    mockCloud({ withDoc: true });
    const prisma = fakePrisma();
    const result = await resettleJobIssuanceLock(prisma as never, {
      id: "j1",
      invoiceDocId: null,
      invoiceIssuingAt: LOCKED_JOB.invoiceIssuingAt,
    });
    expect(result).toBe("invoiced");
    const updates = (prisma.job.update as ReturnType<typeof vi.fn>).mock.calls;
    const full = updates.find(
      (c) => (c[0] as { data: { invoiceNumber?: string } }).data.invoiceNumber
    );
    expect(full).toBeTruthy();
    const data = (full as [{ data: Record<string, unknown> }])[0].data;
    expect(data.invoiceDocId).toBe("555");
    expect(data.invoiceNumber).toBe("FR 2026/9");
    expect(data.invoiceDiscountCents).toBe(1290);
  });

  it("documento não existe → limpa a marca e devolve mutable", async () => {
    mockCloud({ withDoc: false });
    const prisma = fakePrisma();
    const result = await resettleJobIssuanceLock(prisma as never, {
      id: "j1",
      invoiceDocId: null,
      invoiceIssuingAt: LOCKED_JOB.invoiceIssuingAt,
    });
    expect(result).toBe("mutable");
    const clear = (
      prisma.job.updateMany as ReturnType<typeof vi.fn>
    ).mock.calls.find(
      (c) =>
        (c[0] as { data: { invoiceIssuingAt?: unknown } }).data
          .invoiceIssuingAt === null
    );
    expect(clear).toBeTruthy();
  });

  it("provider incontactável → unknown e a marca mantém-se", async () => {
    mockCloud({ down: true });
    const prisma = fakePrisma();
    const result = await resettleJobIssuanceLock(prisma as never, {
      id: "j1",
      invoiceDocId: null,
      invoiceIssuingAt: LOCKED_JOB.invoiceIssuingAt,
    });
    expect(result).toBe("unknown");
    expect(
      (prisma.job.update as ReturnType<typeof vi.fn>).mock.calls
    ).toHaveLength(0);
  });

  it("rascunho de emissão interrompida → INVOICE_DRAFT_PENDING, nunca finaliza nem adota", async () => {
    mockCloud({ draft: true, withDoc: true });
    const prisma = fakePrisma();
    await expect(
      resettleJobIssuanceLock(prisma as never, {
        id: "j1",
        invoiceDocId: null,
        invoiceIssuingAt: LOCKED_JOB.invoiceIssuingAt,
      })
    ).rejects.toMatchObject({ code: "INVOICE_DRAFT_PENDING" });
    const finalizeCalls = fetchSpy.mock.calls.filter((c) =>
      String(c[0]).endsWith("/finalize")
    );
    expect(finalizeCalls).toHaveLength(0);
    expect(
      (prisma.job.update as ReturnType<typeof vi.fn>).mock.calls
    ).toHaveLength(0);
  });

  it("rascunho divergente com estado desconhecido → erro ambíguo antes de finalizar", async () => {
    mockCloud({ unknownDraftWithLines: true, withDoc: true });
    const prisma = fakePrisma();
    prisma.jobRepair.findMany = vi.fn(async () => [
      { itemCode: null, price: 129, repairName: "Ecrã" },
    ]);
    prisma.jobPart.findMany = vi.fn(async () => []);

    await expect(
      resettleJobIssuanceLock(prisma as never, {
        id: "j1",
        invoiceDocId: null,
        invoiceIssuingAt: LOCKED_JOB.invoiceIssuingAt,
      })
    ).rejects.toMatchObject({
      code: "INVOICING_PROVIDER_FAILED",
      details: { ambiguous: true },
    });

    const finalizeCalls = fetchSpy.mock.calls.filter((c) =>
      String(c[0]).endsWith("/finalize")
    );
    const createCalls = fetchSpy.mock.calls.filter(
      (c) =>
        String(c[0]).includes("/invoicing/documents") &&
        (c[1] as RequestInit | undefined)?.method === "POST" &&
        !String(c[0]).endsWith("/finalize")
    );
    expect(finalizeCalls).toHaveLength(0);
    expect(createCalls).toHaveLength(0);
    expect(
      (prisma.job.update as ReturnType<typeof vi.fn>).mock.calls
    ).toHaveLength(0);
  });

  it("documento finalizado → adotado por qualquer utilizador", async () => {
    mockCloud({ draft: false, withDoc: true });
    const prisma = fakePrisma();
    const result = await resettleJobIssuanceLock(prisma as never, {
      id: "j1",
      invoiceDocId: null,
      invoiceIssuingAt: LOCKED_JOB.invoiceIssuingAt,
    });
    expect(result).toBe("invoiced");
  });
});
