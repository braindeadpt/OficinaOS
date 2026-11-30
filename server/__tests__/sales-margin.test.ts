import { AppError, isAppError } from "@shared/errors/app-error.js";
import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { saleRoutes } from "../routes/sales.js";

const mocks = vi.hoisted(() => ({
  getSaleById: vi.fn(),
  getSession: vi.fn(),
  saleMargin: vi.fn(),
  userHasPermission: vi.fn(),
}));

vi.mock("better-auth/node", () => ({
  fromNodeHeaders: vi.fn().mockReturnValue(new Headers()),
}));

vi.mock("../services/sale.service.js", () => ({
  create: vi.fn(),
  getById: mocks.getSaleById,
  list: vi.fn(),
}));

vi.mock("../services/margin.service.js", () => ({
  saleMargin: mocks.saleMargin,
}));

vi.mock("../middlewares/rbac.js", () => ({
  requirePermission: () => async (request: any) => {
    await Promise.resolve();
    if (!request.user) {
      throw new AppError("UNAUTHORIZED");
    }
  },
}));

function buildApp(role = "FRONT_DESK") {
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    if (isAppError(error)) {
      reply.status(error.status).send({
        code: error.code,
        message: error instanceof Error ? error.message : "Internal error",
      });
      return;
    }
    reply.status(500).send({
      code: "INTERNAL_ERROR",
      message: error instanceof Error ? error.message : "Internal error",
    });
  });
  mocks.getSession.mockResolvedValue({
    session: { id: "sess-1" },
    user: {
      email: "staff@test.local",
      id: "user-1",
      isActive: true,
      mustChangePassword: false,
      name: "Staff",
      role,
      username: "staff",
    },
  });
  (app.decorate as (name: string, value: unknown) => void)("auth", {
    api: {
      getSession: mocks.getSession,
      userHasPermission: mocks.userHasPermission,
    },
  });
  (app.decorate as (name: string, value: unknown) => void)("prisma", {});
  app.addHook("preHandler", async (request: any) => {
    const session = await app.auth.api.getSession({ headers: new Headers() });
    request.user = session?.user ?? null;
  });
  app.register(saleRoutes, { prefix: "/api/sales" });
  return app;
}

const sale = {
  id: "sale-1",
  invoiceTaxRate: null,
  items: [
    {
      id: "item-1",
      lineTotal: 100,
      name: "Ecrã",
      quantity: 1,
      unitCostAtUse: 40,
      unitPrice: 100,
    },
  ],
  payments: [],
  saleCode: "V-1",
  total: 100,
};

describe("GET /api/sales/:id — cost visibility", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSaleById.mockResolvedValue(sale);
    mocks.saleMargin.mockResolvedValue({
      amount: 41.3,
      complete: true,
      coverage: { known: 1, total: 1 },
    });
  });

  it("omits frozen costs and margin without parts.viewCost", async () => {
    mocks.userHasPermission.mockResolvedValue({ success: false });
    const res = await buildApp().inject({
      method: "GET",
      url: "/api/sales/sale-1",
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.margin).toBeUndefined();
    expect(body.items[0].unitCostAtUse).toBeUndefined();
    expect(body.items[0].unitPrice).toBe(100);
  });

  it("includes frozen costs and margin with parts.viewCost", async () => {
    mocks.userHasPermission.mockResolvedValue({ success: true });
    const res = await buildApp("OWNER").inject({
      method: "GET",
      url: "/api/sales/sale-1",
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.items[0].unitCostAtUse).toBe(40);
    expect(body.margin.amount).toBe(41.3);
  });
});
