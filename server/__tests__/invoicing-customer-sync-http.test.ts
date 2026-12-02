import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSecurityErrorHandler } from "../plugins/security.js";
import { saleRoutes } from "../routes/sales.js";

// Texto-sentinela: simula conteúdo da resposta do fornecedor que nunca pode
// aparecer na resposta HTTP, em nenhuma forma.
const SENTINEL_FIELDS = "FORNECEDOR-CAMPO-CONFIDENCIAL";
const SENTINEL_UPSTREAM = "FORNECEDOR-UPSTREAM-HTML-CONFIDENCIAL";

const mocks = vi.hoisted(() => ({
  decryptSecret: vi.fn(),
  provider: null as unknown,
}));

vi.mock("../lib/crypto.js", () => ({
  decryptSecret: mocks.decryptSecret,
}));

vi.mock("../services/invoicing/factory.js", () => ({
  getInvoicingProvider: vi.fn(() => {
    if (!mocks.provider) {
      throw new Error("fake provider not configured");
    }
    return mocks.provider;
  }),
}));

import { ProviderError } from "../services/invoicing/provider.js";

function buildApp(prisma: unknown) {
  const app = Fastify({ logger: false });
  app.setErrorHandler(createSecurityErrorHandler(true));
  app.decorate("auth", {
    api: {
      userHasPermission: () => Promise.resolve({ error: null, success: true }),
    },
  } as never);
  app.decorate("prisma", prisma as never);
  app.addHook("onRequest", (req, _r, done) => {
    (req as { user: unknown }).user = { id: "u1", role: "OWNER" };
    (req as { locale: string }).locale = "en";
    done();
  });
  app.register(saleRoutes, { prefix: "/api/sales" });
  return app;
}

function fakePrisma() {
  const sale = {
    customer: {
      id: "c-1",
      invoicingClientCode: null,
      name: "Ana",
      taxId: "123456789",
    },
    id: "s-1",
    invoiceDocId: null,
    items: [
      {
        itemCode: "ART-1",
        lineTotal: 123,
        name: "Capa",
        quantity: 1,
        unitPrice: 123,
      },
    ],
    payments: [{ amount: 123, method: "CARD" }],
    saleCode: "VND-1",
  };
  return {
    customer: { update: vi.fn(async () => ({})) },
    job: {
      findUnique: vi.fn(async () => null),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    jobPart: { findMany: vi.fn(async () => []) },
    jobRepair: { findMany: vi.fn(async () => []) },
    sale: {
      findUnique: vi.fn(async () => sale),
      update: vi.fn(async () => ({})),
    },
    shopSettings: {
      findUnique: vi.fn(async () => ({
        cloudApiUrl: "https://cloud.example.test",
        cloudEntitlements: ["invoicing"],
        cloudShopTokenEncrypted: "enc-cloud-token",
        cloudSyncedAt: new Date(),
        fiscalRegion: "CONTINENTE",
        invoicingEnabled: true,
        invoicingProvider: "memory",
        invoicingTaxName: "IVA23",
      })),
    },
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.decryptSecret.mockReturnValue("secret-key");
  mocks.provider = {
    capabilities: {
      customers: true,
      modifiedSince: false,
      nativeIdempotency: false,
      sendEmail: false,
      stock: false,
    },
    provider: "memory",
    listTaxes() {
      return Promise.resolve([
        { externalId: "IVA23", name: "IVA23", value: 23 },
      ]);
    },
    findCustomerByCode() {
      return Promise.reject(
        new ProviderError({
          ambiguous: true,
          fields: [{ field: null, message: SENTINEL_FIELDS }],
          kind: "network",
          providerStatus: 504,
          upstream: { body: SENTINEL_UPSTREAM },
        })
      );
    },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("sem acesso HTTP direto ao fornecedor nos testes");
    })
  );
});

describe("POST /api/sales/:id/invoice — falha na sincronização do cliente", () => {
  it("a resposta HTTP não contém texto do fornecedor e os details ficam só com a fase", async () => {
    const app = buildApp(fakePrisma());
    const res = await app.inject({
      method: "POST",
      payload: {},
      url: "/api/sales/s-1/invoice",
    });

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    const body = res.json() as { code?: string; details?: unknown };
    expect(body.code).toBe("INVOICING_PROVIDER_FAILED");
    expect(body.details).toEqual({ phase: "customer_sync" });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(SENTINEL_FIELDS);
    expect(serialized).not.toContain(SENTINEL_UPSTREAM);
    expect(serialized).not.toContain("504");
  });
});
