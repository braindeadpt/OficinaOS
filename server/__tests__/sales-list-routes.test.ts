import { isAppError } from "@shared/errors/app-error.js";
import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { saleRoutes } from "../routes/sales.js";

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const mocks = vi.hoisted(() => ({
  isSaleInvoiceOutcomeUnknown: vi.fn(),
  issueInvoiceForSale: vi.fn(),
}));

vi.mock("../services/invoicing.service.js", () => ({
  isSaleInvoiceOutcomeUnknown: mocks.isSaleInvoiceOutcomeUnknown,
  issueInvoiceForSale: mocks.issueInvoiceForSale,
}));

function fakePrisma(settingsOverrides: Record<string, unknown> = {}) {
  const settings = {
    cloudEntitlements: ["invoicing"],
    cloudSyncedAt: new Date(),
    invoicingEnabled: true,
    ...settingsOverrides,
  };
  return {
    sale: {
      count: vi.fn(async () => 1),
      findMany: vi.fn(async () => [
        {
          createdAt: new Date("2026-03-10T10:00:00Z"),
          id: "s-unknown",
          invoiceDocId: null,
          invoiceNumber: null,
          saleCode: "VND-1",
          total: 25,
        },
      ]),
      findUnique: vi.fn(async () => null),
    },
    shopSettings: {
      findUnique: vi.fn(async () => settings),
    },
  };
}

function buildApp(
  prisma: unknown,
  options: {
    authenticated?: boolean;
    permissionGranted?: boolean;
  } = {}
) {
  const authenticated = options.authenticated ?? true;
  const permissionGranted = options.permissionGranted ?? true;
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    if (isAppError(error)) {
      reply.status(error.status).send({
        code: error.code,
        details: error.details,
        message: error.message,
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
      userHasPermission: () =>
        Promise.resolve({ error: null, success: permissionGranted }),
    },
  } as never);
  app.decorate("prisma", prisma as never);
  app.addHook("onRequest", (req, _reply, done) => {
    (req as { user: unknown }).user = authenticated
      ? { id: "u1", role: "OWNER" }
      : null;
    (req as { locale: string }).locale = "en";
    done();
  });
  app.register(saleRoutes, { prefix: "/api/sales" });
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isSaleInvoiceOutcomeUnknown.mockImplementation(
    (saleId: string) => saleId === "s-unknown"
  );
});

describe("GET /api/sales fiscal filters", () => {
  it("marks unknown invoice outcomes separately in the list", async () => {
    const prisma = fakePrisma();
    const app = buildApp(prisma);

    const response = await app.inject({
      method: "GET",
      url: "/api/sales?invoiced=false",
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      defaultFrom?: string;
      sales: Array<{ invoiceOutcomeUnknown: boolean }>;
      total: number;
    };
    expect(body.total).toBe(1);
    expect(body.defaultFrom).toMatch(ISO_DATE_PATTERN);
    expect(body.sales[0]?.invoiceOutcomeUnknown).toBe(true);
    expect(prisma.sale.findMany).toHaveBeenCalledOnce();
  });

  it("returns a distinct inactive state when the invoicing module is not active", async () => {
    const prisma = fakePrisma({ invoicingEnabled: false });
    const app = buildApp(prisma);

    const response = await app.inject({
      method: "GET",
      url: "/api/sales?invoiced=false",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      invoicingInactive: true,
      nextCursor: null,
      sales: [],
    });
    expect(prisma.sale.findMany).not.toHaveBeenCalled();
  });

  it("also gates the invoiced filter when the entitlement is missing", async () => {
    const prisma = fakePrisma({ cloudEntitlements: [] });
    const app = buildApp(prisma);

    const response = await app.inject({
      method: "GET",
      url: "/api/sales?invoiced=true",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      invoicingInactive: true,
      sales: [],
    });
    expect(response.json()).not.toHaveProperty("total");
    expect(prisma.sale.findMany).not.toHaveBeenCalled();
  });

  it("rejects inverted explicit dates before querying", async () => {
    const prisma = fakePrisma();
    const app = buildApp(prisma);

    const response = await app.inject({
      method: "GET",
      url: "/api/sales?invoiced=false&from=2026-03-31&to=2026-03-01",
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: "VALIDATION_ERROR" });
    expect(prisma.sale.findMany).not.toHaveBeenCalled();
  });

  it("requires authentication", async () => {
    const app = buildApp(fakePrisma(), { authenticated: false });

    const response = await app.inject({
      method: "GET",
      url: "/api/sales?invoiced=false",
    });

    expect(response.statusCode).toBe(401);
  });

  it("requires sales:view permission", async () => {
    const app = buildApp(fakePrisma(), { permissionGranted: false });

    const response = await app.inject({
      method: "GET",
      url: "/api/sales?invoiced=false",
    });

    expect(response.statusCode).toBe(403);
  });
});
