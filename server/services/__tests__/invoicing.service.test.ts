import { beforeEach, describe, expect, it, vi } from "vitest";
import { installInvoicingCloudShim } from "./invoicing-cloud-shim.js";

const mocks = vi.hoisted(() => ({
  decryptSecret: vi.fn(),
}));

vi.mock("../../lib/crypto.js", () => ({
  decryptSecret: mocks.decryptSecret,
}));

import { issuingKeys } from "../../utils/issuing-claims.js";
import {
  issueInvoiceForJob,
  issueInvoiceForSale,
} from "../invoicing.service.js";

const log = {
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as never;

const SETTINGS = {
  cloudEntitlements: ["invoicing"],
  cloudSyncedAt: new Date(),
  cloudApiUrl: "https://cloud.example.test",
  cloudShopTokenEncrypted: "enc-cloud-token",
  invoicingEnabled: true,
  invoicingTaxName: "IVA23",
};

function fakePrisma(overrides: Record<string, unknown> = {}) {
  // o job faz merge sobre o base — os overrides não precisam de repetir
  // updateMany (marca de emissão) nem os outros métodos
  const jobOverride = overrides.job as Record<string, unknown> | undefined;
  return {
    job: {
      findUnique: vi.fn(async () => null),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
      ...jobOverride,
    },
    jobPart: { findMany: vi.fn(async () => []) },
    jobRepair: { findMany: vi.fn(async () => []) },
    sale: {
      findUnique: vi.fn(async () => null),
      update: vi.fn(async () => ({})),
    },
    customer: {
      update: vi.fn(async () => ({})),
    },
    shopSettings: {
      findUnique: vi.fn(async () => ({ ...SETTINGS })),
    },
    ...Object.fromEntries(
      Object.entries(overrides).filter(([k]) => k !== "job")
    ),
  } as never;
}

function okTaxes() {
  return {
    json: async () => ({ taxes: [{ name: "IVA23", value: 23 }] }),
    ok: true,
    status: 200,
  } as Response;
}

function okDoc(body: object) {
  return {
    json: async () => body,
    ok: true,
    status: 200,
  } as Response;
}

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.decryptSecret.mockReturnValue("secret-api-key");
  fetchSpy = vi.fn();
  installInvoicingCloudShim(fetchSpy);
});

describe("issueInvoiceForSale", () => {
  it("cloud module denial surfaces as CLOUD_MODULE_REQUIRED", async () => {
    const prisma = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s1",
          saleCode: "VND-1",
          invoiceDocId: null,
          customer: null,
          items: [
            {
              name: "Capa",
              quantity: 1,
              unitPrice: 10,
              lineTotal: 10,
            },
          ],
          payments: [{ amount: 10 }],
        })),
        update: vi.fn(),
      },
      shopSettings: {
        findUnique: vi.fn(async () => ({
          ...SETTINGS,
          cloudEntitlements: [],
        })),
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string | URL) => {
        if (String(url).endsWith("/shops/invoicing-connection")) {
          return Promise.resolve({
            json: () =>
              Promise.resolve({
                error: { code: "MODULE_NOT_ENTITLED" },
              }),
            ok: false,
            status: 403,
          } as Response);
        }
        return Promise.reject(new Error("unexpected cloud call"));
      })
    );
    await expect(issueInvoiceForSale(prisma, "s1", log)).rejects.toMatchObject({
      code: "CLOUD_MODULE_REQUIRED",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("fails when invoicing is disabled or misconfigured", async () => {
    for (const [patch, code] of [
      [{ invoicingEnabled: false }, "INVOICING_NOT_CONFIGURED"],
      [{ cloudApiUrl: null }, "CLOUD_NOT_PAIRED"],
      [{ cloudShopTokenEncrypted: null }, "CLOUD_NOT_PAIRED"],
    ] as const) {
      const prisma = fakePrisma({
        sale: {
          findUnique: vi.fn(async () => ({
            id: "s1",
            saleCode: "VND-1",
            invoiceDocId: null,
            customer: null,
            items: [
              { name: "Capa", quantity: 1, unitPrice: 10, lineTotal: 10 },
            ],
            payments: [{ amount: 10 }],
          })),
          update: vi.fn(),
        },
        shopSettings: {
          findUnique: vi.fn(async () => ({ ...SETTINGS, ...patch })),
        },
      });
      await expect(
        issueInvoiceForSale(prisma, "s1", log)
      ).rejects.toMatchObject({ code });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    { createdItems: undefined, finalizedItems: undefined, expected: null },
    {
      createdItems: [{ tax: { value: 6 } }],
      finalizedItems: undefined,
      expected: 6,
    },
    {
      createdItems: [{ tax: { value: 6 } }],
      finalizedItems: [{ tax: { value: 0 } }],
      expected: 0,
    },
  ])("issues a simplified invoice with confirmed tax rate $expected", async ({
    createdItems,
    finalizedItems,
    expected,
  }) => {
    const update = vi.fn(async () => ({}));
    const prisma = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s1",
          saleCode: "VND-1",
          invoiceDocId: null,
          customer: null,
          items: [
            { name: "Capa", quantity: 2, unitPrice: 12.3, lineTotal: 24.6 },
            { name: "Película", quantity: 1, unitPrice: 5, lineTotal: 5 },
          ],
          payments: [{ amount: 29.6 }],
        })),
        update,
      },
    });
    fetchSpy
      .mockResolvedValueOnce(okTaxes())
      .mockResolvedValueOnce(
        okDoc({
          simplified_invoice: { id: 42, items: createdItems, state: "draft" },
        })
      )
      .mockResolvedValueOnce(
        okDoc({
          simplified_invoice: {
            id: 42,
            inverted_sequence_number: "FS 2026/3",
            items: finalizedItems,
            permalink: "https://ix/fs3",
          },
        })
      );

    const issued = await issueInvoiceForSale(prisma, "s1", log);
    expect(issued).toMatchObject({
      docId: "42",
      docType: "FS",
      number: "FS 2026/3",
      permalink: "https://ix/fs3",
      taxRate: expected,
    });

    const [url, init] = fetchSpy.mock.calls[1] as [string, { body: string }];
    expect(url).toBe(
      "https://loja-fix.app.invoicexpress.com/simplified_invoices.json?api_key=secret-api-key"
    );
    const payload = JSON.parse(init.body);
    expect(payload.invoice.client).toMatchObject({
      code: "CF",
      name: "Consumidor final",
    });
    expect(payload.invoice.reference).toBe("VND-1");
    // unit_price is net of IVA23: 12.30 gross → 10.0000 net
    expect(payload.invoice.items).toEqual([
      {
        code: "ART-GENERICO",
        description: "Capa",
        name: "ART-GENERICO",
        quantity: 2,
        tax: { name: "IVA23" },
        unit_price: "10.0000",
      },
      {
        code: "ART-GENERICO",
        description: "Película",
        name: "ART-GENERICO",
        quantity: 1,
        tax: { name: "IVA23" },
        unit_price: "4.0650",
      },
    ]);

    // Finalize call hits change-state.
    const [url2] = fetchSpy.mock.calls[2] as [string];
    expect(url2).toContain("/simplified_invoices/42/change-state.json");

    expect(update).toHaveBeenCalledWith({
      data: expect.objectContaining({
        invoiceDocId: "42",
        invoiceDocType: "FS",
        invoiceNumber: "FS 2026/3",
        invoicePermalink: "https://ix/fs3",
        invoiceTaxRate: expected,
      }),
      where: { id: "s1" },
    });
  });

  it("emite com a data civil da loja, não a do fuso do processo", async () => {
    // 15 jul 2026, 23:30 UTC = 16 jul 00:30 em Lisboa. Com o processo em
    // UTC (contentor/Windows sem fuso), a FR tem de sair datada de 16/07 —
    // o dia civil da loja PT.
    const original = process.env.TZ;
    process.env.TZ = "UTC";
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-15T23:30:00.000Z"));
    try {
      const prisma = fakePrisma({
        sale: {
          findUnique: vi.fn(async () => ({
            id: "s1",
            saleCode: "VND-1",
            invoiceDocId: null,
            customer: null,
            items: [
              { name: "Capa", quantity: 1, unitPrice: 10, lineTotal: 10 },
            ],
            payments: [{ amount: 10 }],
          })),
          update: vi.fn(async () => ({})),
        },
        shopSettings: {
          findUnique: vi.fn(async () => ({
            ...SETTINGS,
            // com o relógio do sistema em 2026, a sync "agora" do fixture
            // pareceria meses velha e o entitlement expirava
            cloudSyncedAt: new Date("2026-07-15T20:00:00.000Z"),
            countryCode: "PT",
            timezone: null,
          })),
        },
      });
      fetchSpy
        .mockResolvedValueOnce(okTaxes())
        .mockResolvedValueOnce(
          okDoc({ simplified_invoice: { id: 42, state: "draft" } })
        )
        .mockResolvedValueOnce(
          okDoc({
            simplified_invoice: {
              id: 42,
              inverted_sequence_number: "FS 2026/3",
              permalink: "https://ix/fs3",
            },
          })
        );

      await issueInvoiceForSale(prisma, "s1", log);
      const [, init] = fetchSpy.mock.calls[1] as [string, { body: string }];
      const payload = JSON.parse(init.body);
      expect(payload.invoice.date).toBe("16/07/2026");
      expect(payload.invoice.due_date).toBe("16/07/2026");
    } finally {
      vi.useRealTimers();
      if (original === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = original;
      }
    }
  });

  it("issues an invoice-receipt when the customer has a NIF", async () => {
    const prisma = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s1",
          saleCode: "VND-9",
          invoiceDocId: null,
          customer: {
            id: "c1",
            name: "Empresa SA",
            email: "a@b.pt",
            taxId: "509999999",
          },
          items: [{ name: "Vidro", quantity: 1, unitPrice: 20, lineTotal: 20 }],
          payments: [{ amount: 20 }],
        })),
        update: vi.fn(async () => ({})),
      },
    });
    fetchSpy
      .mockResolvedValueOnce(okTaxes())
      // T5 — a emissão agora procura primeiro o cliente pelo código:
      // 404 = não existe no InvoiceXpress, a criação automática trata disso.
      .mockResolvedValueOnce({
        json: async () => null,
        ok: false,
        status: 404,
      } as Response)
      .mockResolvedValueOnce(okDoc({ invoice_receipt: { id: 7 } }))
      .mockResolvedValueOnce(okDoc({ invoice_receipt: { id: 7 } }));

    const issued = await issueInvoiceForSale(prisma, "s1", log);
    expect(issued.docType).toBe("FR");

    // T5 — calls[0] é o find-by-code do sync; o create vem a seguir.
    expect(fetchSpy.mock.calls[1][0]).toContain("find-by-code");
    const [url, init] = fetchSpy.mock.calls[2] as [string, { body: string }];
    expect(url).toContain("/invoice_receipts.json");
    const payload = JSON.parse(init.body);
    expect(payload.invoice.client).toMatchObject({
      code: "OFX-c1",
      fiscal_id: "509999999",
      name: "Empresa SA",
    });
  });

  it("rejects when the sale is already invoiced", async () => {
    const prisma = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s1",
          saleCode: "VND-1",
          invoiceDocId: "42",
          customer: null,
          items: [{ name: "Capa", quantity: 1, unitPrice: 10, lineTotal: 10 }],
          payments: [{ amount: 10 }],
        })),
        update: vi.fn(),
      },
    });
    await expect(issueInvoiceForSale(prisma, "s1", log)).rejects.toMatchObject({
      code: "ALREADY_INVOICED",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("maps the Cloud pre-write config refusal to INVOICING_CONFIG_STALE and releases the operation", async () => {
    const json = (status: number, body: unknown) =>
      ({
        json: async () => body,
        ok: status >= 200 && status < 300,
        status,
      }) as Response;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        if (url.pathname === "/shops/invoicing-connection") {
          return Promise.resolve(
            json(200, {
              account: "moloni-account",
              accountKey: "moloni-account",
              capabilities: { customers: true, sendEmail: true },
              provider: "moloni",
              status: "connected",
            })
          );
        }
        if (url.pathname === "/invoicing/taxes") {
          return Promise.resolve(
            json(200, {
              taxes: [{ externalId: "101", name: "IVA 23", value: 23 }],
            })
          );
        }
        if (url.pathname === "/invoicing/documents" && method === "POST") {
          return Promise.resolve(
            json(422, {
              error: {
                code: "INVOICING_CONFIG_STALE",
                fields: [{ field: "documentSet" }, { field: "paymentMethod" }],
                message: "provider text that must never reach the shop",
              },
            })
          );
        }
        return Promise.resolve(json(500, null));
      })
    );
    const update = vi.fn(async () => ({}));
    const prisma = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s-stale",
          saleCode: "VND-STALE",
          invoiceDocId: null,
          customer: null,
          items: [{ name: "Capa", quantity: 1, unitPrice: 10, lineTotal: 10 }],
          payments: [{ amount: 10, method: "CARD" }],
        })),
        update,
      },
      shopSettings: {
        findUnique: vi.fn(async () => ({
          ...SETTINGS,
          invoicingTaxExternalId: "101",
        })),
      },
    });

    const rejection = await issueInvoiceForSale(prisma, "s-stale", log).catch(
      (err: unknown) => err
    );

    expect(rejection).toMatchObject({
      code: "INVOICING_CONFIG_STALE",
      details: { fields: ["documentSet", "paymentMethod"] },
    });
    expect(JSON.stringify(rejection)).not.toContain(
      "provider text that must never reach the shop"
    );
    expect(issuingKeys.has("sale:s-stale")).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it("maps provider failures to INVOICING_PROVIDER_FAILED", async () => {
    const prisma = fakePrisma({
      sale: {
        findUnique: vi.fn(async () => ({
          id: "s1",
          saleCode: "VND-1",
          invoiceDocId: null,
          customer: null,
          items: [{ name: "Capa", quantity: 1, unitPrice: 10, lineTotal: 10 }],
          payments: [{ amount: 10 }],
        })),
        update: vi.fn(),
      },
    });
    fetchSpy.mockResolvedValueOnce({
      json: async () => ({ errors: { name: ["is invalid"] } }),
      ok: false,
      status: 422,
    } as Response);

    await expect(issueInvoiceForSale(prisma, "s1", log)).rejects.toMatchObject({
      code: "INVOICING_PROVIDER_FAILED",
    });
  });
});

it("500 com envelope na emissão é ambíguo e o retry recupera antes de criar", async () => {
  const calls: string[] = [];
  let createAttempts = 0;
  let recoveryReads = 0;
  const recoveredDocument = {
    externalId: "doc-500",
    idempotencyKey: "sale:s500",
    kind: "FS",
    number: "FS 2026/500",
    permalink: "https://cloud.example.test/doc-500",
    reference: "VND-500",
    state: "final",
  };
  const json = (status: number, body: unknown) =>
    ({
      json: async () => body,
      ok: status >= 200 && status < 300,
      status,
    }) as Response;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url.pathname}`);
      if (url.pathname === "/shops/invoicing-connection") {
        return Promise.resolve(
          json(200, {
            accountKey: "loja-fix",
            capabilities: { customers: true, sendEmail: true },
            provider: "invoicexpress",
            status: "connected",
          })
        );
      }
      if (url.pathname === "/invoicing/taxes") {
        return Promise.resolve(
          json(200, { taxes: [{ name: "IVA23", value: 23 }] })
        );
      }
      if (url.pathname === "/invoicing/documents" && method === "POST") {
        createAttempts += 1;
        return Promise.resolve(
          json(500, { error: { code: "INTERNAL_ERROR" } })
        );
      }
      if (url.pathname === "/invoicing/documents" && method === "GET") {
        recoveryReads += 1;
        const kind = url.searchParams.get("kind");
        const documents =
          recoveryReads > 1 && kind === "FS" ? [recoveredDocument] : [];
        return Promise.resolve(json(200, { documents }));
      }
      if (url.pathname === "/invoicing/documents/FS/doc-500/finalize") {
        return Promise.resolve(json(200, { document: recoveredDocument }));
      }
      if (url.pathname === "/invoicing/documents/FS/doc-500") {
        return Promise.resolve(json(200, { document: recoveredDocument }));
      }
      return Promise.resolve(json(500, null));
    })
  );
  const prisma = fakePrisma({
    sale: {
      findUnique: vi.fn(async () => ({
        id: "s500",
        saleCode: "VND-500",
        invoiceDocId: null,
        customer: null,
        items: [
          {
            name: "Capa",
            quantity: 1,
            unitPrice: 10,
            lineTotal: 10,
          },
        ],
        payments: [{ amount: 10, method: "CARD" }],
      })),
      update: vi.fn(async () => ({})),
    },
  });

  await expect(issueInvoiceForSale(prisma, "s500", log)).rejects.toMatchObject({
    code: "INVOICING_OUTCOME_UNKNOWN",
  });
  expect(issuingKeys.has("sale:s500")).toBe(true);
  expect(createAttempts).toBe(1);

  const issued = await issueInvoiceForSale(prisma, "s500", log);

  expect(issued).toMatchObject({ docId: "doc-500", number: "FS 2026/500" });
  expect(createAttempts).toBe(1);
  const secondRecoveryIndex = calls.indexOf("GET /invoicing/documents", 1);
  expect(secondRecoveryIndex).toBeGreaterThan(-1);
  expect(
    calls.slice(secondRecoveryIndex).includes("POST /invoicing/documents")
  ).toBe(false);
});

describe("issueInvoiceForJob", () => {
  it("combines repair and part lines into the document", async () => {
    const update = vi.fn(async () => ({}));
    const prisma = fakePrisma({
      job: {
        findUnique: vi.fn(async () => ({
          id: "j1",
          jobCode: "JOB-77",
          invoiceDocId: null,
          customer: { id: "c1", name: "Ana", taxId: null },
          payments: [{ amount: 129 }],
        })),
        update,
      },
      jobPart: {
        findMany: vi.fn(async () => [
          { partName: "Ecrã iPhone 12", quantity: 1, unitPrice: 99 },
        ]),
      },
      jobRepair: {
        findMany: vi.fn(async () => [
          { repairName: "Substituição de ecrã", price: 30 },
        ]),
      },
    });
    fetchSpy.mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("/taxes.json")) {
        return Promise.resolve(okTaxes());
      }
      if (init?.method === "POST" && u.includes(".json")) {
        return Promise.resolve(
          okDoc({ simplified_invoice: { id: 55, state: "draft" } })
        );
      }
      if (u.includes("change-state")) {
        return Promise.resolve(
          okDoc({
            simplified_invoice: {
              id: 55,
              inverted_sequence_number: "FS 2026/9",
            },
          })
        );
      }
      // sincronização de cliente e listas do pré-voo
      return Promise.resolve(okDoc({}));
    });

    const issued = await issueInvoiceForJob(prisma, "j1", log);
    expect(issued.docId).toBe("55");

    const createCall = fetchSpy.mock.calls.find(
      (c) => (c[1] as { method?: string })?.method === "POST"
    );
    const init = (createCall as [string, { body: string }])[1];
    const payload = JSON.parse(init.body);
    expect(payload.invoice.reference).toBe("JOB-77");
    expect(payload.invoice.items).toHaveLength(2);
    expect(payload.invoice.items[0].description).toBe("Substituição de ecrã");
    expect(payload.invoice.items[1].description).toBe("Ecrã iPhone 12");
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "j1" } })
    );
  });

  it("rejects when the job is already invoiced", async () => {
    const prisma = fakePrisma({
      job: {
        findUnique: vi.fn(async () => ({
          id: "j1",
          jobCode: "JOB-77",
          invoiceDocId: "55",
          customer: { id: "c1", name: "Ana" },
        })),
        update: vi.fn(),
      },
    });
    await expect(issueInvoiceForJob(prisma, "j1", log)).rejects.toMatchObject({
      code: "ALREADY_INVOICED",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects jobs without any billable lines", async () => {
    const prisma = fakePrisma({
      job: {
        findUnique: vi.fn(async () => ({
          id: "j1",
          jobCode: "JOB-77",
          invoiceDocId: null,
          customer: { id: "c1", name: "Ana" },
        })),
        update: vi.fn(),
      },
    });
    await expect(issueInvoiceForJob(prisma, "j1", log)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });
});
