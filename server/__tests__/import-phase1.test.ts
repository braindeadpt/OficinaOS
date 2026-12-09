import { roles } from "@shared/permissions";
import { partImportRowSchema } from "@shared/schemas/data-io.schema";
import {
  isValidPortugueseNif,
  isValidSpanishTaxId,
} from "@shared/utils/tax-id";
import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dataIoRoutes } from "../routes/data-io.js";
import {
  previewParts,
  previewRepairs,
} from "../services/import-catalog.service.js";
import { processCustomerRows } from "../services/import-customers.service.js";
import { processJobRows } from "../services/import-jobs.service.js";
import { ImportLineageCollector } from "../services/import-lineage.js";
import {
  cancelPreview,
  claimPreview,
  clearPreviewSessions,
  discardPreview,
  failPreviewAudit,
  finishPreviewWrite,
  markPreviewReady,
  stagePreviewChunk,
} from "../services/import-preview-store.js";
import { withImportRowSavepoint } from "../services/import-transaction.js";

interface CustomerFixture {
  address: string | null;
  email: string | null;
  id: string;
  name: string;
  notes: string | null;
  phone: string;
  taxId: string | null;
}

function customer(overrides: Partial<CustomerFixture>): CustomerFixture {
  return {
    address: null,
    email: null,
    id: "c1",
    name: "Cliente Existente",
    notes: null,
    phone: "912345678",
    taxId: null,
    ...overrides,
  };
}

function importBatchDbMock() {
  return {
    importBatch: {
      create: vi.fn(async () => ({ id: "batch-1" })),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    importBatchRecord: {
      createMany: vi.fn(async (_args: { data: unknown[] }) => ({ count: 0 })),
    },
    partsCatalog: {
      aggregate: vi.fn(async () => ({
        _sum: { stockQuantity: 0 },
      })),
    },
  };
}

function customerDb(existing: CustomerFixture[] = [], countryCode = "PT") {
  let nextId = 1;
  const db = {
    ...importBatchDbMock(),
    $executeRawUnsafe: vi.fn(async (_sql: string) => 1),
    customer: {
      create: vi.fn(async (args: { data: Record<string, unknown> }) => ({
        id: `c-new-${nextId++}`,
        ...args.data,
      })),
      findMany: vi.fn(async () => existing.map((row) => ({ ...row }))),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    shopSettings: {
      findUnique: vi.fn(async () => ({ countryCode })),
    },
  };
  return {
    ...db,
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
  } as never;
}

function buildApiApp(prisma: unknown, userId = "u1") {
  const app = Fastify();
  app.decorate("auth", {
    api: {
      userHasPermission: ({
        body,
      }: {
        body: { role: keyof typeof roles; permissions: unknown };
      }) => {
        const role = roles[body.role];
        return Promise.resolve(
          role
            ? role.authorize(body.permissions as Record<string, string[]>)
            : { success: false }
        );
      },
    },
  } as never);
  app.decorate("prisma", prisma as never);
  app.addHook("onRequest", (req, _reply, done) => {
    (req as { user: unknown }).user = { id: userId, role: "OWNER" };
    (req as { locale: string }).locale = "en";
    done();
  });
  app.register(dataIoRoutes, { prefix: "/api" });
  return app;
}

beforeEach(() => {
  clearPreviewSessions();
});

const VALID_CUSTOMER = {
  address: "Rua Fictícia 1",
  email: "cliente@example.com",
  name: "Cliente Fictício",
  notes: "Nota fictícia",
  phone: "912 345 678",
  taxId: "123456789",
};

describe("tax id validation PT/ES", () => {
  it("accepts valid Portuguese NIFs", () => {
    expect(isValidPortugueseNif("123456789")).toBe(true);
    expect(isValidPortugueseNif("501442600")).toBe(true);
  });

  it("accepts valid Spanish NIF, NIE and CIF", () => {
    expect(isValidSpanishTaxId("12345678Z")).toBe(true);
    expect(isValidSpanishTaxId("X1234567L")).toBe(true);
    expect(isValidSpanishTaxId("A58818501")).toBe(true);
    expect(isValidSpanishTaxId("K1234567L")).toBe(true);
    expect(isValidSpanishTaxId("L1234567L")).toBe(true);
    expect(isValidSpanishTaxId("M1234567L")).toBe(true);
  });

  it("rejects invalid identifiers", () => {
    expect(isValidPortugueseNif("123456780")).toBe(false);
    expect(isValidPortugueseNif("000000000")).toBe(false);
    expect(isValidSpanishTaxId("12345678A")).toBe(false);
    expect(isValidSpanishTaxId("A5881850A")).toBe(false);
    expect(isValidSpanishTaxId("K1234567A")).toBe(false);
  });
});

describe("customer import", () => {
  it("creates a customer with E.164 phone, normalized NIF, address and notes", async () => {
    const db = customerDb();
    const result = await processCustomerRows(
      db,
      [VALID_CUSTOMER],
      "en",
      {},
      true
    );
    expect(result.created).toBe(1);
    const created = (
      db as never as {
        customer: { create: ReturnType<typeof vi.fn> };
      }
    ).customer.create.mock.calls[0]?.[0].data;
    expect(created).toMatchObject({
      address: "Rua Fictícia 1",
      notes: "Nota fictícia",
      phone: "+351912345678",
      taxId: "123456789",
    });
    expect(created).not.toHaveProperty("whatsappConsent");
  });

  it("refuses imported address and notes when the actor lacks personal-data permission", async () => {
    const db = customerDb();
    const result = await processCustomerRows(
      db,
      [VALID_CUSTOMER],
      "en",
      { canWriteCustomerPersonalData: false },
      true
    );
    expect(result.created).toBe(0);
    expect(result.rows[0]?.action).toBe("error");
    expect(result.rows[0]?.errors.map((error) => error.field)).toEqual([
      "address",
      "notes",
    ]);
    expect(
      (db as never as { customer: { create: ReturnType<typeof vi.fn> } })
        .customer.create
    ).not.toHaveBeenCalled();
  });

  it("preview validates without writing anything", async () => {
    const db = customerDb();
    const result = await processCustomerRows(
      db,
      [VALID_CUSTOMER],
      "en",
      {},
      false
    );
    expect(result.created).toBe(1);
    expect(
      (db as never as { customer: { create: ReturnType<typeof vi.fn> } })
        .customer.create
    ).not.toHaveBeenCalled();
    expect(
      (db as never as { customer: { updateMany: ReturnType<typeof vi.fn> } })
        .customer.updateMany
    ).not.toHaveBeenCalled();
  });

  it("ignore reuses an existing phone match without changing it", async () => {
    const db = customerDb([customer({})]);
    const collector = new ImportLineageCollector();
    const result = await processCustomerRows(
      db,
      [{ ...VALID_CUSTOMER, phone: "+351 912 345 678" }],
      "en",
      { duplicatePolicy: "ignore" },
      true,
      false,
      collector
    );
    expect(result.skipped).toBe(1);
    expect(collector.customersReused).toBe(1);
    expect(result.created).toBe(0);
    expect(
      (db as never as { customer: { updateMany: ReturnType<typeof vi.fn> } })
        .customer.updateMany
    ).not.toHaveBeenCalled();
  });

  it("update fills empty fields but does not overwrite the name by default", async () => {
    const existing = customer({});
    const db = customerDb([existing]);
    const result = await processCustomerRows(
      db,
      [VALID_CUSTOMER],
      "en",
      { duplicatePolicy: "update" },
      true
    );
    expect(result.updated).toBe(1);
    const patch = (
      db as never as {
        customer: { updateMany: ReturnType<typeof vi.fn> };
      }
    ).customer.updateMany.mock.calls[0]?.[0].data;
    expect(patch).toMatchObject({
      address: "Rua Fictícia 1",
      email: "cliente@example.com",
      notes: "Nota fictícia",
      taxId: "123456789",
    });
    expect(patch).not.toHaveProperty("name");
  });

  it("a concurrent fill of a blank customer field makes the row an error", async () => {
    const db = customerDb([customer({})]);
    (
      db as never as {
        customer: { updateMany: ReturnType<typeof vi.fn> };
      }
    ).customer.updateMany.mockResolvedValue({ count: 0 });
    const result = await processCustomerRows(
      db,
      [VALID_CUSTOMER],
      "en",
      { duplicatePolicy: "update" },
      true
    );
    expect(result.updated).toBe(0);
    expect(result.errors).toHaveLength(1);
    const where = (
      db as never as {
        customer: { updateMany: ReturnType<typeof vi.fn> };
      }
    ).customer.updateMany.mock.calls[0]?.[0].where;
    expect(where.AND).toEqual(
      expect.arrayContaining([
        { email: null },
        { taxId: null },
        { address: null },
        { notes: null },
      ])
    );
  });

  it("update overwrites only the fields explicitly marked", async () => {
    const db = customerDb([customer({ email: "old@example.com" })]);
    await processCustomerRows(
      db,
      [{ ...VALID_CUSTOMER, email: "new@example.com", name: "Nome Novo" }],
      "en",
      { duplicatePolicy: "update", overwriteFields: ["name"] },
      true
    );
    const patch = (
      db as never as {
        customer: { updateMany: ReturnType<typeof vi.fn> };
      }
    ).customer.updateMany.mock.calls[0]?.[0].data;
    expect(patch).toMatchObject({ name: "Nome Novo" });
    expect(patch).not.toHaveProperty("email");
  });

  it("same phone with a different NIF always goes to review", async () => {
    const db = customerDb([customer({ taxId: "501442600" })]);
    const result = await processCustomerRows(
      db,
      [VALID_CUSTOMER],
      "en",
      { duplicatePolicy: "update" },
      true
    );
    expect(result.review).toBe(1);
    expect(result.updated).toBe(0);
    expect(result.rows[0]?.reason).toBe("import_review_phone_taxid");
  });

  it("email-only matches with a different phone always go to review", async () => {
    const db = customerDb([
      customer({
        email: "cliente@example.com",
        phone: "933333333",
      }),
    ]);
    const result = await processCustomerRows(
      db,
      [VALID_CUSTOMER],
      "en",
      { duplicatePolicy: "ignore" },
      true
    );
    expect(result.review).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.rows[0]?.reason).toBe("import_review_email_phone");
    expect(
      (db as never as { customer: { create: ReturnType<typeof vi.fn> } })
        .customer.create
    ).not.toHaveBeenCalled();
  });

  it("normalizes Spanish phones with the shop dial code", async () => {
    const db = customerDb(
      [customer({ phone: "612345678", taxId: "12345678Z" })],
      "ES"
    );
    const result = await processCustomerRows(
      db,
      [
        {
          ...VALID_CUSTOMER,
          phone: "+34 612 345 678",
          taxId: "12345678Z",
        },
      ],
      "en",
      { duplicatePolicy: "update" },
      true
    );
    expect(result.updated).toBe(1);
    expect(result.created).toBe(0);
  });

  it("an invalid NIF/NIE/CIF is a row error", async () => {
    const db = customerDb();
    const result = await processCustomerRows(
      db,
      [{ ...VALID_CUSTOMER, taxId: "12345678A" }],
      "en",
      {},
      true
    );
    expect(result.created).toBe(0);
    expect(result.errors[0]?.field).toBe("taxId");
  });

  it("detects duplicates across chunks because rows are validated together", async () => {
    const db = customerDb();
    const same = { ...VALID_CUSTOMER };
    const result = await processCustomerRows(
      db,
      [same, { ...same, name: "Segundo Nome" }],
      "en",
      { duplicatePolicy: "ignore" },
      false
    );
    expect(result.created).toBe(1);
    expect(result.skipped).toBe(1);
  });
});

describe("catalogue previews", () => {
  it("rounds imported catalogue prices like DECIMAL(10,2)", () => {
    expect(partImportRowSchema.parse({ name: "A", price: 20.001 }).price).toBe(
      20
    );
    expect(partImportRowSchema.parse({ name: "A", price: 2.675 }).price).toBe(
      2.68
    );
  });

  it("parts preview counts valid, duplicate and invalid rows without writes", async () => {
    const db = {
      partsCatalog: {
        create: vi.fn(async () => ({})),
        findMany: vi.fn(async () => []),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
    } as never;
    const result = await previewParts(
      db,
      [
        { name: "Ecrã compatível", price: 12.5 },
        { name: " ecrã compatível ", stock: 2 },
        { name: "Bateria", price: "abc" },
      ],
      "en"
    );
    expect(result.created).toBe(1);
    expect(result.updated).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(
      (db as unknown as { partsCatalog: { create: ReturnType<typeof vi.fn> } })
        .partsCatalog.create
    ).not.toHaveBeenCalled();
    expect(
      (db as unknown as { partsCatalog: { update: ReturnType<typeof vi.fn> } })
        .partsCatalog.update
    ).not.toHaveBeenCalled();
  });

  it("repairs preview counts valid, duplicate and invalid rows without writes", async () => {
    const db = {
      repairCatalog: {
        create: vi.fn(async () => ({})),
        findMany: vi.fn(async () => []),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
    } as never;
    const result = await previewRepairs(
      db,
      [
        { name: "Troca de ecrã", price: 39.9 },
        { name: "troca de ecrã", warrantyDays: 365 },
        { name: "", price: 10 },
      ],
      "en"
    );
    expect(result.created).toBe(1);
    expect(result.updated).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(
      (db as unknown as { repairCatalog: { create: ReturnType<typeof vi.fn> } })
        .repairCatalog.create
    ).not.toHaveBeenCalled();
    expect(
      (db as unknown as { repairCatalog: { update: ReturnType<typeof vi.fn> } })
        .repairCatalog.update
    ).not.toHaveBeenCalled();
  });

  it("parts decision fingerprint changes when the resolved supplier changes", async () => {
    const supplierFindMany = vi
      .fn()
      .mockResolvedValueOnce([{ id: "s1" }])
      .mockResolvedValueOnce([{ id: "s1" }, { id: "s2" }]);
    const makeDb = () =>
      ({
        partsCatalog: { findMany: vi.fn(async () => []) },
        supplier: { findMany: supplierFindMany },
      }) as never;
    const row = { name: "Screen", supplier: "Fornecedor Fictício" };
    const before = await previewParts(makeDb(), [row], "en");
    const after = await previewParts(makeDb(), [row], "en");
    expect(before.rows[0]?.action).toBe("create");
    expect(after.rows[0]?.action).toBe("create");
    expect(before.rows[0]?.targetId).toBeTruthy();
    expect(after.rows[0]?.targetId).toBeTruthy();
    expect(before.rows[0]?.targetId).not.toBe(after.rows[0]?.targetId);
  });

  it("parts preview skips an exact reimport instead of counting a fake update", async () => {
    const db = {
      partsCatalog: {
        findMany: vi.fn(async () => [
          {
            id: "p1",
            name: "Screen",
            category: "SCREEN",
            defaultPrice: 10,
            stockQuantity: 10,
            reorderLevel: 2,
            supplier: null,
            supplierId: null,
            isActive: true,
          },
        ]),
      },
      supplier: { findMany: vi.fn(async () => []) },
    } as never;
    const result = await previewParts(
      db,
      [{ name: "Screen", price: 10, stock: 10, reorderLevel: 2, active: true }],
      "en"
    );
    expect(result.updated).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.rows[0]?.reason).toBe("import_skip_no_changes");
  });

  it("repairs preview skips an exact reimport instead of counting a fake update", async () => {
    const db = {
      repairCatalog: {
        findMany: vi.fn(async () => [
          {
            id: "r1",
            name: "Screen replacement",
            category: "HARDWARE",
            defaultPrice: 39.9,
            warrantyDays: 365,
            isActive: true,
          },
        ]),
      },
    } as never;
    const result = await previewRepairs(
      db,
      [
        {
          name: "Screen replacement",
          price: 39.9,
          warrantyDays: 365,
          active: true,
        },
      ],
      "en"
    );
    expect(result.updated).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.rows[0]?.reason).toBe("import_skip_no_changes");
  });

  it("parts preview applies repeated-name updates before judging the next row", async () => {
    const db = {
      partsCatalog: {
        findMany: vi.fn(async () => [
          {
            id: "p1",
            name: "Screen",
            category: "SCREEN",
            defaultPrice: 10,
            stockQuantity: 5,
            reorderLevel: 2,
            supplier: null,
            supplierId: null,
            isActive: true,
          },
        ]),
      },
      supplier: { findMany: vi.fn(async () => []) },
    } as never;
    const result = await previewParts(
      db,
      [
        { name: "Screen", price: 20, stock: 7 },
        { name: "Screen", price: 10, stock: 5 },
      ],
      "en"
    );
    expect(result.updated).toBe(2);
    expect(result.skipped).toBe(0);
    expect(result.rows.map((row) => row.action)).toEqual(["update", "update"]);
  });

  it("repairs preview applies repeated-name updates before judging the next row", async () => {
    const db = {
      repairCatalog: {
        findMany: vi.fn(async () => [
          {
            id: "r1",
            name: "Screen replacement",
            category: "HARDWARE",
            defaultPrice: 10,
            warrantyDays: 365,
            isActive: true,
          },
        ]),
      },
    } as never;
    const result = await previewRepairs(
      db,
      [
        { name: "Screen replacement", price: 20 },
        { name: "Screen replacement", price: 10 },
      ],
      "en"
    );
    expect(result.updated).toBe(2);
    expect(result.skipped).toBe(0);
    expect(result.rows.map((row) => row.action)).toEqual(["update", "update"]);
  });

  it("parts preview rounds repeated fractional prices to persisted precision", async () => {
    const db = {
      partsCatalog: {
        findMany: vi.fn(async () => [
          {
            id: "p1",
            name: "Screen",
            category: "SCREEN",
            defaultPrice: 10,
            stockQuantity: 5,
            reorderLevel: 2,
            supplier: null,
            supplierId: null,
            isActive: true,
          },
        ]),
      },
      supplier: { findMany: vi.fn(async () => []) },
    } as never;
    const result = await previewParts(
      db,
      [
        { name: "Screen", price: 20.001 },
        { name: "Screen", price: 20.001 },
      ],
      "en"
    );
    expect(result.rows.map((row) => row.action)).toEqual(["update", "skip"]);
  });

  it("repairs preview rounds repeated fractional prices to persisted precision", async () => {
    const db = {
      repairCatalog: {
        findMany: vi.fn(async () => [
          {
            id: "r1",
            name: "Screen replacement",
            category: "HARDWARE",
            defaultPrice: 10,
            warrantyDays: 365,
            isActive: true,
          },
        ]),
      },
    } as never;
    const result = await previewRepairs(
      db,
      [
        { name: "Screen replacement", price: 20.001 },
        { name: "Screen replacement", price: 20.001 },
      ],
      "en"
    );
    expect(result.rows.map((row) => row.action)).toEqual(["update", "skip"]);
  });
});

function jobDb(existing: CustomerFixture[] = []) {
  const tx = {
    $queryRaw: vi.fn((query: TemplateStringsArray | string) => {
      const text = Array.isArray(query) ? query.join(" ") : String(query);
      return Promise.resolve(
        text.includes("job_counters") ? [{ lastSeq: 1 }] : []
      );
    }),
    auditLog: { create: vi.fn(async () => ({})) },
    brand: {
      create: vi.fn(async () => ({ id: "b-new" })),
      findFirst: vi.fn(async () => ({ id: "b1", name: "apple" })),
    },
    customer: {
      create: vi.fn(async (args: { data: Record<string, unknown> }) => ({
        id: "c-new",
        ...args.data,
      })),
      findUniqueOrThrow: vi.fn(
        async ({ where }: { where: { id: string } }) => ({ id: where.id })
      ),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    device: {
      findUnique: vi.fn(async () => ({
        brandId: "b1",
        category: null,
        id: "d1",
        model: "Modelo Fictício",
      })),
      upsert: vi.fn(async () => ({
        brandId: "b1",
        category: null,
        id: "d1",
        model: "Modelo Fictício",
      })),
    },
    job: {
      create: vi.fn(async (args: { data: Record<string, unknown> }) => ({
        id: "j-new",
        ...args.data,
      })),
    },
    shopSettings: {
      findUnique: vi.fn(async () => ({ countryCode: "PT" })),
    },
  };
  const db = {
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(tx)),
    customer: {
      ...tx.customer,
      findMany: vi.fn(async () => existing.map((row) => ({ ...row }))),
    },
    job: { findMany: vi.fn(async () => []) },
    shopSettings: tx.shopSettings,
  };
  return { db: db as never, tx };
}

const VALID_JOB = {
  customerName: "Cliente Fictício",
  customerPhone: "912345678",
  deviceModel: "Modelo Fictício",
  problem: "Ecrã partido",
};

describe("job import open/history split", () => {
  it("an open repair without a status is a row error", async () => {
    const { db, tx } = jobDb();
    const result = await processJobRows(
      db,
      [VALID_JOB],
      "jobs-open",
      "en",
      {},
      true,
      "u1"
    );
    expect(result.created).toBe(0);
    expect(result.errors[0]?.field).toBe("status");
    expect(tx.job.create).not.toHaveBeenCalled();
  });

  it("a terminal status is not accepted as an open repair", async () => {
    const { db } = jobDb();
    const result = await processJobRows(
      db,
      [{ ...VALID_JOB, status: "DELIVERED" }],
      "jobs-open",
      "en",
      {},
      false,
      "u1"
    );
    expect(result.errors[0]?.field).toBe("status");
  });

  it("history without a status needs the explicit delivered confirmation", async () => {
    const { db } = jobDb();
    const result = await processJobRows(
      db,
      [VALID_JOB],
      "jobs-history",
      "en",
      {},
      false,
      "u1"
    );
    expect(result.errors[0]?.field).toBe("status");
  });

  it("delivery before intake is a row error", async () => {
    const { db } = jobDb();
    const result = await processJobRows(
      db,
      [
        {
          ...VALID_JOB,
          createdAt: "2025-12-10",
          deliveredAt: "2025-12-01",
          status: "DELIVERED",
        },
      ],
      "jobs-history",
      "en",
      { historyDelivered: true },
      false,
      "u1"
    );
    expect(result.errors[0]?.field).toBe("deliveredAt");
  });

  it("previewing a valid open repair writes neither customer nor job", async () => {
    const { db, tx } = jobDb();
    const result = await processJobRows(
      db,
      [{ ...VALID_JOB, status: "INTAKE" }],
      "jobs-open",
      "en",
      {},
      false,
      "u1"
    );
    expect(result.created).toBe(1);
    expect(
      (db as unknown as { $transaction: ReturnType<typeof vi.fn> }).$transaction
    ).not.toHaveBeenCalled();
    expect(tx.job.create).not.toHaveBeenCalled();
    expect(tx.customer.create).not.toHaveBeenCalled();
  });

  it("a valid open repair imports with its explicit status", async () => {
    const { db, tx } = jobDb();
    const result = await processJobRows(
      db,
      [{ ...VALID_JOB, status: "INTAKE" }],
      "jobs-open",
      "en",
      {},
      true,
      "u1"
    );
    expect(result.created).toBe(1);
    expect(tx.job.create.mock.calls[0]?.[0].data.status).toBe("INTAKE");
  });

  it("liga marcas e dispositivos criados como efeito da reparação ao lote", async () => {
    const { db, tx } = jobDb();
    tx.brand.findFirst.mockResolvedValue(null as never);
    tx.brand.create = vi.fn(async (args: { data: { name: string } }) => ({
      id: "b-new",
      name: args.data.name,
    })) as never;
    tx.device.findUnique.mockResolvedValue(null as never);
    tx.device.upsert = vi.fn(async (args: { create: { model: string } }) => ({
      brandId: "b-new",
      category: null,
      id: "d-new",
      model: args.create.model,
    })) as never;
    const collector = new ImportLineageCollector();
    const result = await processJobRows(
      db,
      [{ ...VALID_JOB, status: "INTAKE" }],
      "jobs-open",
      "en",
      {},
      true,
      "u1",
      false,
      collector
    );
    expect(result.created).toBe(1);
    expect(collector.records.map((record) => record.entity)).toEqual([
      "brand",
      "device",
      "customer",
      "job",
    ]);
    expect(collector.records.map((record) => record.sequence)).toEqual([
      1, 2, 3, 4,
    ]);
  });

  it("a reviewed row does not reserve its jobCode for later rows", async () => {
    const { db, tx } = jobDb([
      customer({ id: "c1", phone: "912345678" }),
      customer({ id: "c2", phone: "912345678" }),
    ]);
    const result = await processJobRows(
      db,
      [
        { ...VALID_JOB, jobCode: "J-1", status: "INTAKE" },
        {
          ...VALID_JOB,
          customerPhone: "913456789",
          jobCode: "J-1",
          status: "INTAKE",
        },
      ],
      "jobs-open",
      "en",
      {},
      true,
      "u1"
    );
    expect(result.review).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.created).toBe(1);
    expect(tx.job.create).toHaveBeenCalledTimes(1);
  });

  it("a tax-id customer match with a different phone sends the repair to review", async () => {
    const { db, tx } = jobDb([
      customer({
        id: "c-tax",
        phone: "+351911111111",
        taxId: "123456789",
      }),
    ]);
    const result = await processJobRows(
      db,
      [
        {
          ...VALID_JOB,
          customerPhone: "922222222",
          customerTaxId: "123456789",
          status: "INTAKE",
        },
      ],
      "jobs-open",
      "en",
      { duplicatePolicy: "ignore" },
      true,
      "u1"
    );
    expect(result.review).toBe(1);
    expect(result.created).toBe(0);
    expect(result.rows[0]?.reason).toBe("import_review_tracking_phone");
    expect(tx.customer.create).not.toHaveBeenCalled();
    expect(tx.job.create).not.toHaveBeenCalled();
  });

  it("an email-only customer match with a different phone sends the repair to review", async () => {
    const { db, tx } = jobDb([
      customer({
        email: "cliente@example.com",
        id: "c-email",
        phone: "+351911111111",
      }),
    ]);
    const result = await processJobRows(
      db,
      [
        {
          ...VALID_JOB,
          customerEmail: "cliente@example.com",
          customerPhone: "922222222",
          status: "INTAKE",
        },
      ],
      "jobs-open",
      "en",
      { duplicatePolicy: "ignore" },
      true,
      "u1"
    );
    expect(result.review).toBe(1);
    expect(result.created).toBe(0);
    expect(result.rows[0]?.reason).toBe("import_review_email_phone");
    expect(tx.job.create).not.toHaveBeenCalled();
  });

  it("the job decision fingerprint changes when the linked customer mutation changes", async () => {
    const row = {
      ...VALID_JOB,
      customerEmail: "cliente@example.com",
      status: "INTAKE",
    };
    const options = { duplicatePolicy: "update" as const };
    const before = await processJobRows(
      jobDb([customer({ email: null, id: "c1", phone: "912345678" })]).db,
      [row],
      "jobs-open",
      "en",
      options,
      false,
      "u1"
    );
    const after = await processJobRows(
      jobDb([
        customer({
          email: "cliente@example.com",
          id: "c1",
          phone: "912345678",
        }),
      ]).db,
      [row],
      "jobs-open",
      "en",
      options,
      false,
      "u1"
    );
    expect(before.rows[0]?.action).toBe("create");
    expect(after.rows[0]?.action).toBe("create");
    expect(before.rows[0]?.targetId).toBeTruthy();
    expect(after.rows[0]?.targetId).toBeTruthy();
    expect(before.rows[0]?.targetId).not.toBe(after.rows[0]?.targetId);
  });

  it("an invalid customerTaxId in a repair row is a row error", async () => {
    const { db, tx } = jobDb();
    const result = await processJobRows(
      db,
      [
        {
          ...VALID_JOB,
          customerTaxId: "123456780",
          status: "INTAKE",
        },
      ],
      "jobs-open",
      "en",
      {},
      false,
      "u1"
    );
    expect(result.created).toBe(0);
    expect(result.errors[0]?.field).toBe("customerTaxId");
    expect(tx.job.create).not.toHaveBeenCalled();
  });

  it("an open repair with an existing jobCode is skipped as a duplicate", async () => {
    const { db, tx } = jobDb();
    (
      db as unknown as { job: { findMany: ReturnType<typeof vi.fn> } }
    ).job.findMany.mockResolvedValue([{ externalRef: null, jobCode: "J-1" }]);
    const result = await processJobRows(
      db,
      [{ ...VALID_JOB, jobCode: "J-1", status: "INTAKE" }],
      "jobs-open",
      "en",
      {},
      true,
      "u1"
    );
    expect(result.skipped).toBe(1);
    expect(result.created).toBe(0);
    expect(tx.job.create).not.toHaveBeenCalled();
  });
});

describe("preview session store", () => {
  it("claims a ready preview atomically and rejects concurrent confirmations", () => {
    const input = {
      chunkIndex: 0,
      entity: "customers" as const,
      options: {},
      previewId: "preview-atomic-1",
      rows: [VALID_CUSTOMER],
      totalChunks: 1,
    };
    const staged = stagePreviewChunk(input);
    expect(staged.complete).toBe(true);
    if (!staged.complete) {
      throw new Error("preview setup failed");
    }
    expect(() =>
      claimPreview(input.previewId, "customers", staged.generation)
    ).toThrow();
    markPreviewReady(input.previewId, "customers", staged.generation, "fp");
    expect(() =>
      claimPreview(input.previewId, "customers", "wrong-token")
    ).toThrow();
    expect(
      claimPreview(input.previewId, "customers", staged.generation).status
    ).toBe("ready");
    expect(() =>
      claimPreview(input.previewId, "customers", staged.generation)
    ).toThrow();
  });

  it("rejects mismatched physical lines before claiming the preview", () => {
    const input = {
      chunkIndex: 0,
      entity: "customers" as const,
      options: {},
      previewId: "preview-lines-1",
      rows: [VALID_CUSTOMER],
      totalChunks: 1,
    };
    const staged = stagePreviewChunk(input);
    expect(staged.complete).toBe(true);
    if (!staged.complete) {
      throw new Error("preview setup failed");
    }
    markPreviewReady(input.previewId, "customers", staged.generation, "fp");
    expect(() =>
      claimPreview(input.previewId, "customers", staged.generation, 0)
    ).toThrow();
    expect(
      claimPreview(input.previewId, "customers", staged.generation, 1).status
    ).toBe("ready");
  });

  it("cancellation releases an abandoned preview for a new upload", () => {
    const input = {
      chunkIndex: 0,
      entity: "customers" as const,
      options: {},
      previewId: "preview-cancel-1",
      rows: [VALID_CUSTOMER],
      totalChunks: 1,
    };
    expect(stagePreviewChunk(input).complete).toBe(true);
    cancelPreview(input.previewId, "customers");
    expect(() => claimPreview(input.previewId, "customers", "token")).toThrow();
  });

  it("a stale validation generation cannot mark or discard its replacement", () => {
    const input = {
      chunkIndex: 0,
      entity: "customers" as const,
      options: {},
      previewId: "preview-generation-1",
      rows: [VALID_CUSTOMER],
      totalChunks: 1,
    };
    const first = stagePreviewChunk(input);
    expect(first.complete).toBe(true);
    cancelPreview(input.previewId, "customers");
    const replacement = stagePreviewChunk(input);
    expect(replacement.complete).toBe(true);
    if (!(first.complete && replacement.complete)) {
      throw new Error("preview setup failed");
    }
    expect(replacement.generation).not.toBe(first.generation);
    expect(() =>
      markPreviewReady(input.previewId, "customers", first.generation, "fp")
    ).toThrow();
    discardPreview(input.previewId, first.generation);
    markPreviewReady(
      input.previewId,
      "customers",
      replacement.generation,
      "fp"
    );
    expect(
      claimPreview(input.previewId, "customers", replacement.generation).status
    ).toBe("ready");
  });

  it("failed audits keep a bounded retry window and do not consume upload slots", () => {
    vi.useFakeTimers();
    try {
      const summary = {
        created: 1,
        errors: [],
        review: 0,
        skipped: 0,
        updated: 0,
      };
      const generations = new Map<string, string>();
      for (let index = 0; index < 5; index += 1) {
        const input = {
          chunkIndex: 0,
          entity: "customers" as const,
          options: {},
          previewId: `preview-audit-${index}`,
          rows: [VALID_CUSTOMER],
          totalChunks: 1,
        };
        const staged = stagePreviewChunk(input);
        if (!staged.complete) {
          throw new Error("preview setup failed");
        }
        generations.set(input.previewId, staged.generation);
        markPreviewReady(input.previewId, "customers", staged.generation, "fp");
        claimPreview(input.previewId, "customers", staged.generation);
        finishPreviewWrite(input.previewId, summary, "u1");
        failPreviewAudit(input.previewId);
      }
      const sixth = stagePreviewChunk({
        chunkIndex: 0,
        entity: "customers",
        options: {},
        previewId: "preview-after-audit-slots",
        rows: [VALID_CUSTOMER],
        totalChunks: 1,
      });
      expect(sixth.complete).toBe(true);

      vi.setSystemTime(Date.now() + 29 * 60 * 1000);
      const generation = generations.get("preview-audit-0") ?? "";
      expect(
        claimPreview("preview-audit-0", "customers", generation).status
      ).toBe("audit");
      failPreviewAudit("preview-audit-0");
      vi.setSystemTime(Date.now() + 31 * 60 * 1000);
      stagePreviewChunk({
        chunkIndex: 0,
        entity: "customers",
        options: {},
        previewId: "preview-cleanup-trigger",
        rows: [VALID_CUSTOMER],
        totalChunks: 1,
      });
      try {
        claimPreview("preview-audit-0", "customers", generation);
        throw new Error("expected the pending audit to expire");
      } catch (error) {
        expect((error as { code?: string }).code).toBe("NOT_FOUND");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("expiry cleanup does not remove a running confirmation", () => {
    vi.useFakeTimers();
    try {
      const input = {
        chunkIndex: 0,
        entity: "customers" as const,
        options: {},
        previewId: "preview-running-1",
        rows: [VALID_CUSTOMER],
        totalChunks: 1,
      };
      const staged = stagePreviewChunk(input);
      if (!staged.complete) {
        throw new Error("preview setup failed");
      }
      markPreviewReady(input.previewId, "customers", staged.generation, "fp");
      expect(
        claimPreview(input.previewId, "customers", staged.generation).status
      ).toBe("ready");
      vi.setSystemTime(Date.now() + 31 * 60 * 1000);
      stagePreviewChunk({
        ...input,
        chunkIndex: 0,
        previewId: "preview-other-1",
      });
      try {
        claimPreview(input.previewId, "customers", staged.generation);
        throw new Error("expected a conflict");
      } catch (error) {
        expect((error as { code?: string }).code).toBe("CONFLICT");
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("import row savepoints", () => {
  it("transaction conflicts abort a reviewed batch as stale instead of becoming row errors", async () => {
    const db = customerDb() as never as Record<string, unknown> & {
      customer: { create: ReturnType<typeof vi.fn> };
    };
    const conflict = Object.assign(new Error("serialization"), {
      code: "P2034",
    });
    db.customer.create.mockRejectedValueOnce(conflict);
    await expect(
      processCustomerRows(
        db as never,
        [
          VALID_CUSTOMER,
          { ...VALID_CUSTOMER, name: "Cliente Dependente", phone: "913456789" },
        ],
        "en",
        { duplicatePolicy: "ignore" },
        true,
        true
      )
    ).rejects.toMatchObject({ code: "IMPORT_PREVIEW_STALE" });
    expect(db.customer.create).toHaveBeenCalledTimes(1);
  });

  it("write failures identify the row that requires correction in a reviewed batch", async () => {
    const db = customerDb() as never as Record<string, unknown> & {
      customer: { create: ReturnType<typeof vi.fn> };
    };
    db.customer.create.mockRejectedValueOnce(new Error("write failed"));
    await expect(
      processCustomerRows(db as never, [VALID_CUSTOMER], "en", {}, true, true)
    ).rejects.toMatchObject({
      code: "IMPORT_WRITE_FAILED",
      details: { row: 2 },
    });
  });

  it("direct imports keep conflicts on the failed row and preserve successful rows", async () => {
    const db = customerDb() as never as Record<string, unknown> & {
      customer: { create: ReturnType<typeof vi.fn> };
    };
    const conflict = Object.assign(new Error("serialization"), {
      code: "P2034",
    });
    db.customer.create
      .mockResolvedValueOnce({ id: "c-first", ...VALID_CUSTOMER })
      .mockRejectedValueOnce(conflict);
    const result = await processCustomerRows(
      db as never,
      [VALID_CUSTOMER, { name: "Cliente Independente", phone: "913456789" }],
      "en",
      {},
      true,
      false
    );
    expect(result.created).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.rows[0]?.action).toBe("create");
    expect(result.rows[1]?.action).toBe("error");
    expect(db.customer.create).toHaveBeenCalledTimes(2);
  });

  it("rolls back and releases the row boundary after a row-local failure", async () => {
    const executeRawUnsafe = vi.fn(async (_sql: string) => 1);
    await expect(
      withImportRowSavepoint(
        { $executeRawUnsafe: executeRawUnsafe } as never,
        2,
        () => Promise.reject(new Error("row write failed"))
      )
    ).rejects.toThrow("row write failed");
    expect(executeRawUnsafe.mock.calls.map((call) => call[0])).toEqual([
      "SAVEPOINT import_row_2",
      "ROLLBACK TO SAVEPOINT import_row_2",
      "RELEASE SAVEPOINT import_row_2",
    ]);
  });
});

describe("two-phase preview API", () => {
  it("stages chunks, previews cross-chunk duplicates without writes, then confirms once", async () => {
    const db = customerDb() as never as Record<string, unknown> & {
      $executeRawUnsafe: ReturnType<typeof vi.fn>;
      $transaction: ReturnType<typeof vi.fn>;
      customer: {
        create: ReturnType<typeof vi.fn>;
        update: ReturnType<typeof vi.fn>;
      };
    };
    (db as { auditLog?: unknown }).auditLog = {
      create: vi.fn(async () => ({})),
    };
    const app = buildApiApp(db);
    const previewId = "preview-test-0001";
    const options = { duplicatePolicy: "ignore" };
    const first = await app.inject({
      method: "POST",
      url: "/api/import/customers/preview",
      payload: {
        chunkIndex: 0,
        options,
        previewId,
        rows: [VALID_CUSTOMER],
        totalChunks: 2,
      },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().complete).toBe(false);

    const second = await app.inject({
      method: "POST",
      url: "/api/import/customers/preview",
      payload: {
        chunkIndex: 1,
        options,
        previewId,
        rows: [{ ...VALID_CUSTOMER, name: "Duplicado" }],
        totalChunks: 2,
      },
    });
    expect(second.statusCode).toBe(200);
    const preview = second.json();
    expect(preview.complete).toBe(true);
    expect(preview.result.created).toBe(1);
    expect(preview.result.skipped).toBe(1);
    expect(db.customer.create).not.toHaveBeenCalled();
    expect(db.customer.update).not.toHaveBeenCalled();

    const replaceAfterReview = await app.inject({
      method: "POST",
      url: "/api/import/customers/preview",
      payload: {
        chunkIndex: 0,
        options,
        previewId,
        rows: [{ ...VALID_CUSTOMER, name: "Substituído" }],
        totalChunks: 2,
      },
    });
    expect(replaceAfterReview.statusCode).toBe(409);

    const confirm = await app.inject({
      method: "POST",
      url: "/api/import/customers",
      payload: { previewId, previewToken: preview.previewToken },
    });
    expect(confirm.statusCode).toBe(200);
    expect(confirm.json().created).toBe(1);
    expect(confirm.json().skipped).toBe(1);
    expect(db.customer.create).toHaveBeenCalledTimes(1);
    expect(db.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ isolationLevel: "Serializable" })
    );
    expect(db.$executeRawUnsafe.mock.calls.map((call) => call[0])).toEqual([
      "SAVEPOINT import_row_2",
      "RELEASE SAVEPOINT import_row_2",
    ]);

    const repeated = await app.inject({
      method: "POST",
      url: "/api/import/customers",
      payload: { previewId, previewToken: preview.previewToken },
    });
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json().created).toBe(1);
    expect(repeated.json().skipped).toBe(1);
    expect(db.customer.create).toHaveBeenCalledTimes(1);

    const cancelled = await app.inject({
      method: "DELETE",
      url: `/api/import/customers/preview/${previewId}`,
    });
    expect(cancelled.statusCode).toBe(200);
    const afterCancel = await app.inject({
      method: "POST",
      url: "/api/import/customers",
      payload: { previewId, previewToken: preview.previewToken },
    });
    expect(afterCancel.statusCode).toBe(404);
  });

  it("refuses confirmation when the recalculated decisions no longer match the preview", async () => {
    const db = customerDb() as never as Record<string, unknown> & {
      customer: {
        create: ReturnType<typeof vi.fn>;
        findMany: ReturnType<typeof vi.fn>;
      };
    };
    db.auditLog = { create: vi.fn(async () => ({})) };
    const app = buildApiApp(db);
    const previewId = "preview-drift-1";
    const options = { duplicatePolicy: "ignore" };
    const preview = await app.inject({
      method: "POST",
      url: "/api/import/customers/preview",
      payload: {
        chunkIndex: 0,
        options,
        previewId,
        rows: [VALID_CUSTOMER],
        totalChunks: 1,
      },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().result.created).toBe(1);

    db.customer.findMany.mockResolvedValue([
      customer({ email: "cliente@example.com" }),
    ]);
    const confirm = await app.inject({
      method: "POST",
      url: "/api/import/customers",
      payload: {
        previewId,
        previewToken: preview.json().previewToken,
      },
    });
    expect(confirm.statusCode).toBe(409);
    expect(db.customer.create).not.toHaveBeenCalled();

    const retry = await app.inject({
      method: "POST",
      url: "/api/import/customers",
      payload: {
        previewId,
        previewToken: preview.json().previewToken,
      },
    });
    expect(retry.statusCode).toBe(404);
  });

  it("refuses confirmation when the destination changes but the row decision does not", async () => {
    const db = customerDb([
      customer({ id: "customer-a", phone: "912345678" }),
    ]) as never as Record<string, unknown> & {
      customer: {
        create: ReturnType<typeof vi.fn>;
        findMany: ReturnType<typeof vi.fn>;
      };
    };
    db.auditLog = { create: vi.fn(async () => ({})) };
    const app = buildApiApp(db);
    const previewId = "preview-target-drift";
    const options = { duplicatePolicy: "ignore" };
    const preview = await app.inject({
      method: "POST",
      url: "/api/import/customers/preview",
      payload: {
        chunkIndex: 0,
        options,
        previewId,
        rows: [VALID_CUSTOMER],
        totalChunks: 1,
      },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().result.skipped).toBe(1);

    db.customer.findMany.mockResolvedValue([
      customer({ id: "customer-b", phone: "912345678" }),
    ]);
    const confirm = await app.inject({
      method: "POST",
      url: "/api/import/customers",
      payload: {
        previewId,
        previewToken: preview.json().previewToken,
      },
    });
    expect(confirm.statusCode).toBe(409);
    expect(db.customer.create).not.toHaveBeenCalled();
  });

  it("maps serializable write conflicts to a stale-preview response", async () => {
    const db = customerDb() as never as Record<string, unknown> & {
      $transaction: ReturnType<typeof vi.fn>;
    };
    db.auditLog = { create: vi.fn(async () => ({})) };
    db.$transaction.mockRejectedValue(
      Object.assign(new Error("serialization conflict"), { code: "P2034" })
    );
    const app = buildApiApp(db);
    const previewId = "preview-serialization-conflict";
    const preview = await app.inject({
      method: "POST",
      url: "/api/import/customers/preview",
      payload: {
        chunkIndex: 0,
        options: {},
        previewId,
        rows: [VALID_CUSTOMER],
        totalChunks: 1,
      },
    });
    expect(preview.statusCode).toBe(200);

    const confirm = await app.inject({
      method: "POST",
      url: "/api/import/customers",
      payload: {
        previewId,
        previewToken: preview.json().previewToken,
      },
    });
    expect(confirm.statusCode).toBe(409);
    expect(confirm.json().code).toBe("IMPORT_PREVIEW_STALE");
  });

  it("confirms catalogue previews inside the same serializable transaction", async () => {
    const db = {
      ...importBatchDbMock(),
      $executeRawUnsafe: vi.fn(async (_sql: string) => 1),
      auditLog: { create: vi.fn(async () => ({})) },
      repairCatalog: {
        create: vi.fn(async (args: { data: Record<string, unknown> }) => ({
          id: "repair-new-1",
          ...args.data,
        })),
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async () => null),
      },
    };
    const txDb = {
      ...db,
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
    };
    const app = buildApiApp(txDb);
    const previewId = "preview-catalogue-atomic";
    const row = { name: "Troca de ecrã", price: 39.9, warrantyDays: 365 };
    const preview = await app.inject({
      method: "POST",
      url: "/api/import/repairs/preview",
      payload: {
        chunkIndex: 0,
        options: {},
        previewId,
        rows: [row],
        totalChunks: 1,
      },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().result.created).toBe(1);

    const confirm = await app.inject({
      method: "POST",
      url: "/api/import/repairs",
      payload: {
        previewId,
        previewToken: preview.json().previewToken,
      },
    });
    expect(confirm.statusCode).toBe(200);
    expect(confirm.json().created).toBe(1);
    expect(txDb.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ isolationLevel: "Serializable" })
    );
    expect(db.repairCatalog.create).toHaveBeenCalledTimes(1);
    expect(db.$executeRawUnsafe.mock.calls.map((call) => call[0])).toEqual([
      "SAVEPOINT import_row_2",
      "RELEASE SAVEPOINT import_row_2",
    ]);
  });

  it("direct imports write lineage and finalization inside one serializable transaction", async () => {
    const db = customerDb() as never as Record<string, unknown> & {
      $transaction: ReturnType<typeof vi.fn>;
      customer: { create: ReturnType<typeof vi.fn> };
      importBatchRecord: { createMany: ReturnType<typeof vi.fn> };
    };
    db.auditLog = { create: vi.fn(async () => ({})) };
    const txDb = {
      ...importBatchDbMock(),
      $executeRawUnsafe: vi.fn(async () => 1),
      customer: {
        create: vi.fn(async (args: { data: Record<string, unknown> }) => ({
          id: "c-tx-1",
          ...args.data,
        })),
        findMany: vi.fn(async () => []),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      shopSettings: {
        findUnique: vi.fn(async () => ({ countryCode: "PT" })),
      },
    };
    db.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
      fn(txDb)
    );
    const app = buildApiApp(db);
    const res = await app.inject({
      method: "POST",
      url: "/api/import/customers",
      payload: { options: {}, rows: [VALID_CUSTOMER] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().created).toBe(1);
    expect(txDb.customer.create).toHaveBeenCalledTimes(1);
    expect(db.customer.create).not.toHaveBeenCalled();
    expect(txDb.importBatchRecord.createMany).toHaveBeenCalled();
    const lineageArgs = txDb.importBatchRecord.createMany.mock.calls[0]?.[0];
    const lineageRows = (lineageArgs?.data ?? []) as Array<{
      snapshot: Record<string, unknown>;
    }>;
    expect(Object.keys(lineageRows[0]?.snapshot ?? {}).sort()).toEqual([
      "address",
      "email",
      "name",
      "notes",
      "phone",
      "taxId",
    ]);
    expect(lineageRows[0]?.snapshot).not.toHaveProperty("whatsappConsent");
    expect(lineageRows[0]?.snapshot).not.toHaveProperty("invoicingClientCode");
    expect(lineageRows[0]?.snapshot).not.toHaveProperty("lastRemarketingAt");
    expect(db.importBatchRecord.createMany).not.toHaveBeenCalled();
    expect(txDb.importBatch.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "COMPLETED" }),
      })
    );
    expect(db.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({
        isolationLevel: "Serializable",
        timeout: 120_000,
      })
    );
  });

  it("rejects a mixed preview/direct-write payload instead of stripping previewId", async () => {
    const app = buildApiApp(customerDb());
    const res = await app.inject({
      method: "POST",
      url: "/api/import/customers",
      payload: {
        previewId: "preview-mixed-1",
        rows: [VALID_CUSTOMER],
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it("a retry after an audit-write failure retries the audit without repeating rows", async () => {
    const db = customerDb() as never as Record<string, unknown> & {
      customer: { create: ReturnType<typeof vi.fn> };
    };
    let failAudit = true;
    const auditCreate = vi.fn((_args: { data: { userId: string } }) =>
      failAudit ? Promise.reject(new Error("audit down")) : Promise.resolve({})
    );
    db.auditLog = { create: auditCreate };
    const app = buildApiApp(db);
    const previewId = "preview-audit-retry";
    const preview = await app.inject({
      method: "POST",
      url: "/api/import/customers/preview",
      payload: {
        chunkIndex: 0,
        options: {},
        previewId,
        rows: [VALID_CUSTOMER],
        totalChunks: 1,
      },
    });
    expect(preview.statusCode).toBe(200);
    const previewToken = preview.json().previewToken as string;

    const first = await app.inject({
      method: "POST",
      url: "/api/import/customers",
      payload: { previewId, previewToken },
    });
    expect(first.statusCode).toBe(500);
    expect(db.customer.create).toHaveBeenCalledTimes(1);
    expect(auditCreate).toHaveBeenCalledTimes(1);

    failAudit = false;
    const retryApp = buildApiApp(db, "u2");
    const retry = await retryApp.inject({
      method: "POST",
      url: "/api/import/customers",
      payload: { previewId, previewToken },
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().created).toBe(1);
    expect(db.customer.create).toHaveBeenCalledTimes(1);
    expect(auditCreate).toHaveBeenCalledTimes(2);
    expect(auditCreate.mock.calls.map((call) => call[0].data.userId)).toEqual([
      "u1",
      "u1",
    ]);
  });
});
