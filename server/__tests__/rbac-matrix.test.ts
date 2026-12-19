import { Role, type RoleType } from "@shared/constants/roles";
import { AppError, isAppError } from "@shared/errors/app-error.js";
import Fastify from "fastify";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { aiRoutes } from "../routes/ai.js";
import { customersRoutes } from "../routes/customers.js";
import { jobRoutes } from "../routes/jobs.js";
import { notificationsRoutes } from "../routes/notifications.js";
import { partsRoutes } from "../routes/parts.js";
import { receiptRoutes } from "../routes/receipts.js";
import { repairCatalogRoutes } from "../routes/repairs.js";
import { returnClaimsRoutes } from "../routes/return-claims.js";
import { saleRoutes } from "../routes/sales.js";
import { settingsRoutes } from "../routes/settings.js";
import { tradeInsRoutes } from "../routes/trade-ins.js";
import { usersRoutes } from "../routes/users.js";

/**
 * RBAC Matrix Test
 *
 * Tests permission enforcement across roles.
 * Validates that the RBAC middleware correctly:
 * 1. Returns 401 for unauthenticated requests
 * 2. Returns 403 for authenticated but unauthorized requests
 * 3. Allows access when user has required permissions
 */

const CUSTOMER_ROW = vi.hoisted(() => ({
  id: "cust-1",
  name: "Cliente Teste",
  phone: "+351912345678",
  email: "cliente@example.test",
  address: "Rua das Flores 10, Lisboa",
  notes: "Prefere contacto ao final do dia",
}));

const JOB_ROW = vi.hoisted(() => ({
  id: "job-1",
  status: "IN_REPAIR",
  customer: { ...CUSTOMER_ROW },
  partsUsed: [],
  repairs: [],
}));

const MERGE_PREVIEW_ROW = vi.hoisted(() => ({
  address: "Rua das Flores 10, Lisboa",
  addressFrom: "merged",
  consentConflict: false,
  email: "cliente@example.test",
  emailFrom: "keep",
  jobCount: 0,
  keep: { id: "keep", name: "Cliente", phone: "+351912345678" },
  merged: { id: "gone", name: "Cliente", phone: "912345678" },
  mergedNotesLost: false,
  notes: "Prefere contacto ao final do dia",
  notesFingerprint: "a".repeat(64),
  notesFrom: "merged",
  saleCount: 0,
  taxId: null,
  taxIdFrom: null,
  whatsappConsent: false,
}));

// Simple mock factory - we only need to verify auth, not service logic
const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  userHasPermission: vi.fn(),
}));

vi.mock("better-auth/node", () => ({
  fromNodeHeaders: vi.fn().mockReturnValue(new Headers()),
}));

// Mock all services to return success (we're testing auth, not services)
vi.mock("../services/job.service.js", () => ({
  assertJobViewerAccess: vi.fn().mockResolvedValue(undefined),

  list: vi.fn().mockResolvedValue({
    jobs: [{ ...JOB_ROW }],
    nextCursor: null,
    totalCount: 1,
  }),
  getMetrics: vi.fn().mockResolvedValue({ total: 0 }),
  create: vi.fn().mockResolvedValue({ ...JOB_ROW }),
  getById: vi.fn().mockResolvedValue({ ...JOB_ROW }),
  update: vi.fn().mockResolvedValue({ ...JOB_ROW }),
  transitionStatus: vi.fn().mockResolvedValue({ ...JOB_ROW }),
  lookupByCode: vi.fn().mockResolvedValue(null),
  computeMargin: vi.fn(),
  computeFinalCost: vi.fn(),
}));

vi.mock("../services/margin.service.js", () => ({
  jobMargin: vi.fn().mockResolvedValue({ amount: 0 }),
}));

vi.mock("../services/job-notes.service.js", () => ({
  list: vi.fn().mockResolvedValue([]),
  add: vi.fn().mockResolvedValue({ id: "note-1" }),
}));

vi.mock("../services/job-parts.service.js", () => ({
  add: vi.fn().mockResolvedValue({ id: "part-1" }),
  remove: vi.fn().mockResolvedValue(true),
}));

vi.mock("../services/job-repairs.service.js", () => ({
  add: vi.fn().mockResolvedValue({ id: "repair-1" }),
  remove: vi.fn().mockResolvedValue(true),
}));

vi.mock("../services/job-photos.service.js", () => ({
  upload: vi.fn().mockResolvedValue({ id: "photo-1" }),
  remove: vi.fn().mockResolvedValue(true),
}));

vi.mock("../services/job-waiting-parts.service.js", () => ({
  add: vi.fn().mockResolvedValue({ id: "wp-1" }),
  remove: vi.fn().mockResolvedValue(true),
}));

vi.mock("../services/customers.service.js", () => ({
  list: vi.fn().mockResolvedValue({ customers: [], nextCursor: null }),
  create: vi.fn().mockResolvedValue({ ...CUSTOMER_ROW }),
  getById: vi.fn().mockResolvedValue({ ...CUSTOMER_ROW, jobs: [] }),
  search: vi.fn().mockResolvedValue([]),
  update: vi.fn().mockResolvedValue({ ...CUSTOMER_ROW }),
}));

vi.mock("../services/customer-duplicates.service.js", () => ({
  findDuplicateGroups: vi.fn().mockResolvedValue([]),
  mergeCustomers: vi.fn().mockResolvedValue({ ...MERGE_PREVIEW_ROW }),
  previewMerge: vi.fn().mockResolvedValue({ ...MERGE_PREVIEW_ROW }),
}));

vi.mock("../services/parts-catalog.service.js", () => ({
  list: vi.fn().mockResolvedValue({ parts: [], nextCursor: null }),
  create: vi.fn().mockResolvedValue({ id: "part-1" }),
  getById: vi.fn().mockResolvedValue({ id: "part-1" }),
  update: vi.fn().mockResolvedValue({ id: "part-1" }),
  toggleActive: vi.fn().mockResolvedValue({ id: "part-1" }),
  stockValuation: vi.fn().mockResolvedValue({
    coverage: { known: 0, total: 0 },
    value: 0,
  }),
}));

vi.mock("../services/repair-catalog.service.js", () => ({
  list: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
  create: vi.fn().mockResolvedValue({ id: "repair-1" }),
  getById: vi.fn().mockResolvedValue({ id: "repair-1" }),
  update: vi.fn().mockResolvedValue({ id: "repair-1" }),
  toggleActive: vi.fn().mockResolvedValue({ id: "repair-1" }),
}));

vi.mock("../services/sale.service.js", () => ({
  create: vi.fn().mockResolvedValue({ id: "sale-1" }),
  getById: vi.fn().mockResolvedValue(null),
  list: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
}));

vi.mock("../services/settings.service.js", () => ({
  getAiSettings: vi.fn().mockResolvedValue({}),
  getShopSettings: vi.fn().mockResolvedValue({}),
  getNotificationTemplates: vi.fn().mockResolvedValue([]),
  upsertAiSettings: vi.fn().mockResolvedValue({}),
  upsertShopSettings: vi.fn().mockResolvedValue({}),
  updateNotificationTemplate: vi.fn().mockResolvedValue({}),
  testAiConnection: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock("../services/receipt.service.js", () => ({
  generateReceiptHtml: vi.fn().mockReturnValue("<html></html>"),
  renderTradeInReceiptHtml: vi.fn().mockResolvedValue("<html></html>"),
}));

const TRADE_IN_ROW = vi.hoisted(() => ({
  id: "ti-1",
  code: "RET-2026-000001",
  customerId: "c-1",
  sellerIdType: "CC",
  sellerIdNumber: "12345678",
  sellerAddress: "Rua X, 1",
  deviceBrand: "Apple",
  deviceModel: "iPhone 12",
  purchasePrice: 100,
  resalePrice: 220,
  status: "PURCHASED",
}));

// projectTradeIn fica real — é a lógica sob teste; só o acesso a dados é mock.
vi.mock("../services/trade-in.service.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../services/trade-in.service.js")>();
  return {
    ...actual,
    createTradeIn: vi.fn().mockResolvedValue(TRADE_IN_ROW),
    getTradeIn: vi.fn().mockResolvedValue({ ...TRADE_IN_ROW }),
    getTradeInMarginReport: vi
      .fn()
      .mockResolvedValue({ items: [], totals: {} }),
    listTradeIns: vi.fn().mockResolvedValue({
      items: [{ ...TRADE_IN_ROW }],
      limit: 20,
      page: 1,
      total: 1,
    }),
    transitionTradeIn: vi.fn().mockResolvedValue({ ...TRADE_IN_ROW }),
    updateTradeIn: vi.fn().mockResolvedValue({ ...TRADE_IN_ROW }),
  };
});

vi.mock("../services/trade-in-declaration.service.js", () => ({
  renderTradeInDeclarationPdf: vi.fn().mockResolvedValue(Buffer.from("%PDF")),
}));

vi.mock("../services/trade-in-documents.service.js", () => ({
  MAX_DOCUMENT_BYTES: 1024,
  deleteTradeInDocument: vi.fn().mockResolvedValue({ deleted: true }),
  listTradeInDocuments: vi.fn().mockResolvedValue([]),
  readTradeInDocument: vi.fn(),
  saveTradeInDocument: vi.fn().mockResolvedValue({ id: "doc-1" }),
}));

vi.mock("../services/avatar.service.js", () => ({
  uploadAvatar: vi
    .fn()
    .mockResolvedValue({ avatarUrl: "http://test.com/avatar.png" }),
  deleteAvatar: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../services/return-claim.service.js", () => ({
  create: vi.fn().mockResolvedValue({ id: "rc-1" }),
  getById: vi.fn().mockResolvedValue({ id: "rc-1", status: "OPEN" }),
  list: vi.fn().mockResolvedValue({ items: [], total: 0, page: 1, limit: 20 }),
  triage: vi.fn().mockResolvedValue({ id: "rc-1" }),
  spawnRework: vi
    .fn()
    .mockResolvedValue({ claimId: "rc-1", reworkJobId: "r-1" }),
  detachRework: vi.fn().mockResolvedValue({ id: "rc-1" }),
  resolve: vi.fn().mockResolvedValue({ id: "rc-1", status: "RESOLVED" }),
  uploadPhoto: vi.fn().mockResolvedValue({ id: "ph-1", path: "/x.jpg" }),
  removePhoto: vi.fn().mockResolvedValue({ removed: true }),
}));

// Real requirePermission that checks permissions against our defined roles
vi.mock("../middlewares/rbac.js", () => ({
  requirePermission:
    (permissions: Record<string, string[]>) => async (request: any) => {
      // Mirrors the real middleware: routes flagged config.public bypass
      // permission checks entirely (public customer endpoints).
      if (request.routeOptions?.config?.public === true) {
        return;
      }
      if (!request.user) {
        throw new AppError("UNAUTHORIZED");
      }
      const result = await request.server.auth.api.userHasPermission({
        body: {
          role: request.user.role,
          permissions,
        },
      });
      if (!result.success) {
        throw new AppError("FORBIDDEN");
      }
    },
}));

// Role permission definitions (from shared/permissions.ts)
const rolePermissions: Record<RoleType, Record<string, string[]>> = {
  OWNER: {
    jobs: [
      "view",
      "create",
      "edit",
      "delete",
      "cancel",
      "assign",
      "selfAssign",
      "viewMargin",
    ],
    jobStatus: [
      "INTAKE",
      "WAITING_FOR_PARTS",
      "IN_REPAIR",
      "ON_HOLD",
      "DONE",
      "DELIVERED",
      "RETURNED",
      "CANCELLED",
    ],
    parts: [
      "viewCatalog",
      "manageCatalog",
      "add",
      "remove",
      "viewCost",
      "setCost",
      "overridePrice",
    ],
    customers: ["view", "create", "edit"],
    payments: ["view", "create", "delete"],
    sales: ["view", "create"],
    repairs: ["viewCatalog", "manageCatalog"],
    reports: ["viewSelf", "viewShop", "viewMargin"],
    settings: ["view", "edit"],
    notifications: ["read", "send", "manage"],
    ai: ["access"],
    dashboard: ["viewOwner", "viewTechnician", "viewFrontDesk"],
    returns: [
      "create",
      "edit",
      "triage",
      "resolveRework",
      "resolveRefund",
      "viewSelf",
      "viewShop",
    ],
    tradeins: [
      "view",
      "create",
      "edit",
      "cancel",
      "viewDocuments",
      "viewPersonal",
    ],
    user: [
      "list",
      "get",
      "create",
      "update",
      "delete",
      "change-role",
      "ban",
      "impersonate",
      "set-owner",
      "impersonate-admins",
    ],
    session: ["list", "get", "update", "delete", "revoke-all"],
  },
  TECHNICIAN: {
    jobs: ["view", "create", "edit", "selfAssign", "viewMargin"],
    jobStatus: [
      "WAITING_FOR_PARTS",
      "IN_REPAIR",
      "ON_HOLD",
      "DONE",
      "CANCELLED",
    ],
    parts: [
      "viewCatalog",
      "add",
      "remove",
      "viewCost",
      "setCost",
      "overridePrice",
    ],
    customers: ["view", "create"],
    payments: ["view"],
    sales: ["view", "create"],
    repairs: ["viewCatalog", "manageCatalog"],
    reports: ["viewSelf"],
    notifications: ["read", "send"],
    dashboard: ["viewTechnician"],
    returns: ["create", "edit", "triage", "resolveRework", "viewSelf"],
    tradeins: ["view"],
    user: ["list", "get"],
  },
  FRONT_DESK: {
    jobs: ["view", "create", "edit", "cancel"],
    jobStatus: ["DELIVERED", "RETURNED", "CANCELLED"],
    parts: ["viewCatalog"],
    customers: ["view", "create", "edit"],
    payments: ["view", "create", "delete"],
    sales: ["view", "create"],
    notifications: ["read", "send"],
    dashboard: ["viewFrontDesk"],
    returns: ["create", "edit", "viewSelf"],
    tradeins: ["view", "create", "edit", "cancel", "viewPersonal"],
    user: ["list", "get"],
  },
};

function createMockUser(role: RoleType) {
  return {
    id: `user-${role.toLowerCase()}`,
    name: `Test ${role}`,
    username: `test-${role.toLowerCase()}`,
    email: `test-${role.toLowerCase()}@oficinaos.test`,
    role,
    isActive: true,
    mustChangePassword: false,
  };
}

function buildApp(userId: string | null, role: RoleType | null = null) {
  const app = Fastify();

  app.setErrorHandler((error, _request, reply) => {
    if (isAppError(error)) {
      const payload: Record<string, unknown> = {
        code: error.code,
        message: error instanceof Error ? error.message : "Internal error",
      };
      if (error.details !== undefined) {
        payload.details = error.details;
      }
      reply.status(error.status).send(payload);
      return;
    }
    reply.status(500).send({
      code: "INTERNAL_ERROR",
      message: error instanceof Error ? error.message : "Internal error",
    });
  });

  const mockSession = userId
    ? {
        user: createMockUser(role || Role.OWNER),
        session: { id: "sess-1" },
      }
    : null;

  mocks.getSession.mockResolvedValue(mockSession);

  // Mock userHasPermission to actually check role permissions
  mocks.userHasPermission.mockImplementation(
    ({
      body,
    }: {
      body: { role: RoleType; permissions: Record<string, string[]> };
    }) => {
      const rolePerms = rolePermissions[body.role];
      if (!rolePerms) {
        return { success: false };
      }

      for (const [resource, actions] of Object.entries(body.permissions)) {
        const roleActions = rolePerms[resource];
        if (!roleActions) {
          return { success: false };
        }
        for (const action of actions) {
          if (!roleActions.includes(action)) {
            return { success: false };
          }
        }
      }
      return { success: true };
    }
  );

  (app.decorate as (name: string, value: unknown) => void)("auth", {
    api: {
      getSession: mocks.getSession,
      userHasPermission: mocks.userHasPermission,
    },
  });

  (app.decorate as (name: string, value: unknown) => void)("prisma", {
    $queryRaw: vi.fn(),
    auditLog: { findMany: vi.fn() },
    user: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue({ id: "user-1", name: "Test" }),
      count: vi.fn().mockResolvedValue(0),
    },
  });

  // Add user from session
  app.addHook("preHandler", async (request: any) => {
    const session = await app.auth.api.getSession({ headers: new Headers() });
    request.user = session?.user || null;
  });

  // Register all routes
  app.register(jobRoutes, { prefix: "/api/jobs" });
  app.register(customersRoutes, { prefix: "/api/customers" });
  app.register(partsRoutes, { prefix: "/api/parts" });
  app.register(saleRoutes, { prefix: "/api/sales" });
  app.register(repairCatalogRoutes, { prefix: "/api/repairs" });
  app.register(usersRoutes, { prefix: "/api/users" });
  app.register(settingsRoutes, { prefix: "/api/settings" });
  app.register(notificationsRoutes, { prefix: "/api/notifications" });
  app.register(receiptRoutes, { prefix: "/api/receipts" });
  app.register(returnClaimsRoutes, { prefix: "/api/return-claims" });
  app.register(aiRoutes, { prefix: "/api/ai" });
  app.register(tradeInsRoutes, { prefix: "/api/trade-ins" });

  return app;
}

describe("RBAC Matrix", () => {
  beforeAll(() => {
    vi.clearAllMocks();
  });

  describe("Authentication Enforcement", () => {
    it("returns 401 for protected routes without authentication", async () => {
      const app = buildApp(null);
      const res = await app.inject({
        method: "GET",
        url: "/api/jobs",
      });
      expect(res.statusCode).toBe(401);
    });
  });

  describe("Job Routes", () => {
    describe("GET /api/jobs (list)", () => {
      it("OWNER can list jobs", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({ method: "GET", url: "/api/jobs" });
        expect(res.statusCode).toBe(200);
      });

      it("TECHNICIAN can list jobs", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({ method: "GET", url: "/api/jobs" });
        expect(res.statusCode).toBe(200);
      });

      it("FRONT_DESK can list jobs", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({ method: "GET", url: "/api/jobs" });
        expect(res.statusCode).toBe(200);
      });

      it.each([
        Role.OWNER,
        Role.FRONT_DESK,
      ])("%s sees customer personal data in job lists", async (role) => {
        const app = buildApp("user-1", role);
        const res = await app.inject({ method: "GET", url: "/api/jobs" });
        expect(res.statusCode).toBe(200);
        expect(res.json().jobs[0].customer.address).toBe(CUSTOMER_ROW.address);
        expect(res.json().jobs[0].customer.notes).toBe(CUSTOMER_ROW.notes);
      });

      it("TECHNICIAN does not see customer personal data in job lists", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({ method: "GET", url: "/api/jobs" });
        expect(res.statusCode).toBe(200);
        expect(res.json().jobs[0].customer).not.toHaveProperty("address");
        expect(res.json().jobs[0].customer).not.toHaveProperty("notes");
      });

      it.each([
        Role.OWNER,
        Role.FRONT_DESK,
      ])("%s sees customer personal data in job detail", async (role) => {
        const app = buildApp("user-1", role);
        const res = await app.inject({ method: "GET", url: "/api/jobs/job-1" });
        expect(res.statusCode).toBe(200);
        expect(res.json().customer.address).toBe(CUSTOMER_ROW.address);
        expect(res.json().customer.notes).toBe(CUSTOMER_ROW.notes);
      });

      it("TECHNICIAN does not see customer personal data in job detail", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({ method: "GET", url: "/api/jobs/job-1" });
        expect(res.statusCode).toBe(200);
        expect(res.json().customer).not.toHaveProperty("address");
        expect(res.json().customer).not.toHaveProperty("notes");
      });
    });

    describe("POST /api/jobs (create)", () => {
      it("OWNER can create jobs", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({
          method: "POST",
          url: "/api/jobs",
          payload: {
            customer: { name: "Test", phone: "1234567890" },
            device: {
              brand: { name: "Apple" },
              model: "iPhone",
              type: "PHONE",
            },
            problem: "Screen broken",
          },
        });
        // 400 for validation errors, not 403 for permission
        expect(res.statusCode).not.toBe(403);
      });

      it("TECHNICIAN can create jobs", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "POST",
          url: "/api/jobs",
          payload: {
            customer: { name: "Test", phone: "1234567890" },
            device: {
              brand: { name: "Apple" },
              model: "iPhone",
              type: "PHONE",
            },
            problem: "Screen broken",
          },
        });
        expect(res.statusCode).not.toBe(403);
      });

      it("FRONT_DESK can create jobs", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({
          method: "POST",
          url: "/api/jobs",
          payload: {
            customer: { name: "Test", phone: "1234567890" },
            device: {
              brand: { name: "Apple" },
              model: "iPhone",
              type: "PHONE",
            },
            problem: "Screen broken",
          },
        });
        expect(res.statusCode).not.toBe(403);
      });
    });
  });

  describe("Parts Catalog Routes", () => {
    describe("GET /api/parts", () => {
      it("OWNER can view parts catalog", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({ method: "GET", url: "/api/parts" });
        expect(res.statusCode).toBe(200);
      });

      it("TECHNICIAN can view parts catalog", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({ method: "GET", url: "/api/parts" });
        expect(res.statusCode).toBe(200);
      });

      it("FRONT_DESK can view parts catalog for POS (no costs)", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({ method: "GET", url: "/api/parts" });
        expect(res.statusCode).toBe(200);
      });
    });

    describe("POST /api/parts (create)", () => {
      it("OWNER can create parts", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({
          method: "POST",
          url: "/api/parts",
          payload: { name: "Test Part", category: "SCREEN", unitPrice: 50 },
        });
        expect(res.statusCode).not.toBe(403);
      });

      it("TECHNICIAN cannot create parts (missing manageCatalog)", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "POST",
          url: "/api/parts",
          payload: { name: "Test Part", category: "SCREEN", unitPrice: 50 },
        });
        // TECHNICIAN has parts.add but not parts.manageCatalog
        expect(res.statusCode).toBe(403);
      });

      it("FRONT_DESK cannot create parts", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({
          method: "POST",
          url: "/api/parts",
          payload: { name: "Test Part", category: "SCREEN", unitPrice: 50 },
        });
        expect(res.statusCode).toBe(403);
      });
    });
  });

  describe("Sales POS Routes", () => {
    it("TECHNICIAN vende uma retoma no POS sem permissão de editar retomas", async () => {
      const app = buildApp("user-1", Role.TECHNICIAN);
      const res = await app.inject({
        method: "POST",
        payload: {
          items: [
            {
              category: "OTHER",
              name: "iPhone 12 usado",
              quantity: 1,
              tradeInId: "ti-1",
              unitPrice: 223,
            },
          ],
          payments: [{ amount: 223, method: "CASH" }],
        },
        url: "/api/sales",
      });

      expect(res.statusCode).toBe(201);
    });

    it("FRONT_DESK vende uma retoma no POS só com a permissão de vendas", async () => {
      const app = buildApp("user-1", Role.FRONT_DESK);
      const res = await app.inject({
        method: "POST",
        payload: {
          items: [
            {
              category: "OTHER",
              name: "iPhone 12 usado",
              quantity: 1,
              tradeInId: "ti-1",
              unitPrice: 223,
            },
          ],
          payments: [{ amount: 223, method: "CASH" }],
        },
        url: "/api/sales",
      });

      expect(res.statusCode).toBe(201);
    });
  });

  describe("Repairs Catalog Routes", () => {
    describe("GET /api/repairs", () => {
      it("OWNER can view repairs catalog", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({ method: "GET", url: "/api/repairs" });
        expect(res.statusCode).toBe(200);
      });

      it("TECHNICIAN can view repairs catalog", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({ method: "GET", url: "/api/repairs" });
        expect(res.statusCode).toBe(200);
      });

      it("FRONT_DESK cannot view repairs catalog", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({ method: "GET", url: "/api/repairs" });
        expect(res.statusCode).toBe(403);
      });
    });

    describe("POST /api/repairs (create)", () => {
      it("OWNER can create repairs", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({
          method: "POST",
          url: "/api/repairs",
          payload: {
            name: "Screen Repair",
            category: "SCREEN_REPAIR",
            basePrice: 100,
          },
        });
        expect(res.statusCode).not.toBe(403);
      });

      it("TECHNICIAN can create repairs", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "POST",
          url: "/api/repairs",
          payload: {
            name: "Screen Repair",
            category: "SCREEN_REPAIR",
            basePrice: 100,
          },
        });
        expect(res.statusCode).not.toBe(403);
      });

      it("FRONT_DESK cannot create repairs", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({
          method: "POST",
          url: "/api/repairs",
          payload: {
            name: "Screen Repair",
            category: "SCREEN_REPAIR",
            basePrice: 100,
          },
        });
        expect(res.statusCode).toBe(403);
      });
    });
  });

  describe("Settings Routes", () => {
    describe("GET /api/settings", () => {
      it("OWNER can view settings", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({ method: "GET", url: "/api/settings" });
        expect(res.statusCode).toBe(200);
      });

      it("TECHNICIAN cannot view settings", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({ method: "GET", url: "/api/settings" });
        expect(res.statusCode).toBe(403);
      });

      it("FRONT_DESK cannot view settings", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({ method: "GET", url: "/api/settings" });
        expect(res.statusCode).toBe(403);
      });
    });

    describe("PUT /api/settings/ai (edit)", () => {
      it("OWNER can update settings", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({
          method: "PUT",
          url: "/api/settings/ai",
          payload: { provider: "openai" },
        });
        expect(res.statusCode).not.toBe(403);
      });

      it("TECHNICIAN cannot update settings", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "PUT",
          url: "/api/settings/ai",
          payload: { provider: "openai" },
        });
        expect(res.statusCode).toBe(403);
      });

      it("FRONT_DESK cannot update settings", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({
          method: "PUT",
          url: "/api/settings/ai",
          payload: { provider: "openai" },
        });
        expect(res.statusCode).toBe(403);
      });
    });
  });

  describe("Customer Routes", () => {
    describe("POST /api/customers/merge/preview", () => {
      it.each([
        Role.OWNER,
        Role.FRONT_DESK,
      ])("%s sees address and notes in the merge preview", async (role) => {
        const app = buildApp("user-1", role);
        const res = await app.inject({
          method: "POST",
          url: "/api/customers/merge/preview",
          payload: { keepId: "keep", mergedId: "gone" },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json().address).toBe(MERGE_PREVIEW_ROW.address);
        expect(res.json().notes).toBe(MERGE_PREVIEW_ROW.notes);
      });

      it("TECHNICIAN can preview the merge without address or notes", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "POST",
          url: "/api/customers/merge/preview",
          payload: { keepId: "keep", mergedId: "gone" },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).not.toHaveProperty("address");
        expect(res.json()).not.toHaveProperty("notes");
        expect(res.json().notesFingerprint).toBe("a".repeat(64));
      });

      it("rejects a merge confirmation without the notes preview fingerprint", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({
          method: "POST",
          url: "/api/customers/merge",
          payload: { keepId: "keep", mergedId: "gone" },
        });
        expect(res.statusCode).toBe(400);
      });

      it("accepts the merge payload shape with the notes preview fingerprint", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({
          method: "POST",
          url: "/api/customers/merge",
          payload: {
            keepId: "keep",
            mergedId: "gone",
            notesFingerprint: "a".repeat(64),
          },
        });
        expect(res.statusCode).toBe(200);
      });

      it("TECHNICIAN still cannot execute the merge", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "POST",
          url: "/api/customers/merge",
          payload: { keepId: "keep", mergedId: "gone" },
        });
        expect(res.statusCode).toBe(403);
      });
    });

    describe("GET /api/customers", () => {
      it("OWNER can list customers", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({ method: "GET", url: "/api/customers" });
        expect(res.statusCode).toBe(200);
      });

      it("TECHNICIAN can list customers", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({ method: "GET", url: "/api/customers" });
        expect(res.statusCode).toBe(200);
      });

      it("FRONT_DESK can list customers", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({ method: "GET", url: "/api/customers" });
        expect(res.statusCode).toBe(200);
      });
    });

    describe("GET /api/customers/:id", () => {
      it.each([
        Role.OWNER,
        Role.FRONT_DESK,
      ])("%s sees customer personal data in the customer file", async (role) => {
        const app = buildApp("user-1", role);
        const res = await app.inject({
          method: "GET",
          url: "/api/customers/cust-1",
        });
        expect(res.statusCode).toBe(200);
        expect(res.json().address).toBe(CUSTOMER_ROW.address);
        expect(res.json().notes).toBe(CUSTOMER_ROW.notes);
      });

      it("TECHNICIAN does not see customer personal data in the customer file", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "GET",
          url: "/api/customers/cust-1",
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).not.toHaveProperty("address");
        expect(res.json()).not.toHaveProperty("notes");
      });
    });

    describe("POST /api/customers", () => {
      it.each([
        Role.OWNER,
        Role.FRONT_DESK,
      ])("%s receives customer personal data after create", async (role) => {
        const app = buildApp("user-1", role);
        const res = await app.inject({
          method: "POST",
          url: "/api/customers",
          payload: { name: "Cliente Teste", phone: "912345678" },
        });
        expect(res.statusCode).toBe(201);
        expect(res.json().address).toBe(CUSTOMER_ROW.address);
        expect(res.json().notes).toBe(CUSTOMER_ROW.notes);
      });

      it("TECHNICIAN does not receive customer personal data after create", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "POST",
          url: "/api/customers",
          payload: { name: "Cliente Teste", phone: "912345678" },
        });
        expect(res.statusCode).toBe(201);
        expect(res.json()).not.toHaveProperty("address");
        expect(res.json()).not.toHaveProperty("notes");
      });
    });

    describe("PATCH /api/customers/:id (edit)", () => {
      it("OWNER can edit customers", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({
          method: "PATCH",
          url: "/api/customers/cust-1",
          payload: { name: "Updated Name" },
        });
        expect(res.statusCode).toBe(200);
      });

      it("TECHNICIAN cannot edit customers", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "PATCH",
          url: "/api/customers/cust-1",
          payload: { name: "Updated Name" },
        });
        expect(res.statusCode).toBe(403);
      });

      it("FRONT_DESK can edit customers", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({
          method: "PATCH",
          url: "/api/customers/cust-1",
          payload: { name: "Updated Name" },
        });
        expect(res.statusCode).toBe(200);
      });
    });
  });

  describe("User Routes", () => {
    describe("GET /api/users (list)", () => {
      it("OWNER can list users", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({ method: "GET", url: "/api/users" });
        expect(res.statusCode).toBe(200);
      });

      it("TECHNICIAN can list users", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({ method: "GET", url: "/api/users" });
        expect(res.statusCode).toBe(200);
      });

      it("FRONT_DESK can list users", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({ method: "GET", url: "/api/users" });
        expect(res.statusCode).toBe(200);
      });
    });

    describe("User management (OWNER-only)", () => {
      it("FRONT_DESK cannot create users", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({
          method: "POST",
          url: "/api/users",
          payload: {
            username: "new-tech",
            email: "new-tech@test.dev",
            password: "Password1",
            role: "TECHNICIAN",
          },
        });
        expect(res.statusCode).toBe(403);
      });

      it("FRONT_DESK cannot toggle user status", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({
          method: "PATCH",
          url: "/api/users/user-owner/status",
          payload: { isActive: false },
        });
        expect(res.statusCode).toBe(403);
      });

      it("FRONT_DESK cannot reset user passwords", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({
          method: "POST",
          url: "/api/users/user-owner/reset-password",
          payload: { password: "Password1" },
        });
        expect(res.statusCode).toBe(403);
      });

      it("TECHNICIAN cannot create users", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "POST",
          url: "/api/users",
          payload: {
            username: "new-tech",
            email: "new-tech@test.dev",
            password: "Password1",
            role: "TECHNICIAN",
          },
        });
        expect(res.statusCode).toBe(403);
      });
    });
  });

  describe("Notification Routes", () => {
    describe("GET /api/notifications/templates", () => {
      it("OWNER can view notification templates", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({
          method: "GET",
          url: "/api/notifications/templates",
        });
        expect(res.statusCode).toBe(200);
      });

      it("TECHNICIAN can view notification templates", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "GET",
          url: "/api/notifications/templates",
        });
        expect(res.statusCode).toBe(200);
      });

      it("FRONT_DESK can view notification templates (has notifications.read)", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({
          method: "GET",
          url: "/api/notifications/templates",
        });
        // FRONT_DESK has notifications.read permission
        expect(res.statusCode).toBe(200);
      });
    });

    describe("PUT /api/notifications/templates/:id (manage)", () => {
      it("OWNER can manage notification templates", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({
          method: "PUT",
          url: "/api/notifications/templates/template-1",
          payload: { body: "Updated template" },
        });
        expect(res.statusCode).not.toBe(403);
      });

      it("TECHNICIAN cannot manage notification templates", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "PUT",
          url: "/api/notifications/templates/template-1",
          payload: { body: "Updated template" },
        });
        expect(res.statusCode).toBe(403);
      });

      it("FRONT_DESK cannot manage notification templates", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({
          method: "PUT",
          url: "/api/notifications/templates/template-1",
          payload: { body: "Updated template" },
        });
        expect(res.statusCode).toBe(403);
      });
    });
  });

  describe("AI Routes (OWNER-only)", () => {
    describe("GET /api/ai/status", () => {
      it("OWNER can read AI status", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({ method: "GET", url: "/api/ai/status" });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ enabled: false, hasApiKey: false });
      });

      it("TECHNICIAN cannot read AI status — analyst reads job_notes PII", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({ method: "GET", url: "/api/ai/status" });
        expect(res.statusCode).toBe(403);
      });

      it("FRONT_DESK cannot read AI status", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({ method: "GET", url: "/api/ai/status" });
        expect(res.statusCode).toBe(403);
      });
    });

    describe("GET /api/ai (conversations)", () => {
      it("TECHNICIAN cannot list AI conversations", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({ method: "GET", url: "/api/ai" });
        expect(res.statusCode).toBe(403);
      });
    });
  });

  describe("Receipt Routes", () => {
    describe("GET /api/receipts/:id/receipt", () => {
      it("OWNER can print receipts", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({
          method: "GET",
          url: "/api/receipts/job-1/receipt",
        });
        // May be 200 or 404 if job not found, but not 403
        expect(res.statusCode).not.toBe(403);
      });

      it("TECHNICIAN can print receipts", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "GET",
          url: "/api/receipts/job-1/receipt",
        });
        expect(res.statusCode).not.toBe(403);
      });

      it("FRONT_DESK can print receipts", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({
          method: "GET",
          url: "/api/receipts/job-1/receipt",
        });
        expect(res.statusCode).not.toBe(403);
      });
    });
  });

  describe("Return Claims Routes", () => {
    describe("POST /api/return-claims", () => {
      it("OWNER can create claims", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({
          method: "POST",
          url: "/api/return-claims",
          payload: { originalJobId: "job-1", returnReason: "test" },
        });
        expect(res.statusCode).not.toBe(403);
      });

      it("TECHNICIAN can create claims", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "POST",
          url: "/api/return-claims",
          payload: { originalJobId: "job-1", returnReason: "test" },
        });
        expect(res.statusCode).not.toBe(403);
      });

      it("FRONT_DESK can create claims", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({
          method: "POST",
          url: "/api/return-claims",
          payload: { originalJobId: "job-1", returnReason: "test" },
        });
        expect(res.statusCode).not.toBe(403);
      });
    });

    describe("PATCH /api/return-claims/:id/resolve", () => {
      it("allows TECHNICIAN to resolve REWORK_FREE", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "PATCH",
          url: "/api/return-claims/rc-1/resolve",
          payload: { resolutionOutcome: "REWORK_FREE" },
        });
        expect(res.statusCode).not.toBe(403);
      });

      it("blocks TECHNICIAN from resolving REFUND_FULL", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "PATCH",
          url: "/api/return-claims/rc-1/resolve",
          payload: { resolutionOutcome: "REFUND_FULL", refundAmount: 100 },
        });
        expect(res.statusCode).toBe(403);
      });

      it("allows OWNER to resolve REFUND_FULL", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({
          method: "PATCH",
          url: "/api/return-claims/rc-1/resolve",
          payload: { resolutionOutcome: "REFUND_FULL", refundAmount: 100 },
        });
        expect(res.statusCode).not.toBe(403);
      });
    });

    describe("PATCH /api/return-claims/:id/triage", () => {
      it("allows OWNER to triage claims", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({
          method: "PATCH",
          url: "/api/return-claims/rc-1/triage",
          payload: { faultCategory: "WORKMANSHIP" },
        });
        expect(res.statusCode).not.toBe(403);
      });

      it("allows TECHNICIAN to triage claims", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "PATCH",
          url: "/api/return-claims/rc-1/triage",
          payload: { faultCategory: "WORKMANSHIP" },
        });
        expect(res.statusCode).not.toBe(403);
      });

      it("blocks FRONT_DESK from triaging claims", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({
          method: "PATCH",
          url: "/api/return-claims/rc-1/triage",
          payload: { faultCategory: "WORKMANSHIP" },
        });
        expect(res.statusCode).toBe(403);
      });
    });
  });
  describe("Trade-in Routes", () => {
    describe("GET /api/trade-ins (projeção de dados pessoais e custo)", () => {
      it("OWNER vê dados pessoais do vendedor e preço de compra", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({ method: "GET", url: "/api/trade-ins" });
        expect(res.statusCode).toBe(200);
        const item = res.json().items[0];
        expect(item.sellerIdNumber).toBe("12345678");
        expect(item.sellerAddress).toBe("Rua X, 1");
        expect(item.purchasePrice).toBe(100);
      });

      it("TECHNICIAN não vê dados pessoais mas vê o preço de compra (parts:viewCost)", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({ method: "GET", url: "/api/trade-ins" });
        expect(res.statusCode).toBe(200);
        const item = res.json().items[0];
        expect(item.sellerIdNumber).toBeUndefined();
        expect(item.sellerAddress).toBeUndefined();
        expect(item.sellerIdType).toBeUndefined();
        expect(item.purchasePrice).toBe(100);
      });

      it("FRONT_DESK vê dados pessoais (conclui a compra) mas não o preço de compra", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({ method: "GET", url: "/api/trade-ins" });
        expect(res.statusCode).toBe(200);
        const item = res.json().items[0];
        expect(item.sellerIdNumber).toBe("12345678");
        expect(item.purchasePrice).toBeUndefined();
        expect(item.resalePrice).toBe(220);
      });
    });

    describe("GET /api/trade-ins/:id", () => {
      it("TECHNICIAN recebe a retoma sem dados pessoais do vendedor", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "GET",
          url: "/api/trade-ins/ti-1",
        });
        expect(res.statusCode).toBe(200);
        expect(res.json().sellerIdNumber).toBeUndefined();
        expect(res.json().sellerAddress).toBeUndefined();
      });
    });

    describe("GET /api/trade-ins/:id/declaration.pdf", () => {
      it("TECHNICIAN não descarrega a declaração (leva dados pessoais)", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "GET",
          url: "/api/trade-ins/ti-1/declaration.pdf",
        });
        expect(res.statusCode).toBe(403);
      });

      it("FRONT_DESK descarrega a declaração para impressão e assinatura", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({
          method: "GET",
          url: "/api/trade-ins/ti-1/declaration.pdf",
        });
        expect(res.statusCode).toBe(200);
      });

      it("OWNER descarrega a declaração", async () => {
        const app = buildApp("user-1", Role.OWNER);
        const res = await app.inject({
          method: "GET",
          url: "/api/trade-ins/ti-1/declaration.pdf",
        });
        expect(res.statusCode).toBe(200);
      });
    });

    describe("GET /api/trade-ins/:id/receipt", () => {
      it("TECHNICIAN não acede ao recibo (leva dados pessoais)", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "GET",
          url: "/api/trade-ins/ti-1/receipt",
        });
        expect(res.statusCode).toBe(403);
      });

      it("FRONT_DESK acede ao recibo", async () => {
        const app = buildApp("user-1", Role.FRONT_DESK);
        const res = await app.inject({
          method: "GET",
          url: "/api/trade-ins/ti-1/receipt",
        });
        expect(res.statusCode).toBe(200);
      });
    });

    describe("POST /api/trade-ins (create)", () => {
      it("TECHNICIAN não cria retomas", async () => {
        const app = buildApp("user-1", Role.TECHNICIAN);
        const res = await app.inject({
          method: "POST",
          payload: {},
          url: "/api/trade-ins",
        });
        expect(res.statusCode).toBe(403);
      });
    });
  });
});
