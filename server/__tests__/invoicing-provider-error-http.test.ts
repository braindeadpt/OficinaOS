import { Writable } from "node:stream";
import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createSecurityErrorHandler } from "../plugins/security.js";
import { saleRoutes } from "../routes/sales.js";

// Texto-sentinela em upstream e mensagens de campo: simula conteúdo do
// fornecedor que nunca pode aparecer na resposta HTTP nem no log do servidor.
const SENTINEL_FIELDS = "SENTINELA-NAO-SAIR-CAMPO";
const SENTINEL_UPSTREAM = "SENTINELA-NAO-SAIR-UPSTREAM";

const mocks = vi.hoisted(() => ({
  decryptSecret: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
  provider: null as unknown,
}));

vi.mock("../lib/crypto.js", () => ({
  decryptSecret: mocks.decryptSecret,
}));

vi.mock("../utils/logger.js", () => ({
  logger: {
    debug: vi.fn(),
    error: mocks.logError,
    info: vi.fn(),
    warn: mocks.logWarn,
  },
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

const appLogChunks: string[] = [];

function buildApp(prisma: unknown) {
  const sink = new Writable({
    write(chunk, _enc, cb) {
      appLogChunks.push(String(chunk));
      cb();
    },
  });
  const app = Fastify({ logger: { level: "error", stream: sink } });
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

function fakePrisma(input?: { saleCode?: string; saleId?: string }) {
  const sale = {
    customer: {
      id: "c-1",
      invoicingClientCode: null,
      name: "Ana",
      taxId: "123456789",
    },
    id: input?.saleId ?? "s-1",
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
    saleCode: input?.saleCode ?? "VND-1",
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

function sentinelError(input: {
  ambiguous?: boolean;
  field: string | null;
  kind: "validation" | "network";
}) {
  return new ProviderError({
    ambiguous: input.ambiguous,
    fields:
      input.field === null
        ? []
        : [
            { field: input.field, message: SENTINEL_FIELDS },
            { field: input.field, message: SENTINEL_FIELDS },
          ],
    kind: input.kind,
    providerStatus: input.kind === "validation" ? 422 : 504,
    upstream: { body: SENTINEL_UPSTREAM },
  });
}

function baseProvider(overrides: Record<string, unknown>) {
  return {
    capabilities: {
      customers: true,
      modifiedSince: false,
      nativeIdempotency: false,
      sendEmail: false,
      stock: false,
    },
    provider: "memory",
    listTaxes: () =>
      Promise.resolve([{ externalId: "IVA23", name: "IVA23", value: 23 }]),
    findCustomerByCode: () => Promise.resolve(null),
    createCustomer: () =>
      Promise.resolve({ externalId: "cust-1", name: "Ana" }),
    updateCustomer: () => Promise.resolve(),
    findDocumentsByReference: () => Promise.resolve([]),
    ...overrides,
  };
}

async function issueAndSerialize(input?: {
  saleCode?: string;
  saleId?: string;
}) {
  const app = buildApp(fakePrisma(input));
  const res = await app.inject({
    method: "POST",
    payload: {},
    url: `/api/sales/${input?.saleId ?? "s-1"}/invoice`,
  });
  const body = res.json() as { code?: string; details?: unknown };
  return { body, serialized: JSON.stringify(body), statusCode: res.statusCode };
}

beforeEach(() => {
  vi.clearAllMocks();
  appLogChunks.length = 0;
  mocks.decryptSecret.mockReturnValue("secret-key");
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("sem acesso HTTP direto ao fornecedor nos testes");
    })
  );
});

describe("POST /api/sales/:id/invoice — erros sem conteúdo do fornecedor (#273)", () => {
  it("fase de criar: validação expõe só o campo normalizado, sem sentinela", async () => {
    mocks.provider = baseProvider({
      createDocument: () =>
        Promise.reject(
          sentinelError({ field: "fiscal_id", kind: "validation" })
        ),
    });
    const { body, serialized } = await issueAndSerialize({
      saleCode: "VND-C1",
      saleId: "s-c1",
    });
    expect(body.code).toBe("INVOICING_PROVIDER_FAILED");
    expect((body.details as { fields?: string[] }).fields).toEqual([
      "customer_tax_id",
    ]);
    expect(serialized).not.toContain(SENTINEL_FIELDS);
    expect(serialized).not.toContain(SENTINEL_UPSTREAM);
    expect(serialized).not.toContain("504");
    expect(serialized).not.toContain("422");
    const logged = JSON.stringify([
      ...mocks.logWarn.mock.calls,
      ...mocks.logError.mock.calls,
    ]);
    expect(logged).not.toContain(SENTINEL_FIELDS);
    expect(logged).not.toContain(SENTINEL_UPSTREAM);
    const appLogged = appLogChunks.join("");
    expect(appLogged).not.toContain(SENTINEL_FIELDS);
    expect(appLogged).not.toContain(SENTINEL_UPSTREAM);
  });

  it("campo desconhecido da validação passa a other", async () => {
    mocks.provider = baseProvider({
      createDocument: () =>
        Promise.reject(
          sentinelError({ field: "xyz_interno_estranho", kind: "validation" })
        ),
    });
    const { body, serialized } = await issueAndSerialize({
      saleCode: "VND-C2",
      saleId: "s-c2",
    });
    expect((body.details as { fields?: string[] }).fields).toEqual(["other"]);
    expect(serialized).not.toContain(SENTINEL_FIELDS);
    expect(serialized).not.toContain(SENTINEL_UPSTREAM);
    expect(serialized).not.toContain("504");
    expect(serialized).not.toContain("422");
    const logged = JSON.stringify([
      ...mocks.logWarn.mock.calls,
      ...mocks.logError.mock.calls,
    ]);
    expect(logged).not.toContain(SENTINEL_FIELDS);
    expect(logged).not.toContain(SENTINEL_UPSTREAM);
    const appLogged = appLogChunks.join("");
    expect(appLogged).not.toContain(SENTINEL_FIELDS);
    expect(appLogged).not.toContain(SENTINEL_UPSTREAM);
  });

  it("fase de criar: falha ambígua não leva sentinela nem ao corpo nem ao log", async () => {
    mocks.provider = baseProvider({
      createDocument: () =>
        Promise.reject(
          sentinelError({
            ambiguous: true,
            field: "fiscal_id",
            kind: "network",
          })
        ),
    });
    const { serialized } = await issueAndSerialize({
      saleCode: "VND-C3",
      saleId: "s-c3",
    });
    expect(serialized).not.toContain(SENTINEL_FIELDS);
    expect(serialized).not.toContain(SENTINEL_UPSTREAM);
    expect(serialized).not.toContain("504");
    expect(serialized).not.toContain("422");
    const logged = JSON.stringify([
      ...mocks.logWarn.mock.calls,
      ...mocks.logError.mock.calls,
    ]);
    expect(logged).not.toContain(SENTINEL_FIELDS);
    expect(logged).not.toContain(SENTINEL_UPSTREAM);
    const appLogged = appLogChunks.join("");
    expect(appLogged).not.toContain(SENTINEL_FIELDS);
    expect(appLogged).not.toContain(SENTINEL_UPSTREAM);
  });

  it("fase de finalizar: falha ambígua no finalize não leva sentinela", async () => {
    const finalizeDocument = vi.fn(() =>
      Promise.reject(
        sentinelError({ ambiguous: true, field: "fiscal_id", kind: "network" })
      )
    );
    mocks.provider = baseProvider({
      createDocument: () =>
        Promise.resolve({
          externalId: "doc-1",
          kind: "FR",
          lines: [],
          state: "draft",
        }),
      finalizeDocument,
    });
    const { body, serialized, statusCode } = await issueAndSerialize({
      saleCode: "VND-F1",
      saleId: "s-f1",
    });
    expect(finalizeDocument).toHaveBeenCalled();
    expect(statusCode).toBeGreaterThanOrEqual(400);
    expect(body.code).toBe("INVOICING_OUTCOME_UNKNOWN");
    expect(serialized).not.toContain(SENTINEL_FIELDS);
    expect(serialized).not.toContain(SENTINEL_UPSTREAM);
    expect(serialized).not.toContain("504");
    expect(serialized).not.toContain("422");
    const logged = JSON.stringify([
      ...mocks.logWarn.mock.calls,
      ...mocks.logError.mock.calls,
    ]);
    expect(logged).not.toContain(SENTINEL_FIELDS);
    expect(logged).not.toContain(SENTINEL_UPSTREAM);
    const appLogged = appLogChunks.join("");
    expect(appLogged).not.toContain(SENTINEL_FIELDS);
    expect(appLogged).not.toContain(SENTINEL_UPSTREAM);
  });

  it("fase de recuperar: falha na procura por referência não leva sentinela", async () => {
    mocks.provider = baseProvider({
      createDocument: () =>
        Promise.reject(
          sentinelError({ ambiguous: true, field: null, kind: "network" })
        ),
      findDocumentsByReference: () =>
        Promise.reject(
          sentinelError({ field: "fiscal_id", kind: "validation" })
        ),
    });
    const { serialized } = await issueAndSerialize({
      saleCode: "VND-R1",
      saleId: "s-r1",
    });
    expect(serialized).not.toContain(SENTINEL_FIELDS);
    expect(serialized).not.toContain(SENTINEL_UPSTREAM);
    expect(serialized).not.toContain("504");
    expect(serialized).not.toContain("422");
    const logged = JSON.stringify([
      ...mocks.logWarn.mock.calls,
      ...mocks.logError.mock.calls,
    ]);
    expect(logged).not.toContain(SENTINEL_FIELDS);
    expect(logged).not.toContain(SENTINEL_UPSTREAM);
    const appLogged = appLogChunks.join("");
    expect(appLogged).not.toContain(SENTINEL_FIELDS);
    expect(appLogged).not.toContain(SENTINEL_UPSTREAM);
  });
});
