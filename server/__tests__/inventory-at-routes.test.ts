import cookie from "@fastify/cookie";
import { isAppError } from "@shared/errors/app-error.js";
import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { partsRoutes } from "../routes/parts.js";
import { inventoryAtPreview } from "../services/inventory-at.service.js";
import { resetInventoryAtExportStore } from "../services/inventory-at-export-store.js";

vi.mock("../services/inventory-at.service.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../services/inventory-at.service.js")
    >();
  return { ...actual, inventoryAtPreview: vi.fn() };
});

function buildApp() {
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    if (isAppError(error)) {
      reply.status(error.status).send({
        code: error.code,
        details: error.details,
        message: error.message,
      });
    } else {
      reply.status(500).send({ code: "INTERNAL_ERROR" });
    }
  });
  app.register(cookie);
  app.decorate("auth", {
    api: {
      userHasPermission: () => Promise.resolve({ error: null, success: true }),
    },
  } as never);
  app.decorate("prisma", {} as never);
  app.addHook("onRequest", (req, _reply, done) => {
    (req as { user: unknown }).user = { id: "u1", role: "OWNER" };
    (req as { locale: string }).locale = "en";
    done();
  });
  app.register(partsRoutes, { prefix: "/api/parts" });
  return app;
}

const previewWithExcluded = {
  endDate: "2025-12-31",
  fiscalYear: 2025,
  rows: [
    {
      category: "PART",
      code: "P000001",
      description: "Ecrã",
      partId: "p1",
      quantity: 2,
      totalValue: 20,
      unitCost: 10,
      warnings: [],
    },
    {
      category: "PART",
      code: "",
      description: "Sem código",
      partId: "p2",
      quantity: 1,
      totalValue: 10,
      unitCost: 10,
      warnings: ["missing_code"],
    },
  ],
  taxRegistrationNumber: "500123456",
  warnings: ["rows_excluded"],
};

describe("inventory-at export rows exclusion", () => {
  beforeEach(() => {
    resetInventoryAtExportStore();
    vi.mocked(inventoryAtPreview).mockResolvedValue(previewWithExcluded);
  });

  it("devolve 409 quando há linhas excluídas sem confirmação", async () => {
    const res = await buildApp().inject({
      method: "GET",
      url: "/api/parts/inventory-at/export?date=2025-12-31",
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      code: "INVENTORY_AT_ROWS_EXCLUDED",
      details: {
        excludedCount: 1,
        excludedRows: [expect.objectContaining({ partId: "p2" })],
      },
    });
  });

  it("devolve 200 com acceptExcluded=true", async () => {
    const res = await buildApp().inject({
      method: "GET",
      url: "/api/parts/inventory-at/export?date=2025-12-31&acceptExcluded=true",
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("<ns:ProductCode>P000001</ns:ProductCode>");
    expect(res.body).not.toContain("Sem código");
  });

  it("devolve inline exatamente o XML validado em attachment", async () => {
    const app = buildApp();
    const attachment = await app.inject({
      method: "GET",
      url: "/api/parts/inventory-at/export?date=2025-12-31&acceptExcluded=true",
    });
    const prepare = await app.inject({
      method: "GET",
      url: "/api/parts/inventory-at/export?date=2025-12-31&acceptExcluded=true&prepare=true",
    });

    expect(prepare.statusCode).toBe(204);
    const setCookie = prepare.headers["set-cookie"];
    const cookieHeader = (
      Array.isArray(setCookie) ? setCookie[0] : setCookie
    )?.split(";")[0];
    expect(cookieHeader).toContain("oficinaos_inventory_at_export_");

    const inline = await app.inject({
      method: "GET",
      url: "/api/parts/inventory-at/export?date=2025-12-31&acceptExcluded=true&inline=true",
      headers: { cookie: cookieHeader ?? "" },
    });

    expect(inline.statusCode).toBe(200);
    expect(inline.body).toBe(attachment.body);
    expect(inline.headers["content-disposition"]).toBe(
      'inline; filename="inventario-at-2025-12-31.xml"'
    );
    expect(attachment.headers["content-disposition"]).toBe(
      'attachment; filename="inventario-at-2025-12-31.xml"'
    );

    const reused = await app.inject({
      method: "GET",
      url: "/api/parts/inventory-at/export?date=2025-12-31&inline=true",
      headers: { cookie: cookieHeader ?? "" },
    });
    expect(reused.statusCode).toBe(200);
    expect(reused.body).toBe(attachment.body);
  });

  it("mantém preparações concorrentes independentes por data", async () => {
    const app = buildApp();
    const prepare2025 = await app.inject({
      method: "GET",
      url: "/api/parts/inventory-at/export?date=2025-12-31&acceptExcluded=true&prepare=true",
    });
    const prepare2024 = await app.inject({
      method: "GET",
      url: "/api/parts/inventory-at/export?date=2024-12-31&acceptExcluded=true&prepare=true",
    });
    const cookie2025 = (
      Array.isArray(prepare2025.headers["set-cookie"])
        ? prepare2025.headers["set-cookie"][0]
        : prepare2025.headers["set-cookie"]
    )?.split(";")[0];
    const cookie2024 = (
      Array.isArray(prepare2024.headers["set-cookie"])
        ? prepare2024.headers["set-cookie"][0]
        : prepare2024.headers["set-cookie"]
    )?.split(";")[0];

    const inline2025 = await app.inject({
      method: "GET",
      url: "/api/parts/inventory-at/export?date=2025-12-31&inline=true",
      headers: { cookie: `${cookie2025}; ${cookie2024}` },
    });
    expect(inline2025.statusCode).toBe(200);
    expect(inline2025.headers["content-disposition"]).toBe(
      'inline; filename="inventario-at-2025-12-31.xml"'
    );

    const inline2024 = await app.inject({
      method: "GET",
      url: "/api/parts/inventory-at/export?date=2024-12-31&inline=true",
      headers: { cookie: `${cookie2025}; ${cookie2024}` },
    });
    expect(inline2024.statusCode).toBe(200);
    expect(inline2024.headers["content-disposition"]).toBe(
      'inline; filename="inventario-at-2024-12-31.xml"'
    );
  });

  it("rejeita XML inline sem preparação válida", async () => {
    const res = await buildApp().inject({
      method: "GET",
      url: "/api/parts/inventory-at/export?date=2025-12-31&inline=true",
    });
    expect(res.statusCode).toBe(404);
  });
});
