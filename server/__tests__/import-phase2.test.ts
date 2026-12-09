import { AuditAction, Prisma } from "@generated/client";
import { describe, expect, it, vi } from "vitest";
import { importParts } from "../services/data-io.service.js";
import { undoImportBatch } from "../services/import-batches.service.js";
import { previewParts } from "../services/import-catalog.service.js";
import {
  failInterruptedImportBatches,
  IMPORT_UNDO_PROVENANCE_KEY,
  ImportLineageCollector,
} from "../services/import-lineage.js";
import { NON_IMPORT_MOVEMENT_COUNT_KEY } from "../services/import-stock-source.js";

function catalogDb(existing: Record<string, unknown>[]) {
  return {
    partsCatalog: {
      findMany: vi.fn(async () => existing),
    },
    supplier: {
      findMany: vi.fn(async () => []),
    },
  } as never;
}

describe("externalRef no catálogo de artigos", () => {
  it("usa a referência externa antes do nome na pré-visualização", async () => {
    const existing = {
      category: "SCREEN",
      defaultPrice: 10,
      externalRef: "LEG-1",
      id: "part-1",
      isActive: true,
      name: "Nome antigo",
      reorderLevel: 0,
      stockQuantity: 3,
      supplier: null,
      supplierId: null,
    };
    const result = await previewParts(
      catalogDb([existing]),
      [{ externalRef: "leg-1", name: "Nome antigo", price: 12 }],
      "en"
    );
    expect(result.rows[0]?.action).toBe("update");
  });

  it("atualiza o índice quando uma linha atribui uma referência nova", async () => {
    const existing = {
      category: "SCREEN",
      defaultPrice: 10,
      externalRef: null,
      id: "part-1",
      isActive: true,
      name: "Artigo A",
      reorderLevel: 0,
      stockQuantity: 3,
      supplier: null,
      supplierId: null,
    };
    const result = await previewParts(
      catalogDb([existing]),
      [
        { externalRef: "R", name: "Artigo A", price: 12 },
        { externalRef: "r", name: "Artigo B", price: 13 },
      ],
      "en"
    );
    expect(result.rows[0]?.action).toBe("update");
    expect(result.rows[1]?.action).toBe("update");
    expect(result.created).toBe(0);
  });

  it("mantém o índice de referências na escrita sequencial", async () => {
    const current = {
      category: "SCREEN",
      defaultPrice: 10,
      externalRef: null,
      id: "part-1",
      isActive: true,
      name: "Artigo A",
      reorderLevel: 0,
      stockQuantity: 3,
      supplier: null,
      supplierId: null,
    };
    const db = {
      $executeRawUnsafe: vi.fn(async () => 0),
      $queryRaw: vi.fn(async () => [{ ...current }]),
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
      partsCatalog: {
        create: vi.fn(() => Promise.reject(new Error("should not create"))),
        findMany: vi.fn(async () => [{ ...current }]),
        update: vi.fn((args: { data: Record<string, unknown> }) => {
          Object.assign(current, args.data);
          return Promise.resolve({});
        }),
      },
      stockMovement: { create: vi.fn(async () => ({})) },
      supplier: { findMany: vi.fn(async () => []) },
    };
    const result = await importParts(
      db as never,
      [
        { externalRef: "R", name: "Artigo A", price: 12 },
        { externalRef: "r", name: "Artigo B", price: 13 },
      ],
      "owner-1",
      "en"
    );
    expect(result.updated).toBe(2);
    expect(result.created).toBe(0);
    expect(db.partsCatalog.create).not.toHaveBeenCalled();
    expect(current.externalRef).toBe("R");
    expect(current.defaultPrice).toBe(13);
  });

  it("reutiliza o mesmo artigo criado nos índices de nome e referência", async () => {
    const parts: Record<string, unknown>[] = [];
    let nextId = 0;
    const db = {
      $executeRawUnsafe: vi.fn(async () => 0),
      $queryRaw: vi.fn(
        (strings: TemplateStringsArray, ...values: unknown[]) => {
          if (strings[0]?.includes("UPDATE")) {
            return Promise.resolve([{ stockQuantity: 0 }]);
          }
          return Promise.resolve(
            parts.filter((part) => part.id === values.at(-1))
          );
        }
      ),
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
      partsCatalog: {
        create: vi.fn((args: { data: Record<string, unknown> }) => {
          const part = {
            costPrice: null,
            id: `part-${++nextId}`,
            lastLowStockAlertAt: null,
            listedOnline: false,
            ...args.data,
          };
          parts.push(part);
          return Promise.resolve({ ...part });
        }),
        findMany: vi.fn(async () => parts.map((part) => ({ ...part }))),
        findUnique: vi.fn(async () => null),
        update: vi.fn(
          (args: { data: Record<string, unknown>; where: { id: string } }) => {
            const part = parts.find((row) => row.id === args.where.id);
            if (part) {
              Object.assign(part, args.data);
            }
            return Promise.resolve({});
          }
        ),
      },
      stockMovement: { create: vi.fn(async () => ({})) },
      supplier: { findMany: vi.fn(async () => []) },
    };

    const result = await importParts(
      db as never,
      [
        { externalRef: "R", name: "Artigo A", price: 10 },
        { externalRef: "S", name: "Artigo A", price: 10 },
        { externalRef: "R", name: "Artigo B", price: 20 },
      ],
      "owner-1",
      "en"
    );

    expect(result.created).toBe(2);
    expect(result.updated).toBe(1);
    expect(result.errors).toEqual([]);
    expect(parts).toHaveLength(2);
    expect(parts[0]?.externalRef).toBe("S");
  });

  it("marca conflito quando a referência e o nome apontam para artigos diferentes", async () => {
    const rows = [
      {
        externalRef: "LEG-1",
        id: "part-ref",
        name: "Artigo A",
      },
      {
        externalRef: null,
        id: "part-name",
        name: "Artigo B",
      },
    ].map((row) => ({
      category: "SCREEN",
      defaultPrice: 10,
      isActive: true,
      reorderLevel: 0,
      stockQuantity: 0,
      supplier: null,
      supplierId: null,
      ...row,
    }));
    const result = await previewParts(
      catalogDb(rows),
      [{ externalRef: "LEG-1", name: "Artigo B" }],
      "en"
    );
    expect(result.rows[0]?.action).toBe("error");
    expect(result.rows[0]?.errors[0]?.field).toBe("externalRef");
  });
});

describe("contagem inicial de movimentos de stock", () => {
  it.each([
    false,
    true,
  ])("reutiliza apenas contagens protegidas (rollback: %s)", async (rollback) => {
    const part = { id: "part-1", name: "Artigo A", stockQuantity: 3 };
    const saved = { stockQuantity: part.stockQuantity };
    const collector = new ImportLineageCollector();
    const db = {
      $executeRawUnsafe: vi.fn((statement: string) => {
        if (statement.startsWith("ROLLBACK")) {
          part.stockQuantity = saved.stockQuantity;
        }
        return 0;
      }),
      $queryRaw: vi.fn((sql: TemplateStringsArray, quantity: number) => {
        if (sql.join(" ").includes("FOR UPDATE")) {
          return [{ ...part }];
        }
        part.stockQuantity = quantity;
        return [{ stockQuantity: quantity }];
      }),
      partsCatalog: { findMany: vi.fn(async () => [part]) },
      stockMovement: {
        count: vi.fn(async () => 8).mockResolvedValueOnce(7),
        create: vi.fn(async () => ({})),
      },
      supplier: { findMany: vi.fn(async () => []) },
    };
    if (rollback) {
      db.stockMovement.create.mockRejectedValueOnce(new Error("row failed"));
    }
    const result = await importParts(
      db as never,
      [4, 5, 6].map((stock) => ({ name: part.name, stock })),
      "owner-1",
      "en",
      true,
      collector,
      false
    );
    expect(result.updated).toBe(rollback ? 2 : 3);
    expect(db.stockMovement.count).toHaveBeenCalledTimes(rollback ? 2 : 1);
    expect(
      collector.records.map(
        (record) => record.previousValues?.[NON_IMPORT_MOVEMENT_COUNT_KEY]
      )
    ).toEqual(rollback ? [8, 8] : [7, 7, 7]);
    expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      db.stockMovement.count.mock.invocationCallOrder[0] ?? 0
    );
  });
});

function undoDb(options: {
  additionalRecords?: Record<string, unknown>[];
  current: Record<string, unknown>;
  extraParts?: Record<string, Record<string, unknown>>;
  laterImportRecords?: Record<string, unknown>[];
  otherParts?: { externalRef: string; id: string }[];
  record: Record<string, unknown>;
}) {
  const movements: Record<string, unknown>[] = [];
  const audit: Record<string, unknown>[] = [];
  let deleted = false;
  const part = { ...options.current };
  const partsById: Record<string, Record<string, unknown>> = {
    [String(part.id ?? "part-1")]: part,
    ...(options.extraParts ?? {}),
  };
  const repair = { ...options.current };
  const repairsById: Record<string, Record<string, unknown>> = {
    [String(repair.id ?? "repair-1")]: repair,
  };
  const batchRecord = {
    action: "create",
    batchId: "batch-1",
    createdAt: new Date("2026-01-02T00:00:00Z"),
    entity: "part",
    id: "line-1",
    mutationFields: Object.keys(
      (options.record.mutationValues ?? {}) as Record<string, unknown>
    ),
    mutationValues: null,
    previousValues: null,
    recordId: "part-1",
    rowNo: 2,
    sequence: 1,
    snapshot: null,
    writtenAt: new Date("2026-01-02T00:00:01Z"),
    ...options.record,
  };
  const zeroCount = vi.fn(async () => 0);
  const db = {
    $executeRaw: vi.fn(async () => 0),
    $executeRawUnsafe: vi.fn(async () => 0),
    $queryRawUnsafe: vi.fn(async (..._args: unknown[]) => []),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
    auditLog: {
      create: vi.fn((args: { data: Record<string, unknown> }) => {
        audit.push(args.data);
        return Promise.resolve({});
      }),
    },
    importBatch: {
      findUnique: vi.fn(async () => ({
        createdAt: new Date(),
        entity: "parts",
        id: "batch-1",
        records: [batchRecord, ...(options.additionalRecords ?? [])],
        status: "COMPLETED",
      })),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    importBatchRecord: {
      findMany: vi.fn((args: { where: Record<string, unknown> }) => {
        const where = args.where;
        const undoClauses = (where.OR ??
          (where.AND as Record<string, unknown>[] | undefined)?.[0]?.OR ??
          []) as Record<string, unknown>[];
        const undoStateFilter = undoClauses
          .map((clause) => clause.undoState)
          .find((state) => typeof state === "object" && state !== null) as
          | { notIn?: string[] }
          | undefined;
        const matches = (options.laterImportRecords ?? []).filter((row) => {
          const undoState = row.undoState ?? null;
          const included =
            undoClauses.length === 0 ||
            undoState === null ||
            (undoStateFilter?.notIn
              ? !undoStateFilter.notIn.includes(undoState as string)
              : false);
          const entityFilter = where.entity as
            | string
            | { in?: string[] }
            | undefined;
          const recordFilter = where.recordId as
            | string
            | { in?: string[] }
            | undefined;
          const rowOrder = BigInt(
            typeof row.writeOrder === "number" ||
              typeof row.writeOrder === "bigint"
              ? (row.writeOrder as number | bigint)
              : ((row.writtenAt as Date | undefined)?.getTime() ?? 0) * 1000 +
                  ((row.sequence as number | undefined) ?? 0)
          );
          const minOrder = (where.writeOrder as { gt?: bigint } | undefined)
            ?.gt;
          const mutationUpdatedAt = where.mutationUpdatedAt as
            | Date
            | { not?: null }
            | undefined;
          const mutationTimestampMatches =
            mutationUpdatedAt === undefined ||
            (mutationUpdatedAt instanceof Date
              ? row.mutationUpdatedAt instanceof Date &&
                row.mutationUpdatedAt.getTime() === mutationUpdatedAt.getTime()
              : row.mutationUpdatedAt instanceof Date);
          return (
            row.action === where.action &&
            mutationTimestampMatches &&
            (typeof entityFilter === "string"
              ? row.entity === entityFilter
              : (entityFilter?.in ?? []).includes(row.entity as string)) &&
            row.batchId !==
              (where.batchId as { not?: string } | undefined)?.not &&
            (typeof recordFilter === "string"
              ? row.recordId === recordFilter
              : (recordFilter?.in ?? []).includes(row.recordId as string)) &&
            (minOrder === undefined || rowOrder > minOrder) &&
            included
          );
        });
        return Promise.resolve(
          matches.map((row) => ({
            ...row,
            batch: {
              createdAt: row.batchCreatedAt ?? new Date(),
              status: row.batchStatus ?? "COMPLETED",
            },
            mutationFields:
              row.mutationFields ??
              (row.mutationValues ? Object.keys(row.mutationValues) : []),
          }))
        );
      }),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    businessMessage: { count: zeroCount },
    commercialAgreement: { count: zeroCount },
    inboxConversation: { count: zeroCount },
    job: { count: zeroCount },
    jobPart: { count: zeroCount },
    jobRepair: { count: zeroCount },
    purchaseOrder: { count: zeroCount },
    sale: { count: zeroCount },
    saleItem: { count: zeroCount },
    supplier: { count: zeroCount },
    supplierInvoiceLine: { count: zeroCount },
    supplierPartReference: { count: zeroCount },
    supplierRma: { count: zeroCount },
    supportTicket: { count: zeroCount },
    tradeIn: { count: zeroCount },
    partsCatalog: {
      deleteMany: vi.fn((args: { where: Record<string, unknown> }) => {
        const id = args.where.id as string;
        if (!partsById[id]) {
          return Promise.resolve({ count: 0 });
        }
        deleted = true;
        delete partsById[id];
        return Promise.resolve({ count: 1 });
      }),
      findMany: vi.fn(async () => [
        ...Object.values(partsById).map((row) => ({
          externalRef: row.externalRef as string,
          id: row.id as string,
        })),
        ...(options.otherParts ?? []),
      ]),
      findUnique: vi.fn((args: { where: { id: string } }) => {
        const target = partsById[args.where.id];
        return Promise.resolve(target ? { ...target } : null);
      }),
      update: vi.fn(
        (args: { data: Record<string, unknown>; where: { id: string } }) => {
          Object.assign(partsById[args.where.id], args.data);
          return Promise.resolve({});
        }
      ),
      updateMany: vi.fn(
        (args: {
          data: Record<string, unknown>;
          where: Record<string, unknown>;
        }) => {
          const target = partsById[args.where.id as string];
          if (!target) {
            return Promise.resolve({ count: 0 });
          }
          const matches = Object.entries(args.where).every(([key, value]) => {
            if (key === "id") {
              return target.id === value;
            }
            if (value instanceof Date && target[key] instanceof Date) {
              return target[key].getTime() === value.getTime();
            }
            return target[key] === value;
          });
          if (!matches) {
            return Promise.resolve({ count: 0 });
          }
          Object.assign(target, args.data);
          return Promise.resolve({ count: 1 });
        }
      ),
    },
    repairCatalog: {
      deleteMany: vi.fn((args: { where: Record<string, unknown> }) => {
        const id = args.where.id as string;
        if (!repairsById[id]) {
          return Promise.resolve({ count: 0 });
        }
        delete repairsById[id];
        return Promise.resolve({ count: 1 });
      }),
      findUnique: vi.fn((args: { where: { id: string } }) => {
        const target = repairsById[args.where.id];
        return Promise.resolve(target ? { ...target } : null);
      }),
      updateMany: vi.fn(
        (args: {
          data: Record<string, unknown>;
          where: Record<string, unknown>;
        }) => {
          const target = repairsById[args.where.id as string];
          if (!target) {
            return Promise.resolve({ count: 0 });
          }
          const matches = Object.entries(args.where).every(([key, value]) =>
            key === "id" ? target.id === value : target[key] === value
          );
          if (!matches) {
            return Promise.resolve({ count: 0 });
          }
          Object.assign(target, args.data);
          return Promise.resolve({ count: 1 });
        }
      ),
    },
    stockMovement: {
      count: vi.fn(async () => 0),
      create: vi.fn((args: { data: Record<string, unknown> }) => {
        movements.push(args.data);
        return Promise.resolve({});
      }),
    },
    shopSettings: { update: vi.fn(async () => ({})) },
  };
  return {
    audit,
    batchRecord,
    db: db as never,
    mocks: db,
    deleted: () => deleted,
    movements,
    part,
    repair,
  };
}

const createdPartSnapshot = {
  category: "SCREEN",
  code: "P000001",
  costPrice: null,
  defaultPrice: 10,
  externalRef: "LEG-1",
  isActive: true,
  lastLowStockAlertAt: null,
  listedOnline: false,
  name: "Vidro fictício",
  reorderLevel: 0,
  stockQuantity: 10,
  supplier: null,
  supplierId: null,
};

function customerCreatesUndoDb(
  options: { active?: boolean; purged?: boolean } = {}
) {
  const snapshot = {
    address: null,
    email: null,
    name: "Cliente sintético",
    notes: null,
    phone: "+351960000001",
    taxId: null,
  };
  const record = {
    action: "create",
    batchId: "batch-customers",
    createdAt: new Date("2026-01-02T00:00:01Z"),
    entity: "customer",
    id: "line-customer",
    mutationValues: null,
    previousValues: null,
    recordId: "customer-1",
    rowNo: 2,
    sequence: 1,
    snapshot,
    undoState: options.purged ? "customer-lineage-purged" : null,
    writtenAt: new Date("2026-01-02T00:00:02Z"),
  };
  const activityModels = [
    "job",
    "sale",
    "tradeIn",
    "supplier",
    "purchaseOrder",
    "supportTicket",
    "businessMessage",
    "inboxConversation",
    "commercialAgreement",
  ];
  const db: Record<string, unknown> = {
    $queryRawUnsafe: vi.fn(async () => []),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
    auditLog: { create: vi.fn(async () => ({})) },
    customer: {
      deleteMany: vi.fn(async () => ({ count: options.active ? 0 : 1 })),
      findMany: vi.fn(async () => [
        {
          ...snapshot,
          id: "customer-1",
          updatedAt: new Date("2026-01-02T00:00:00Z"),
        },
      ]),
    },
    importBatch: {
      findUnique: vi.fn(async () => ({
        createdAt: new Date(),
        entity: "customers",
        id: "batch-customers",
        records: [record],
        status: "COMPLETED",
      })),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    importBatchRecord: {
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
  };
  for (const model of activityModels) {
    db[model] = {
      groupBy: vi.fn(async () =>
        options.active && model === "job" ? [{ customerId: "customer-1" }] : []
      ),
    };
  }
  return {
    db: db as never,
    customerDeleteMany: (
      db.customer as { deleteMany: ReturnType<typeof vi.fn> }
    ).deleteMany,
    queryRawUnsafe: db.$queryRawUnsafe as ReturnType<typeof vi.fn>,
    record,
  };
}

describe("desfazer lotes de importação", () => {
  it("mantém um cliente criado em lote quando já tem atividade operacional", async () => {
    const fixture = customerCreatesUndoDb({ active: true });
    const result = await undoImportBatch(
      fixture.db,
      "batch-customers",
      "owner-1"
    );
    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(result.changed).toEqual([
      { entity: "customer", recordId: "customer-1", rowNo: 2 },
    ]);
    expect(fixture.customerDeleteMany).not.toHaveBeenCalled();
  });

  it("apaga clientes criados em lote sem atividade operacional", async () => {
    const fixture = customerCreatesUndoDb();
    const result = await undoImportBatch(
      fixture.db,
      "batch-customers",
      "owner-1"
    );
    expect(result.status).toBe("UNDONE");
    expect(result.deleted).toBe(1);
    expect(fixture.customerDeleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["customer-1"] } },
    });
    const calls = fixture.queryRawUnsafe.mock.calls;
    const customerLockIndex = calls.findIndex(
      ([query]) =>
        typeof query === "string" &&
        query.includes('FROM "customers"') &&
        query.includes("FOR UPDATE")
    );
    const lineageLockIndex = calls.findIndex(
      ([query]) =>
        typeof query === "string" &&
        query.includes('FROM "import_batch_records"') &&
        query.includes('WHERE "batchId" = $1') &&
        query.includes("FOR UPDATE")
    );
    expect(customerLockIndex).toBeGreaterThanOrEqual(0);
    expect(lineageLockIndex).toBeGreaterThanOrEqual(0);
    expect(
      fixture.queryRawUnsafe.mock.invocationCallOrder[customerLockIndex]
    ).toBeLessThan(
      fixture.queryRawUnsafe.mock.invocationCallOrder[lineageLockIndex]
    );
  });

  it("não desfaz um cliente cuja linhagem foi purgada e explica o motivo", async () => {
    const fixture = customerCreatesUndoDb({ purged: true });
    const result = await undoImportBatch(
      fixture.db,
      "batch-customers",
      "owner-1"
    );
    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(result.changed).toEqual([
      {
        entity: "customer",
        recordId: "customer-1",
        rowNo: 2,
        reason: "customer-lineage-purged",
      },
    ]);
    expect(fixture.customerDeleteMany).not.toHaveBeenCalled();
  });

  it("usa o estado purgado atual depois de bloquear o cliente", async () => {
    const fixture = customerCreatesUndoDb();
    fixture.queryRawUnsafe.mockImplementation(async (query: string) =>
      query.includes("import_batch_records")
        ? [
            {
              id: fixture.record.id,
              undoState: "customer-lineage-purged",
            },
          ]
        : []
    );
    const result = await undoImportBatch(
      fixture.db,
      "batch-customers",
      "owner-1"
    );
    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(result.changed).toEqual([
      {
        entity: "customer",
        recordId: "customer-1",
        rowNo: 2,
        reason: "customer-lineage-purged",
      },
    ]);
    const batchRecordUpdate = (
      fixture.db as never as {
        importBatchRecord: { update: ReturnType<typeof vi.fn> };
      }
    ).importBatchRecord.update;
    expect(batchRecordUpdate).toHaveBeenCalledWith({
      data: { undoState: "customer-lineage-purged" },
      where: { id: fixture.record.id },
    });
    expect(fixture.customerDeleteMany).not.toHaveBeenCalled();
  });

  it("recusa desfazer um lote depois do prazo de 30 dias", async () => {
    const fixture = customerCreatesUndoDb();
    const db = fixture.db as never as {
      importBatch: {
        findUnique: {
          (): Promise<Record<string, unknown>>;
          mockResolvedValue: (value: unknown) => void;
        };
        updateMany: ReturnType<typeof vi.fn>;
      };
    };
    const batch = (await db.importBatch.findUnique()) as Record<
      string,
      unknown
    >;
    batch.createdAt = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    db.importBatch.findUnique.mockResolvedValue(batch);
    await expect(
      undoImportBatch(fixture.db, "batch-customers", "owner-1")
    ).rejects.toMatchObject({ code: "IMPORT_UNDO_EXPIRED" });
    expect(db.importBatch.updateMany).not.toHaveBeenCalled();
  });

  function customerCreateUpdateUndoDb(options: {
    externallyChanged?: boolean;
  }) {
    const snapshot = {
      address: null,
      email: null,
      name: "Nome original fictício",
      notes: null,
      phone: "+351960000010",
      taxId: null,
    };
    const state = {
      ...snapshot,
      id: "customer-1",
      name: "Nome importado fictício",
      updatedAt: new Date(
        options.externallyChanged
          ? "2026-01-02T00:00:03Z"
          : "2026-01-02T00:00:02Z"
      ),
    };
    const createRecord = {
      action: "create",
      batchId: "batch-jobs",
      createdAt: new Date("2026-01-02T00:00:04Z"),
      entity: "customer",
      id: "line-customer-create",
      mutationValues: null,
      previousValues: null,
      recordId: "customer-1",
      rowNo: 2,
      sequence: 1,
      snapshot,
      undoState: null,
      writtenAt: new Date("2026-01-02T00:00:01Z"),
    };
    const updateRecord = {
      action: "update",
      batchId: "batch-jobs",
      createdAt: new Date("2026-01-02T00:00:04Z"),
      entity: "customer",
      id: "line-customer-update",
      mutationValues: { name: "Nome importado fictício" },
      previousValues: { name: "Nome original fictício" },
      recordId: "customer-1",
      rowNo: 3,
      sequence: 2,
      snapshot: null,
      undoState: null,
      writtenAt: new Date("2026-01-02T00:00:02Z"),
    };
    const zeroCount = vi.fn(async () => 0);
    const db = {
      $executeRawUnsafe: vi.fn(async () => 0),
      $queryRawUnsafe: vi.fn(async () => []),
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
      auditLog: { create: vi.fn(async () => ({})) },
      businessMessage: { count: zeroCount },
      commercialAgreement: { count: zeroCount },
      customer: {
        deleteMany: vi.fn(async () => ({ count: 1 })),
        findMany: vi.fn(async () => [
          { id: state.id, updatedAt: state.updatedAt },
        ]),
        findUnique: vi.fn(async () => ({ ...state })),
        updateMany: vi.fn(
          (args: {
            data: Record<string, unknown>;
            where: Record<string, unknown>;
          }) => {
            const matches = Object.entries(args.where).every(
              ([key, value]) =>
                key === "id" ||
                (state as Record<string, unknown>)[key] === value
            );
            if (!matches) {
              return Promise.resolve({ count: 0 });
            }
            Object.assign(state, args.data, {
              updatedAt: new Date("2026-01-02T00:00:05Z"),
            });
            return Promise.resolve({ count: 1 });
          }
        ),
      },
      importBatch: {
        findUnique: vi.fn(async () => ({
          createdAt: new Date(),
          entity: "jobs-open",
          id: "batch-jobs",
          records: [createRecord, updateRecord],
          status: "COMPLETED",
        })),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      importBatchRecord: {
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      inboxConversation: { count: zeroCount },
      job: { count: zeroCount },
      purchaseOrder: { count: zeroCount },
      sale: { count: zeroCount },
      supplier: { count: zeroCount },
      supportTicket: { count: zeroCount },
      tradeIn: { count: zeroCount },
    };
    return {
      db: db as never,
      deleteMany: db.customer.deleteMany,
    };
  }

  describe("linhagem mínima de clientes", () => {
    it("desfaz create+update do mesmo lote sem copiar estado operacional", async () => {
      const fixture = customerCreateUpdateUndoDb({});
      const result = await undoImportBatch(fixture.db, "batch-jobs", "owner-1");
      expect(result.status).toBe("UNDONE");
      expect(result.restored).toBe(1);
      expect(result.deleted).toBe(1);
      expect(fixture.deleteMany).toHaveBeenCalled();
    });

    it("não deixa uma linha antiga sobrescrever uma edição manual depois de uma linha bloqueada", async () => {
      const state = {
        address: null,
        email: null,
        name: "Cliente sintético",
        notes: "B",
        phone: "+351960000010",
        taxId: null,
      };
      const updateRecord = (
        sequence: number,
        previous: string,
        mutation: string
      ) => ({
        action: "update",
        batchId: "batch-customer-chain",
        createdAt: new Date("2026-01-02T00:00:04Z"),
        entity: "customer",
        id: `line-customer-${sequence}`,
        mutationFields: ["notes"],
        mutationValues: { notes: mutation },
        previousValues: { notes: previous },
        recordId: "customer-1",
        rowNo: sequence + 1,
        sequence,
        undoState: null,
        writeOrder: sequence,
        writtenAt: new Date(
          Date.parse("2026-01-02T00:00:00Z") + sequence * 1000
        ),
      });
      const records = [
        updateRecord(1, "A", "B"),
        updateRecord(2, "B", "C"),
        updateRecord(3, "C", "D"),
      ];
      const updateMany = vi.fn(async () => ({ count: 1 }));
      const db = {
        $executeRawUnsafe: vi.fn(async () => 0),
        $queryRawUnsafe: vi.fn(async () => []),
        $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
        auditLog: { create: vi.fn(async () => ({})) },
        customer: {
          findUnique: vi.fn(async () => ({ ...state })),
          updateMany,
        },
        importBatch: {
          findUnique: vi.fn(async () => ({
            createdAt: new Date(),
            entity: "customers",
            id: "batch-customer-chain",
            records,
            status: "COMPLETED",
          })),
          update: vi.fn(async () => ({})),
          updateMany: vi.fn(async () => ({ count: 1 })),
        },
        importBatchRecord: {
          update: vi.fn(async () => ({})),
          updateMany: vi.fn(async () => ({ count: 1 })),
        },
      };
      const result = await undoImportBatch(
        db as never,
        "batch-customer-chain",
        "owner-1"
      );
      expect(result.status).toBe("PARTIALLY_UNDONE");
      expect(result.changed).toHaveLength(3);
      expect(state.notes).toBe("B");
      expect(updateMany).not.toHaveBeenCalled();
    });

    it("uma edição posterior fora dos campos importados continua a bloquear o apagar", async () => {
      const fixture = customerCreateUpdateUndoDb({ externallyChanged: true });
      const result = await undoImportBatch(fixture.db, "batch-jobs", "owner-1");
      expect(result.status).toBe("PARTIALLY_UNDONE");
      expect(result.restored).toBe(1);
      expect(result.changed).toEqual([
        { entity: "customer", recordId: "customer-1", rowNo: 2 },
      ]);
      expect(fixture.deleteMany).not.toHaveBeenCalled();
    });
  });

  it("apaga um artigo criado e inalterado com um movimento inverso de stock", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        id: "part-1",
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
      record: { snapshot: createdPartSnapshot },
    });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("UNDONE");
    expect(result.deleted).toBe(1);
    expect(fixture.deleted()).toBe(true);
    expect(fixture.movements).toHaveLength(1);
    expect(fixture.movements[0]).toMatchObject({
      balanceAfter: 0,
      note: "import undo",
      partCategory: "SCREEN",
      partCode: "P000001",
      partId: null,
      partLifetimeId: "part-1",
      partName: "Vidro fictício",
      quantity: -10,
      type: "ADJUSTMENT",
    });
    expect(
      (fixture.db as unknown as { $transaction: ReturnType<typeof vi.fn> })
        .$transaction
    ).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: "ReadCommitted",
      timeout: 120_000,
    });
    expect(fixture.mocks.importBatchRecord.updateMany).toHaveBeenCalledWith({
      data: {
        mutationValues: Prisma.DbNull,
        previousValues: Prisma.DbNull,
        snapshot: Prisma.DbNull,
      },
      where: { batchId: "batch-1" },
    });
    expect(fixture.audit[0]).toMatchObject({
      action: AuditAction.DATA_IMPORT_UNDONE,
      metadata: {
        batchId: "batch-1",
        changed: 0,
        deleted: 1,
        restored: 0,
      },
    });
  });

  it("não mexe num artigo criado pelo lote que foi alterado depois", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        id: "part-1",
        updatedAt: new Date("2026-01-03T00:00:00Z"),
      },
      record: { snapshot: createdPartSnapshot },
    });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(result.changed).toEqual([
      { entity: "part", recordId: "part-1", rowNo: 2 },
    ]);
    expect(fixture.deleted()).toBe(false);
    expect(fixture.movements).toHaveLength(0);
  });

  it.each([
    "LEG-OLD",
    " \tleg-old ",
  ])("preserva uma referência já atribuída (%j) e restaura os restantes campos", async (externalRef) => {
    const fixture = undoDb({
      current: { ...createdPartSnapshot, defaultPrice: 20, id: "part-1" },
      otherParts: [{ externalRef, id: "other-part" }],
      record: {
        action: "update",
        mutationValues: { defaultPrice: 20, externalRef: "LEG-1" },
        previousValues: { defaultPrice: 10, externalRef: "LEG-OLD" },
      },
    });

    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");

    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(result.partiallyRestored).toBe(1);
    expect(result.changed).toEqual([
      { entity: "part", recordId: "part-1", rowNo: 2 },
    ]);
    expect(fixture.part).toMatchObject({
      defaultPrice: 10,
      externalRef: "LEG-1",
    });
    expect(fixture.mocks.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      fixture.mocks.partsCatalog.findMany.mock.invocationCallOrder[0] ?? 0
    );
  });

  it("atualiza a titularidade das referências à medida que as reversões são aplicadas", async () => {
    const fixture = undoDb({
      additionalRecords: [
        {
          action: "update",
          batchId: "batch-1",
          createdAt: new Date("2026-01-02T00:00:02Z"),
          entity: "part",
          id: "line-2",
          mutationValues: { externalRef: "R" },
          previousValues: { externalRef: "X" },
          recordId: "part-b",
          rowNo: 3,
          sequence: 2,
          snapshot: null,
          writtenAt: new Date("2026-01-02T00:00:02Z"),
        },
      ],
      current: {
        ...createdPartSnapshot,
        externalRef: "S",
        id: "part-a",
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
      extraParts: {
        "part-b": {
          ...createdPartSnapshot,
          externalRef: "R",
          id: "part-b",
          updatedAt: new Date("2026-01-02T00:00:00Z"),
        },
      },
      record: {
        action: "update",
        mutationValues: { externalRef: "S" },
        previousValues: { externalRef: "R" },
        recordId: "part-a",
        sequence: 1,
      },
    });

    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");

    expect(result.status).toBe("UNDONE");
    expect(result.restored).toBe(2);
    expect(fixture.part.externalRef).toBe("R");
    expect(fixture.mocks.partsCatalog.findMany).toHaveBeenCalledTimes(1);
  });

  it("lista o artigo quando um campo importado foi alterado depois, mesmo restaurando o stock", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        defaultPrice: 99,
        id: "part-1",
        stockQuantity: 10,
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
      record: {
        action: "update",
        mutationValues: { defaultPrice: 20, stockQuantity: 10 },
        previousValues: { defaultPrice: 10, stockQuantity: 4 },
        snapshot: null,
      },
    });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(result.partiallyRestored).toBe(1);
    expect(result.changed).toEqual([
      { entity: "part", recordId: "part-1", rowNo: 2 },
    ]);
    expect(fixture.part.stockQuantity).toBe(4);
    expect(fixture.part.defaultPrice).toBe(99);
    expect(fixture.movements[0]).toMatchObject({
      balanceAfter: 4,
      partId: "part-1",
      quantity: -6,
    });
  });

  it("repõe o stock anterior de uma atualização com um movimento inverso", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        id: "part-1",
        stockQuantity: 10,
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
      record: {
        action: "update",
        mutationValues: { stockQuantity: 10 },
        previousValues: { stockQuantity: 4 },
        snapshot: null,
      },
    });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("UNDONE");
    expect(result.restored).toBe(1);
    expect(fixture.part.stockQuantity).toBe(4);
    expect(fixture.movements[0]).toMatchObject({
      balanceAfter: 4,
      quantity: -6,
      source: "IMPORT_UNDO",
    });
    expect(fixture.mocks.shopSettings.update).toHaveBeenCalledWith({
      data: { pricesDirty: true, storeDirty: true },
      where: { id: "default" },
    });
    expect(
      (
        fixture.db as unknown as {
          importBatchRecord: { update: ReturnType<typeof vi.fn> };
        }
      ).importBatchRecord.update
    ).toHaveBeenCalledWith({
      data: { undoState: "undone" },
      where: { id: "line-1" },
    });
    const stockCountWhere = (
      fixture.db as unknown as {
        stockMovement: { count: ReturnType<typeof vi.fn> };
      }
    ).stockMovement.count.mock.calls[0]?.[0]?.where;
    expect(stockCountWhere.OR).toEqual([
      { source: null },
      { source: { notIn: ["IMPORT", "IMPORT_UNDO"] } },
    ]);
    expect(stockCountWhere.OR).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ note: null })])
    );
  });

  it("usa a contagem de movimentos da escrita para detetar stock manual posterior", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        id: "part-1",
        stockQuantity: 10,
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
      record: {
        action: "update",
        mutationValues: { stockQuantity: 10 },
        previousValues: {
          [NON_IMPORT_MOVEMENT_COUNT_KEY]: 1,
          stockQuantity: 4,
        },
        snapshot: null,
      },
    });
    const stockMovement = (
      fixture.db as unknown as {
        stockMovement: { count: ReturnType<typeof vi.fn> };
      }
    ).stockMovement;
    stockMovement.count.mockResolvedValueOnce(2);

    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");

    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(fixture.part.stockQuantity).toBe(10);
    expect(fixture.movements).toHaveLength(0);
    expect(
      stockMovement.count.mock.calls[0]?.[0]?.where.createdAt
    ).toBeUndefined();
  });

  it("restaura stock quando a contagem de movimentos manuais não mudou", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        id: "part-1",
        stockQuantity: 10,
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
      record: {
        action: "update",
        mutationValues: { stockQuantity: 10 },
        previousValues: {
          [NON_IMPORT_MOVEMENT_COUNT_KEY]: 1,
          stockQuantity: 4,
        },
        snapshot: null,
      },
    });
    const stockMovement = (
      fixture.db as unknown as {
        stockMovement: { count: ReturnType<typeof vi.fn> };
      }
    ).stockMovement;
    stockMovement.count.mockResolvedValueOnce(1);

    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");

    expect(result.status).toBe("UNDONE");
    expect(fixture.part.stockQuantity).toBe(4);
    expect(fixture.part.updatedAt).toEqual(new Date("2026-01-02T00:00:00Z"));
    expect(fixture.movements[0]).toMatchObject({ quantity: -6 });
  });

  it("conta uma única vez os movimentos manuais em reversões do mesmo artigo", async () => {
    const writtenAt = new Date("2026-01-02T00:00:01Z");
    const fixture = undoDb({
      additionalRecords: [
        {
          action: "update",
          batchId: "batch-1",
          entity: "part",
          id: "line-2",
          mutationValues: { stockQuantity: 15 },
          previousValues: {
            [NON_IMPORT_MOVEMENT_COUNT_KEY]: 0,
            stockQuantity: 10,
          },
          recordId: "part-1",
          rowNo: 3,
          sequence: 2,
          snapshot: null,
          writtenAt: new Date("2026-01-02T00:00:02Z"),
        },
      ],
      current: {
        ...createdPartSnapshot,
        id: "part-1",
        stockQuantity: 15,
        updatedAt: writtenAt,
      },
      record: {
        action: "update",
        mutationValues: { stockQuantity: 10 },
        previousValues: {
          [NON_IMPORT_MOVEMENT_COUNT_KEY]: 0,
          stockQuantity: 5,
        },
        snapshot: null,
      },
    });

    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");

    expect(result.status).toBe("UNDONE");
    expect(result.restored).toBe(2);
    expect(fixture.part.stockQuantity).toBe(5);
    expect(fixture.movements.map((row) => row.quantity)).toEqual([-5, -5]);
    expect(fixture.mocks.stockMovement.count).toHaveBeenCalledTimes(1);
  });

  it("exige desfazer primeiro um lote posterior mesmo quando só mudou texto de um artigo criado", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        id: "part-1",
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
      laterImportRecords: [
        {
          action: "update",
          batchId: "batch-2",
          entity: "part",
          id: "line-2",
          mutationValues: { name: createdPartSnapshot.name },
          recordId: "part-1",
          stockMutation: false,
          sequence: 1,
          writtenAt: new Date("2026-01-02T00:00:02Z"),
        },
      ],
      record: { snapshot: createdPartSnapshot },
    });
    await expect(
      undoImportBatch(fixture.db, "batch-1", "owner-1")
    ).rejects.toMatchObject({ code: "IMPORT_UNDO_NEWER_FIRST" });
    expect(fixture.deleted()).toBe(false);
  });

  it("não deixa um lote antigo reclamar stock importado depois, mesmo com o mesmo saldo", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        id: "part-1",
        stockQuantity: 4,
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
      laterImportRecords: [
        {
          action: "update",
          batchId: "batch-2",
          entity: "part",
          id: "line-2",
          mutationValues: { stockQuantity: 5 },
          previousValues: { stockQuantity: 10 },
          recordId: "part-1",
          stockMutation: true,
          sequence: 1,
          writtenAt: new Date("2026-01-02T00:00:02Z"),
        },
      ],
      record: {
        action: "update",
        mutationValues: { stockQuantity: 10 },
        previousValues: { stockQuantity: 4 },
        snapshot: null,
      },
    });
    await expect(
      undoImportBatch(fixture.db, "batch-1", "owner-1")
    ).rejects.toMatchObject({ code: "IMPORT_UNDO_NEWER_FIRST" });
    expect(fixture.part.stockQuantity).toBe(4);
    expect(fixture.movements).toHaveLength(0);
  });

  it("verifica todos os proprietários posteriores antes de restaurar campos escalares", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        defaultPrice: 20,
        id: "part-1",
        stockQuantity: 10,
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
      laterImportRecords: [
        {
          action: "update",
          batchId: "batch-terminal",
          batchStatus: "PARTIALLY_UNDONE",
          entity: "part",
          id: "line-terminal",
          mutationValues: { stockQuantity: 15 },
          recordId: "part-1",
          stockMutation: true,
          sequence: 1,
          undoState: "changed-after-import",
          writtenAt: new Date("2026-01-02T00:00:02Z"),
        },
        {
          action: "update",
          batchId: "batch-newer",
          batchStatus: "COMPLETED",
          entity: "part",
          id: "line-newer",
          mutationValues: { defaultPrice: 20, stockQuantity: 25 },
          recordId: "part-1",
          stockMutation: true,
          sequence: 1,
          writtenAt: new Date("2026-01-02T00:00:03Z"),
        },
      ],
      record: {
        action: "update",
        mutationValues: { defaultPrice: 20, stockQuantity: 10 },
        previousValues: { defaultPrice: 10, stockQuantity: 4 },
        snapshot: null,
      },
    });
    await expect(
      undoImportBatch(fixture.db, "batch-1", "owner-1")
    ).rejects.toMatchObject({ code: "IMPORT_UNDO_NEWER_FIRST" });
    expect(fixture.part.defaultPrice).toBe(20);
    expect(fixture.part.stockQuantity).toBe(10);
  });

  it("permite reverter um campo quando um lote posterior só mudou outro campo", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        defaultPrice: 20,
        id: "part-1",
        name: "Nome posterior",
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
      laterImportRecords: [
        {
          action: "update",
          batchId: "batch-2",
          entity: "part",
          id: "line-2",
          mutationValues: { name: "Nome posterior" },
          recordId: "part-1",
          stockMutation: false,
          sequence: 1,
          writtenAt: new Date("2026-01-02T00:00:02Z"),
        },
      ],
      record: {
        action: "update",
        mutationValues: { defaultPrice: 20 },
        previousValues: { defaultPrice: 10 },
        snapshot: null,
      },
    });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("UNDONE");
    expect(fixture.part.defaultPrice).toBe(10);
    expect(fixture.part.name).toBe("Nome posterior");
  });

  it("exige desfazer primeiro um lote posterior dono só do preço", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        defaultPrice: 20,
        id: "part-1",
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
      laterImportRecords: [
        {
          action: "update",
          batchId: "batch-2",
          entity: "part",
          id: "line-2",
          mutationValues: { defaultPrice: 25 },
          recordId: "part-1",
          stockMutation: false,
          sequence: 1,
          writtenAt: new Date("2026-01-02T00:00:02Z"),
        },
      ],
      record: {
        action: "update",
        mutationValues: { defaultPrice: 20 },
        previousValues: { defaultPrice: 10 },
        snapshot: null,
      },
    });
    await expect(
      undoImportBatch(fixture.db, "batch-1", "owner-1")
    ).rejects.toMatchObject({ code: "IMPORT_UNDO_NEWER_FIRST" });
    expect(fixture.part.defaultPrice).toBe(20);
  });

  it("mantém a posse escalar de uma linha posterior cujo stock já foi libertado", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        defaultPrice: 20,
        id: "part-1",
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
      laterImportRecords: [
        {
          action: "update",
          batchId: "batch-2",
          entity: "part",
          id: "line-2",
          mutationFields: ["defaultPrice"],
          mutationValues: { defaultPrice: 25, stockQuantity: 15 },
          recordId: "part-1",
          stockMutation: true,
          sequence: 1,
          undoState: "stock-restored",
          writtenAt: new Date("2026-01-02T00:00:02Z"),
        },
      ],
      record: {
        action: "update",
        mutationValues: { defaultPrice: 20 },
        previousValues: { defaultPrice: 10 },
        snapshot: null,
      },
    });
    await expect(
      undoImportBatch(fixture.db, "batch-1", "owner-1")
    ).rejects.toMatchObject({ code: "IMPORT_UNDO_NEWER_FIRST" });
    expect(fixture.part.defaultPrice).toBe(20);
  });

  it("trata um dono posterior expirado como bloqueio terminal da linha", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        defaultPrice: 20,
        id: "part-1",
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
      laterImportRecords: [
        {
          action: "update",
          batchCreatedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
          batchId: "batch-expired",
          entity: "part",
          id: "line-expired",
          mutationValues: { defaultPrice: 25 },
          recordId: "part-1",
          stockMutation: false,
          sequence: 1,
          writtenAt: new Date("2026-01-02T00:00:02Z"),
        },
      ],
      record: {
        action: "update",
        mutationValues: { defaultPrice: 20 },
        previousValues: { defaultPrice: 10 },
        snapshot: null,
      },
    });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(result.changed).toEqual([
      { entity: "part", recordId: "part-1", rowNo: 2 },
    ]);
    expect(fixture.part.defaultPrice).toBe(20);
  });

  it("trata um dono expirado de stock como bloqueio terminal da linha", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        id: "part-1",
        stockQuantity: 10,
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
      laterImportRecords: [
        {
          action: "update",
          batchCreatedAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
          batchId: "batch-expired",
          entity: "part",
          id: "line-expired",
          mutationValues: { stockQuantity: 15 },
          recordId: "part-1",
          stockMutation: true,
          sequence: 1,
          writtenAt: new Date("2026-01-02T00:00:02Z"),
        },
      ],
      record: {
        action: "update",
        mutationValues: { stockQuantity: 10 },
        previousValues: { stockQuantity: 4 },
        snapshot: null,
      },
    });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(fixture.part.stockQuantity).toBe(10);
    expect(fixture.movements).toHaveLength(0);
  });

  it("compara texto exato mesmo quando ambos os valores parecem números", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        code: "1",
        id: "part-1",
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
      record: {
        action: "update",
        mutationValues: { code: "001" },
        previousValues: { code: "000" },
        snapshot: null,
      },
    });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(fixture.part.code).toBe("1");
  });

  it("bloqueia só a linha de stock quando o lote posterior ficou terminalmente bloqueado", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        id: "part-1",
        stockQuantity: 10,
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
      laterImportRecords: [
        {
          action: "update",
          batchId: "batch-2",
          batchStatus: "PARTIALLY_UNDONE",
          entity: "part",
          id: "line-2",
          mutationValues: null,
          recordId: "part-1",
          stockMutation: true,
          sequence: 1,
          writtenAt: new Date("2026-01-02T00:00:02Z"),
        },
      ],
      record: {
        action: "update",
        mutationValues: { stockQuantity: 10 },
        previousValues: { stockQuantity: 4 },
        snapshot: null,
      },
    });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(result.changed).toEqual([
      { entity: "part", recordId: "part-1", rowNo: 2 },
    ]);
    expect(fixture.part.stockQuantity).toBe(10);
    expect(fixture.movements).toHaveLength(0);
  });

  it("liberta a posse do stock quando a reversão posterior já aconteceu", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        id: "part-1",
        stockQuantity: 10,
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
      laterImportRecords: [
        {
          action: "update",
          batchId: "batch-2",
          entity: "part",
          id: "line-2",
          mutationValues: { stockQuantity: 10 },
          recordId: "part-1",
          stockMutation: true,
          sequence: 1,
          undoState: "stock-restored",
          writtenAt: new Date("2026-01-02T00:00:02Z"),
        },
      ],
      record: {
        action: "update",
        mutationValues: { stockQuantity: 10 },
        previousValues: { stockQuantity: 4 },
        snapshot: null,
      },
    });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("UNDONE");
    expect(fixture.part.stockQuantity).toBe(4);
    expect(fixture.movements[0]).toMatchObject({ quantity: -6 });
    const importBatchRecord = (
      fixture.db as unknown as {
        importBatchRecord: { findMany: ReturnType<typeof vi.fn> };
      }
    ).importBatchRecord;
    const lineageQuery = importBatchRecord.findMany.mock.calls[0]?.[0] as {
      select: { stockMutation?: boolean; writeOrder?: boolean };
      where: {
        entity?: { in?: string[] };
        OR?: Record<string, unknown>[];
        stockMutation?: boolean;
        writeOrder?: { gt?: bigint };
        writtenAt?: unknown;
      };
    };
    expect(lineageQuery.select.stockMutation).toBe(true);
    expect(lineageQuery.select.writeOrder).toBe(true);
    expect(lineageQuery.where.stockMutation).toBeUndefined();
    expect(lineageQuery.where.entity).toEqual({ in: ["part", "repair"] });
    expect(lineageQuery.where.writtenAt).toBeUndefined();
    expect(lineageQuery.where.writeOrder?.gt).toBeDefined();
    expect(lineageQuery.where.OR).toEqual([
      { undoState: null },
      { undoState: { notIn: ["undone"] } },
    ]);
  });

  it("ordena donos de serviços pelo writeOrder mesmo com writtenAt igual", async () => {
    const writtenAt = new Date("2026-01-02T00:00:01Z");
    const fixture = undoDb({
      current: {
        category: "Ecrã",
        code: "R000001",
        defaultPrice: 30,
        id: "repair-1",
        isActive: true,
        name: "Troca de ecrã",
        updatedAt: writtenAt,
        warrantyDays: 365,
      },
      laterImportRecords: [
        {
          action: "update",
          batchId: "batch-2",
          entity: "repair",
          id: "line-2",
          mutationValues: { defaultPrice: 30 },
          recordId: "repair-1",
          sequence: 1,
          writeOrder: 11,
          writtenAt,
        },
      ],
      record: {
        action: "update",
        entity: "repair",
        mutationValues: { defaultPrice: 20 },
        previousValues: { defaultPrice: 10 },
        recordId: "repair-1",
        writeOrder: 10,
        writtenAt,
      },
    });
    await expect(
      undoImportBatch(fixture.db, "batch-1", "owner-1")
    ).rejects.toMatchObject({ code: "IMPORT_UNDO_NEWER_FIRST" });
  });

  it("aplica posse por campo também aos serviços", async () => {
    const fixture = undoDb({
      current: {
        category: "Ecrã",
        code: "R000001",
        defaultPrice: 30,
        id: "repair-1",
        isActive: true,
        name: "Troca de ecrã",
        updatedAt: new Date("2026-01-02T00:00:00Z"),
        warrantyDays: 400,
      },
      laterImportRecords: [
        {
          action: "update",
          batchId: "batch-2",
          batchStatus: "PARTIALLY_UNDONE",
          entity: "repair",
          id: "line-2",
          mutationValues: { defaultPrice: 30 },
          recordId: "repair-1",
          sequence: 1,
          writeOrder: 11,
          writtenAt: new Date("2026-01-02T00:00:02Z"),
        },
      ],
      record: {
        action: "update",
        entity: "repair",
        mutationValues: { defaultPrice: 20, warrantyDays: 400 },
        previousValues: { defaultPrice: 10, warrantyDays: 365 },
        recordId: "repair-1",
        writeOrder: 10,
      },
    });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(fixture.repair.defaultPrice).toBe(30);
    expect(fixture.repair.warrantyDays).toBe(365);
  });

  it("repõe a proveniência temporal quando a reversão é a última escrita", async () => {
    const beforeImport = new Date("2026-01-02T00:00:00Z");
    const importedAt = new Date("2026-01-02T00:00:01Z");
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        defaultPrice: 20,
        id: "part-1",
        updatedAt: importedAt,
      },
      record: {
        action: "update",
        mutationValues: { defaultPrice: 20 },
        previousValues: {
          [IMPORT_UNDO_PROVENANCE_KEY]: {
            mutationUpdatedAt: importedAt.toISOString(),
            previousUpdatedAt: beforeImport.toISOString(),
          },
          defaultPrice: 10,
        },
      },
    });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("UNDONE");
    expect(fixture.part.defaultPrice).toBe(10);
    expect(fixture.part.updatedAt).toEqual(beforeImport);
  });

  it("permite apagar uma criação depois de uma reversão posterior completa", async () => {
    const createdAt = new Date("2026-01-02T00:00:00Z");
    const creationWrittenAt = new Date("2026-01-02T00:00:01Z");
    const mutationAt = new Date("2026-01-02T00:00:02Z");
    const reversal = undoDb({
      current: {
        ...createdPartSnapshot,
        defaultPrice: 20,
        id: "part-1",
        updatedAt: mutationAt,
      },
      record: {
        action: "update",
        batchId: "batch-2",
        mutationValues: { defaultPrice: 20 },
        previousValues: {
          [IMPORT_UNDO_PROVENANCE_KEY]: {
            mutationUpdatedAt: mutationAt.toISOString(),
            previousUpdatedAt: createdAt.toISOString(),
          },
          defaultPrice: 10,
        },
        writeOrder: 11,
        writtenAt: mutationAt,
      },
    });
    const reversalResult = await undoImportBatch(
      reversal.db,
      "batch-1",
      "owner-1"
    );
    expect(reversalResult.status).toBe("UNDONE");
    expect(reversal.part.updatedAt).toEqual(createdAt);

    const creation = undoDb({
      current: { ...reversal.part },
      laterImportRecords: [
        {
          action: "update",
          batchId: "batch-2",
          entity: "part",
          id: "line-later-reversed",
          mutationFields: [],
          mutationValues: null,
          recordId: "part-1",
          sequence: 1,
          undoState: "undone",
          writeOrder: 11,
          writtenAt: mutationAt,
        },
      ],
      record: {
        action: "create",
        snapshot: createdPartSnapshot,
        writeOrder: 10,
        writtenAt: creationWrittenAt,
      },
    });
    const result = await undoImportBatch(creation.db, "batch-1", "owner-1");
    expect(result.status).toBe("UNDONE");
    expect(result.deleted).toBe(1);
    expect(creation.deleted()).toBe(true);
  });

  it("não avança o updatedAt nas escritas feitas pelo undo", async () => {
    const beforeImport = new Date("2026-01-02T00:00:00Z");
    const importedAt = new Date("2026-01-02T00:00:01Z");
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        defaultPrice: 20,
        id: "part-1",
        updatedAt: importedAt,
      },
      record: {
        action: "update",
        mutationValues: { defaultPrice: 20 },
        previousValues: {
          [IMPORT_UNDO_PROVENANCE_KEY]: {
            mutationUpdatedAt: importedAt.toISOString(),
            previousUpdatedAt: beforeImport.toISOString(),
          },
          defaultPrice: 10,
        },
      },
    });
    await undoImportBatch(fixture.db, "batch-1", "owner-1");
    const firstWrite = fixture.mocks.partsCatalog.updateMany.mock
      .calls[0]?.[0] as { data: Record<string, unknown> };
    expect(firstWrite.data).toMatchObject({
      defaultPrice: 10,
      updatedAt: importedAt,
    });
  });

  it("desfaz atualizações disjoint do mesmo lote pela ordem inversa e apaga a criação", async () => {
    const createdAt = new Date("2026-01-02T00:00:00Z");
    const createWrittenAt = new Date("2026-01-02T00:00:00.500Z");
    const priceMutationAt = new Date("2026-01-02T00:00:01Z");
    const reorderMutationAt = new Date("2026-01-02T00:00:02Z");
    const updateRecord = (
      id: string,
      sequence: number,
      field: "defaultPrice" | "reorderLevel",
      mutation: number,
      previous: number,
      previousUpdatedAt: Date,
      mutationUpdatedAt: Date
    ) => ({
      action: "update",
      batchId: "batch-1",
      entity: "part",
      id,
      mutationFields: [field],
      mutationValues: { [field]: mutation },
      previousValues: {
        [IMPORT_UNDO_PROVENANCE_KEY]: {
          mutationUpdatedAt: mutationUpdatedAt.toISOString(),
          previousUpdatedAt: previousUpdatedAt.toISOString(),
        },
        [field]: previous,
      },
      recordId: "part-1",
      rowNo: sequence + 1,
      sequence,
      undoState: null,
      writeOrder: sequence,
      writtenAt: mutationUpdatedAt,
    });
    const fixture = undoDb({
      additionalRecords: [
        updateRecord(
          "line-price",
          2,
          "defaultPrice",
          20,
          10,
          createdAt,
          priceMutationAt
        ),
        updateRecord(
          "line-reorder",
          3,
          "reorderLevel",
          2,
          0,
          priceMutationAt,
          reorderMutationAt
        ),
      ],
      current: {
        ...createdPartSnapshot,
        defaultPrice: 20,
        id: "part-1",
        reorderLevel: 2,
        updatedAt: reorderMutationAt,
      },
      record: {
        action: "create",
        snapshot: createdPartSnapshot,
        writeOrder: 1,
        writtenAt: createWrittenAt,
      },
    });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("UNDONE");
    expect(result.deleted).toBe(1);
    expect(fixture.deleted()).toBe(true);
  });

  it("colapsa proveniência de importações disjoint já revertidas", async () => {
    const createdAt = new Date("2026-01-02T00:00:00Z");
    const priceMutationAt = new Date("2026-01-02T00:00:01Z");
    const reorderMutationAt = new Date("2026-01-02T00:00:02Z");
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        id: "part-1",
        reorderLevel: 2,
        updatedAt: reorderMutationAt,
      },
      laterImportRecords: [
        {
          action: "update",
          batchId: "batch-price",
          entity: "part",
          id: "line-price-reversed",
          mutationFields: [],
          mutationUpdatedAt: priceMutationAt,
          mutationValues: null,
          previousUpdatedAt: createdAt,
          recordId: "part-1",
          sequence: 1,
          undoState: "undone",
          writeOrder: 11,
          writtenAt: priceMutationAt,
        },
      ],
      record: {
        action: "update",
        mutationValues: { reorderLevel: 2 },
        previousValues: {
          [IMPORT_UNDO_PROVENANCE_KEY]: {
            mutationUpdatedAt: reorderMutationAt.toISOString(),
            previousUpdatedAt: priceMutationAt.toISOString(),
          },
          reorderLevel: 0,
        },
        writeOrder: 12,
        writtenAt: reorderMutationAt,
      },
    });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("UNDONE");
    expect(fixture.part.reorderLevel).toBe(0);
    expect(fixture.part.updatedAt).toEqual(createdAt);

    const creation = undoDb({
      current: { ...fixture.part },
      record: {
        action: "create",
        snapshot: createdPartSnapshot,
        writtenAt: new Date("2026-01-02T00:00:00.500Z"),
      },
    });
    const creationResult = await undoImportBatch(
      creation.db,
      "batch-1",
      "owner-1"
    );
    expect(creationResult.status).toBe("UNDONE");
    expect(creation.deleted()).toBe(true);
  });

  it("ignora linhas só de stock ao colapsar proveniência já revertida", async () => {
    const createdAt = new Date("2026-01-02T00:00:00Z");
    const priceMutationAt = new Date("2026-01-02T00:00:01Z");
    const reorderMutationAt = new Date("2026-01-02T00:00:02Z");
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        id: "part-1",
        reorderLevel: 2,
        updatedAt: reorderMutationAt,
      },
      laterImportRecords: [
        {
          action: "update",
          batchId: "batch-price",
          entity: "part",
          id: "line-price-reversed",
          mutationFields: [],
          mutationUpdatedAt: priceMutationAt,
          mutationValues: null,
          previousUpdatedAt: createdAt,
          recordId: "part-1",
          sequence: 1,
          undoState: "undone",
          writeOrder: 11,
          writtenAt: priceMutationAt,
        },
        {
          action: "update",
          batchId: "batch-stock",
          entity: "part",
          id: "line-stock-reversed",
          mutationFields: [],
          mutationUpdatedAt: priceMutationAt,
          mutationValues: null,
          previousUpdatedAt: priceMutationAt,
          recordId: "part-1",
          sequence: 1,
          undoState: "undone",
          writeOrder: 12,
          writtenAt: priceMutationAt,
        },
      ],
      record: {
        action: "update",
        mutationValues: { reorderLevel: 2 },
        previousValues: {
          [IMPORT_UNDO_PROVENANCE_KEY]: {
            mutationUpdatedAt: reorderMutationAt.toISOString(),
            previousUpdatedAt: priceMutationAt.toISOString(),
          },
          reorderLevel: 0,
        },
        writeOrder: 13,
        writtenAt: reorderMutationAt,
      },
    });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("UNDONE");
    expect(fixture.part.reorderLevel).toBe(0);
    expect(fixture.part.updatedAt).toEqual(createdAt);

    const creation = undoDb({
      current: { ...fixture.part },
      record: {
        action: "create",
        snapshot: createdPartSnapshot,
        writtenAt: new Date("2026-01-02T00:00:00.500Z"),
      },
    });
    const creationResult = await undoImportBatch(
      creation.db,
      "batch-1",
      "owner-1"
    );
    expect(creationResult.status).toBe("UNDONE");
    expect(creation.deleted()).toBe(true);
  });

  it("segue cadeias de proveniência revertidas com mais de 100 escritas", async () => {
    const timestampAt = (step: number) =>
      new Date(Date.parse("2026-01-02T00:00:00Z") + step * 1000);
    const reorderMutationAt = timestampAt(102);
    const priceRows = Array.from({ length: 101 }, (_, index) => {
      const step = index + 1;
      return {
        action: "update",
        batchId: `batch-price-${step}`,
        entity: "part",
        id: `line-price-${step}`,
        mutationFields: [],
        mutationUpdatedAt: timestampAt(step),
        mutationValues: null,
        previousUpdatedAt: timestampAt(step - 1),
        recordId: "part-1",
        sequence: 1,
        undoState: "undone",
        writeOrder: step,
        writtenAt: timestampAt(step),
      };
    });
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        id: "part-1",
        reorderLevel: 2,
        updatedAt: reorderMutationAt,
      },
      laterImportRecords: priceRows,
      record: {
        action: "update",
        mutationValues: { reorderLevel: 2 },
        previousValues: {
          [IMPORT_UNDO_PROVENANCE_KEY]: {
            mutationUpdatedAt: reorderMutationAt.toISOString(),
            previousUpdatedAt: timestampAt(101).toISOString(),
          },
          reorderLevel: 0,
        },
        writeOrder: 102,
        writtenAt: reorderMutationAt,
      },
    });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("UNDONE");
    expect(fixture.part.updatedAt).toEqual(timestampAt(0));
  });

  it("não apaga uma criação de catálogo depois de edição manual revertida", async () => {
    const createWrittenAt = new Date("2026-01-02T00:00:01Z");
    const beforeMutationAt = new Date("2026-01-02T00:00:01Z");
    const mutationAt = new Date("2026-01-02T00:00:02Z");
    const manualAt = new Date("2026-01-02T00:00:04Z");
    const fixture = undoDb({
      additionalRecords: [
        {
          action: "update",
          batchId: "batch-1",
          entity: "part",
          id: "line-update",
          mutationFields: ["defaultPrice"],
          mutationValues: { defaultPrice: 20 },
          previousValues: {
            [IMPORT_UNDO_PROVENANCE_KEY]: {
              mutationUpdatedAt: mutationAt.toISOString(),
              previousUpdatedAt: beforeMutationAt.toISOString(),
            },
            defaultPrice: 10,
          },
          recordId: "part-1",
          rowNo: 3,
          sequence: 2,
          undoState: null,
          writeOrder: 2,
          writtenAt: mutationAt,
        },
      ],
      current: {
        ...createdPartSnapshot,
        defaultPrice: 20,
        id: "part-1",
        stockQuantity: 4,
        updatedAt: manualAt,
      },
      record: {
        action: "create",
        snapshot: { ...createdPartSnapshot, stockQuantity: 4 },
        writeOrder: 1,
        writtenAt: createWrittenAt,
      },
    });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(result.deleted).toBe(0);
    expect(fixture.deleted()).toBe(false);
    expect(fixture.part.defaultPrice).toBe(10);
    expect(fixture.part.updatedAt).toEqual(manualAt);
  });

  it("não esconde uma edição manual revertida para os mesmos valores", async () => {
    const beforeImport = new Date("2026-01-02T00:00:00Z");
    const importedAt = new Date("2026-01-02T00:00:01Z");
    const manualAt = new Date("2026-01-02T00:00:03Z");
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        defaultPrice: 10,
        id: "part-1",
        updatedAt: manualAt,
      },
      record: {
        action: "update",
        mutationValues: { defaultPrice: 20 },
        previousValues: {
          [IMPORT_UNDO_PROVENANCE_KEY]: {
            mutationUpdatedAt: importedAt.toISOString(),
            previousUpdatedAt: beforeImport.toISOString(),
          },
          defaultPrice: 10,
        },
      },
    });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("UNDONE");
    expect(fixture.part.defaultPrice).toBe(10);
    expect(fixture.part.updatedAt).toEqual(manualAt);
  });

  it("mantém a posse de uma linha bloqueada do mesmo lote", async () => {
    const chainedUpdate = (
      id: string,
      sequence: number,
      mutation: number,
      previous: number,
      rowNo: number
    ) => ({
      action: "update",
      batchId: "batch-1",
      createdAt: new Date("2026-01-02T00:00:00Z"),
      entity: "part",
      id,
      mutationFields: ["defaultPrice"],
      mutationValues: { defaultPrice: mutation },
      previousValues: { defaultPrice: previous },
      recordId: "part-1",
      rowNo,
      sequence,
      snapshot: null,
      undoState: null,
      writeOrder: sequence,
      writtenAt: new Date("2026-01-02T00:00:01Z"),
    });
    const fixture = undoDb({
      additionalRecords: [
        chainedUpdate("line-b", 2, 30, 20, 3),
        chainedUpdate("line-c", 3, 40, 30, 4),
      ],
      current: {
        ...createdPartSnapshot,
        defaultPrice: 20,
        id: "part-1",
        updatedAt: new Date("2026-01-02T00:00:04Z"),
      },
      record: chainedUpdate("line-a", 1, 20, 10, 2),
    });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(result.changed).toHaveLength(3);
    expect(fixture.part.defaultPrice).toBe(20);
  });

  it("bloqueia catálogo em ordem estável antes de carregar a posse", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        defaultPrice: 20,
        id: "part-1",
      },
      record: {
        action: "update",
        mutationValues: { defaultPrice: 20 },
        previousValues: { defaultPrice: 10 },
      },
    });
    await undoImportBatch(fixture.db, "batch-1", "owner-1");
    const rawMock = fixture.mocks.$queryRawUnsafe;
    const prelockIndex = rawMock.mock.calls.findIndex(
      ([sql]) =>
        typeof sql === "string" &&
        sql.includes('FROM "parts_catalog"') &&
        sql.includes("ANY($1::text[])") &&
        sql.includes('ORDER BY "id"') &&
        sql.includes("FOR UPDATE")
    );
    expect(prelockIndex).toBeGreaterThanOrEqual(0);
    const firstOwnershipRead =
      fixture.mocks.importBatchRecord.findMany.mock.invocationCallOrder[0];
    expect(rawMock.mock.invocationCallOrder[prelockIndex]).toBeLessThan(
      firstOwnershipRead
    );
  });

  it("carrega metadados de catálogo uma vez por lote, não uma vez por linha", async () => {
    const extraRecords = Array.from({ length: 20 }, (_, index) => ({
      action: "update",
      batchId: "batch-1",
      createdAt: new Date("2026-01-02T00:00:00Z"),
      entity: "part",
      id: `line-extra-${index}`,
      mutationFields: ["code"],
      mutationValues: { code: `P${index}` },
      previousValues: { code: `Q${index}` },
      recordId: "part-1",
      rowNo: index + 3,
      sequence: index + 2,
      snapshot: null,
      undoState: null,
      writeOrder: index + 2,
      writtenAt: new Date("2026-01-02T00:00:01Z"),
    }));
    const fixture = undoDb({
      additionalRecords: extraRecords,
      current: {
        ...createdPartSnapshot,
        id: "part-1",
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
      record: {
        action: "update",
        mutationValues: { code: "P-first" },
        previousValues: { code: "Q-first" },
        writeOrder: 1,
      },
    });
    await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(fixture.mocks.importBatchRecord.findMany).toHaveBeenCalledTimes(2);
  });

  it("remove o stock dos campos pertencentes à linha quando só o preço fica bloqueado", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        defaultPrice: 999,
        id: "part-1",
        stockQuantity: 10,
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
      record: {
        action: "update",
        mutationValues: { defaultPrice: 20, stockQuantity: 10 },
        previousValues: { defaultPrice: 10, stockQuantity: 4 },
        snapshot: null,
      },
    });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(result.partiallyRestored).toBe(1);
    const recordUpdate = (
      fixture.db as unknown as {
        importBatchRecord: { update: ReturnType<typeof vi.fn> };
      }
    ).importBatchRecord.update;
    expect(recordUpdate).toHaveBeenCalledWith({
      data: { mutationFields: ["defaultPrice"] },
      where: { id: fixture.batchRecord.id },
    });
  });

  it("não fixa um resultado terminal quando a base de dados falha durante a reversão", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        id: "part-1",
        stockQuantity: 10,
        updatedAt: new Date("2026-01-02T00:00:00Z"),
      },
      record: {
        action: "update",
        mutationValues: { stockQuantity: 10 },
        previousValues: { stockQuantity: 4 },
        snapshot: null,
      },
    });
    const db = fixture.db as unknown as {
      importBatch: { update: ReturnType<typeof vi.fn> };
      partsCatalog: { updateMany: ReturnType<typeof vi.fn> };
    };
    db.partsCatalog.updateMany.mockImplementationOnce(() =>
      Promise.reject(new Error("database offline"))
    );
    await expect(
      undoImportBatch(fixture.db, "batch-1", "owner-1")
    ).rejects.toThrow("database offline");
    expect(db.importBatch.update).not.toHaveBeenCalled();
  });
});

function sameBatchCreateUpdateUndoDb() {
  const createdSnapshot = {
    ...createdPartSnapshot,
    stockQuantity: 4,
  };
  const part = {
    ...createdSnapshot,
    id: "part-1",
    stockQuantity: 10,
    updatedAt: new Date("2026-01-02T00:00:03Z"),
  };
  const createRecord = {
    action: "create",
    batchId: "batch-1",
    createdAt: new Date("2026-01-02T00:00:04Z"),
    entity: "part",
    id: "line-create",
    mutationValues: null,
    previousValues: null,
    recordId: "part-1",
    rowNo: 2,
    sequence: 1,
    snapshot: createdSnapshot,
    writtenAt: new Date("2026-01-02T00:00:01Z"),
  };
  const updateRecord = {
    action: "update",
    batchId: "batch-1",
    createdAt: new Date("2026-01-02T00:00:04Z"),
    entity: "part",
    id: "line-update",
    mutationValues: { stockQuantity: 10 },
    previousValues: {
      [IMPORT_UNDO_PROVENANCE_KEY]: {
        mutationUpdatedAt: "2026-01-02T00:00:03.000Z",
        previousUpdatedAt: "2026-01-02T00:00:01.000Z",
      },
      stockQuantity: 4,
    },
    recordId: "part-1",
    rowNo: 3,
    sequence: 2,
    snapshot: null,
    writtenAt: new Date("2026-01-02T00:00:02Z"),
  };
  const movements: Record<string, unknown>[] = [];
  let deleted = false;
  const zeroCount = vi.fn(async () => 0);
  const db = {
    $executeRaw: vi.fn(async () => 0),
    $executeRawUnsafe: vi.fn(async () => 0),
    $queryRawUnsafe: vi.fn(async () => []),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
    auditLog: { create: vi.fn(async () => ({})) },
    importBatch: {
      findUnique: vi.fn(async () => ({
        createdAt: new Date(),
        entity: "parts",
        id: "batch-1",
        records: [createRecord, updateRecord],
        status: "COMPLETED",
      })),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    importBatchRecord: {
      findMany: vi.fn(async () => []),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    businessMessage: { count: zeroCount },
    commercialAgreement: { count: zeroCount },
    inboxConversation: { count: zeroCount },
    job: { count: zeroCount },
    jobPart: { count: zeroCount },
    purchaseOrder: { count: zeroCount },
    sale: { count: zeroCount },
    saleItem: { count: zeroCount },
    supplier: { count: zeroCount },
    supplierInvoiceLine: { count: zeroCount },
    supplierPartReference: { count: zeroCount },
    supplierRma: { count: zeroCount },
    supportTicket: { count: zeroCount },
    tradeIn: { count: zeroCount },
    partsCatalog: {
      deleteMany: vi.fn(() => {
        deleted = true;
        return Promise.resolve({ count: 1 });
      }),
      findMany: vi.fn(async () => [
        { externalRef: part.externalRef, id: "part-1" },
      ]),
      findUnique: vi.fn(async () => (deleted ? null : { ...part })),
      updateMany: vi.fn((args: { data: Record<string, unknown> }) => {
        Object.assign(part, args.data);
        if (!("updatedAt" in args.data)) {
          part.updatedAt = new Date("2026-01-02T00:00:05Z");
        }
        return Promise.resolve({ count: 1 });
      }),
    },
    stockMovement: {
      count: vi.fn(async () => 0),
      create: vi.fn((args: { data: Record<string, unknown> }) => {
        movements.push(args.data);
        return Promise.resolve({});
      }),
    },
  };
  return {
    db: db as never,
    deleted: () => deleted,
    movements,
    part,
  };
}

function jobUndoDb(
  noteCount: number,
  deleteCount = 1,
  externalRepairCount = 0,
  warrantyReturnCount = 0
) {
  const job = {
    customerId: "customer-1",
    deviceId: "device-1",
    externalRef: null,
    jobCode: "J000001",
    reportedProblem: "Ecrã partido fictício",
    status: "INTAKE",
    updatedAt: new Date("2026-01-02T00:00:01Z"),
  };
  const batchRecord = {
    action: "create",
    batchId: "batch-job",
    createdAt: new Date("2026-01-02T00:00:02Z"),
    entity: "job",
    id: "line-job",
    mutationValues: null,
    previousValues: null,
    recordId: "job-1",
    rowNo: 2,
    sequence: 1,
    snapshot: {
      customerId: "customer-1",
      deviceId: "device-1",
      externalRef: null,
      jobCode: "J000001",
      reportedProblem: "Ecrã partido fictício",
      status: "INTAKE",
    },
    writtenAt: new Date("2026-01-02T00:00:01Z"),
  };
  const zeroCount = vi.fn(async () => 0);
  const db = {
    $executeRawUnsafe: vi.fn(async () => 0),
    $queryRawUnsafe: vi.fn(async () => []),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
    auditLog: {
      create: vi.fn(async () => ({})),
      findMany: vi.fn(async () => [{ id: "audit-1" }]),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    importBatch: {
      findUnique: vi.fn(async () => ({
        createdAt: new Date(),
        entity: "jobs-open",
        id: "batch-job",
        records: [batchRecord],
        status: "COMPLETED",
      })),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    importBatchRecord: {
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    job: {
      count: vi.fn(async () => warrantyReturnCount),
      deleteMany: vi.fn(async () => ({ count: deleteCount })),
      findUnique: vi.fn(async () => job),
    },
    businessMessageLink: { count: zeroCount },
    jobNote: { count: vi.fn(async () => noteCount) },
    jobPart: { count: zeroCount },
    jobPartsWaiting: { count: zeroCount },
    jobPhoto: { count: zeroCount },
    jobQuote: { count: zeroCount },
    jobReferral: { count: zeroCount },
    jobRepair: { count: zeroCount },
    payment: { count: zeroCount },
    returnClaim: { count: zeroCount },
    botInboundReceipt: { count: zeroCount },
    externalRepair: { count: vi.fn(async () => externalRepairCount) },
    intakeRequest: { count: zeroCount },
    purchaseOrder: { count: zeroCount },
    supplierRma: { count: zeroCount },
    workshopTask: { count: zeroCount },
  };
  return { db: db as never };
}

describe("proteção de dados posteriores ao lote", () => {
  it("desfaz uma atualização do próprio lote antes de apagar o artigo criado", async () => {
    const fixture = sameBatchCreateUpdateUndoDb();
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("UNDONE");
    expect(result.restored).toBe(1);
    expect(result.deleted).toBe(1);
    expect(fixture.deleted()).toBe(true);
    expect(fixture.movements.map((row) => row.quantity)).toEqual([-6, -4]);
  });

  it("não apaga um artigo do próprio lote quando o custo foi editado depois", async () => {
    const fixture = sameBatchCreateUpdateUndoDb();
    Object.assign(fixture.part, { costPrice: 25 });
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(result.restored).toBe(1);
    expect(result.deleted).toBe(0);
    expect(result.changed).toEqual([
      { entity: "part", recordId: "part-1", rowNo: 2 },
    ]);
    expect(fixture.deleted()).toBe(false);
    expect(fixture.movements.map((row) => row.quantity)).toEqual([-6]);
  });

  it("não apaga um artigo criado quando um lote posterior ainda é dono do stock", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        id: "part-1",
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
      laterImportRecords: [
        {
          action: "update",
          batchId: "batch-2",
          batchStatus: "PARTIALLY_UNDONE",
          entity: "part",
          id: "line-2",
          mutationValues: { stockQuantity: 15 },
          recordId: "part-1",
          stockMutation: true,
          sequence: 1,
          undoState: "changed-after-import",
          writtenAt: new Date("2026-01-02T00:00:02Z"),
        },
      ],
      record: { snapshot: createdPartSnapshot },
    });

    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");

    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(result.changed).toEqual([
      { entity: "part", recordId: "part-1", rowNo: 2 },
    ]);
    expect(fixture.deleted()).toBe(false);
  });

  it("exige desfazer primeiro um lote posterior ativo antes de apagar o artigo", async () => {
    const laterOwner = {
      action: "update",
      batchId: "batch-2",
      batchStatus: "COMPLETED",
      entity: "part",
      id: "line-2",
      mutationValues: { stockQuantity: 15 },
      recordId: "part-1",
      sequence: 1,
      stockMutation: true,
      undoState: null as string | null,
      writtenAt: new Date("2026-01-02T00:00:02Z"),
    };
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        id: "part-1",
        stockQuantity: 15,
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
      laterImportRecords: [laterOwner],
      record: { snapshot: createdPartSnapshot },
    });

    await expect(
      undoImportBatch(fixture.db, "batch-1", "owner-1")
    ).rejects.toMatchObject({ code: "IMPORT_UNDO_NEWER_FIRST" });
    expect(fixture.mocks.importBatch.update).not.toHaveBeenCalled();

    laterOwner.undoState = "undone";
    fixture.part.stockQuantity = createdPartSnapshot.stockQuantity;
    const retry = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(retry).toMatchObject({ deleted: 1, status: "UNDONE" });
  });

  it("não apaga um artigo importado que já entrou numa venda ou reparação", async () => {
    const fixture = undoDb({
      current: {
        ...createdPartSnapshot,
        id: "part-1",
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
      record: { snapshot: createdPartSnapshot },
    });
    const db = fixture.db as unknown as {
      partsCatalog: { deleteMany: ReturnType<typeof vi.fn> };
      saleItem: { count: ReturnType<typeof vi.fn> };
    };
    db.saleItem.count.mockResolvedValueOnce(1);
    const result = await undoImportBatch(fixture.db, "batch-1", "owner-1");
    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(result.changed).toEqual([
      { entity: "part", recordId: "part-1", rowNo: 2 },
    ]);
    expect(db.partsCatalog.deleteMany).not.toHaveBeenCalled();
    const raw = (
      fixture.db as unknown as {
        $queryRawUnsafe: ReturnType<typeof vi.fn>;
      }
    ).$queryRawUnsafe;
    expect(raw).toHaveBeenCalledWith(
      expect.stringContaining('FROM "parts_catalog"'),
      "part-1"
    );
  });

  it("não apaga uma reparação importada que recebeu uma nota depois", async () => {
    const fixture = jobUndoDb(1);
    const db = fixture.db as {
      auditLog: { updateMany: ReturnType<typeof vi.fn> };
      job: { deleteMany: ReturnType<typeof vi.fn> };
    };
    const result = await undoImportBatch(fixture.db, "batch-job", "owner-1");
    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(result.changed).toEqual([
      { entity: "job", recordId: "job-1", rowNo: 2 },
    ]);
    expect(
      (
        fixture.db as unknown as {
          jobNote: { count: ReturnType<typeof vi.fn> };
        }
      ).jobNote.count
    ).toHaveBeenCalledWith({ where: { jobId: "job-1" } });
    expect(db.job.deleteMany).not.toHaveBeenCalled();
    expect(db.auditLog.updateMany).not.toHaveBeenCalled();
  });

  it("não apaga uma reparação importada com uma devolução de garantia", async () => {
    const fixture = jobUndoDb(0, 1, 0, 1);
    const db = fixture.db as unknown as {
      job: {
        count: ReturnType<typeof vi.fn>;
        deleteMany: ReturnType<typeof vi.fn>;
      };
    };

    const result = await undoImportBatch(fixture.db, "batch-job", "owner-1");

    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(db.job.count).toHaveBeenCalledWith({
      where: { warrantyForJobId: "job-1" },
    });
    expect(db.job.deleteMany).not.toHaveBeenCalled();
  });

  it("não apaga uma reparação importada com reparação externa associada", async () => {
    const fixture = jobUndoDb(0, 1, 1);
    const db = fixture.db as unknown as {
      job: { deleteMany: ReturnType<typeof vi.fn> };
    };

    const result = await undoImportBatch(fixture.db, "batch-job", "owner-1");

    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(db.job.deleteMany).not.toHaveBeenCalled();
  });

  it("não desliga auditoria quando a eliminação condicional da reparação falha", async () => {
    const fixture = jobUndoDb(0, 0);
    const db = fixture.db as {
      auditLog: { updateMany: ReturnType<typeof vi.fn> };
    };
    const result = await undoImportBatch(fixture.db, "batch-job", "owner-1");
    expect(result.status).toBe("PARTIALLY_UNDONE");
    expect(db.auditLog.updateMany).toHaveBeenNthCalledWith(1, {
      data: { jobId: null },
      where: { jobId: "job-1" },
    });
    expect(db.auditLog.updateMany).toHaveBeenNthCalledWith(2, {
      data: { jobId: "job-1" },
      where: { id: { in: ["audit-1"] } },
    });
  });

  it("devolve o resultado persistido quando o lote já está desfeito", async () => {
    const updateRecord = vi.fn(async () => ({}));
    const stored = {
      changed: [{ entity: "part", recordId: "part-1", rowNo: 2 }],
      deleted: 3,
      partiallyRestored: 1,
      restored: 2,
      status: "PARTIALLY_UNDONE",
    };
    const db = {
      $executeRawUnsafe: vi.fn(async () => 0),
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
      importBatch: {
        findUnique: vi.fn(async () => ({
          entity: "parts",
          id: "batch-1",
          records: [],
          status: "PARTIALLY_UNDONE",
          undoResult: stored,
        })),
      },
      importBatchRecord: { update: updateRecord },
    };
    const result = await undoImportBatch(db as never, "batch-1", "owner-1");
    expect(result).toMatchObject({
      changed: stored.changed,
      deleted: 3,
      partiallyRestored: 1,
      restored: 2,
      status: "PARTIALLY_UNDONE",
    });
    expect(updateRecord).not.toHaveBeenCalled();
  });

  it("revalida o prazo depois de bloquear a linhagem e antes de ler payloads", async () => {
    vi.useFakeTimers();
    try {
      const start = new Date("2026-02-01T00:00:00Z");
      vi.setSystemTime(start);
      const createdAt = new Date(
        start.getTime() - 30 * 24 * 60 * 60 * 1000 + 1000
      );
      const updateBatch = vi.fn(async () => ({}));
      const db = {
        $executeRawUnsafe: vi.fn(async () => 0),
        $queryRawUnsafe: vi.fn((query: string) => {
          if (query.includes('WHERE "batchId" = $1')) {
            vi.setSystemTime(new Date(start.getTime() + 2000));
          }
          return Promise.resolve([]);
        }),
        $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
        importBatch: {
          findUnique: vi.fn(async () => ({
            createdAt,
            entity: "parts",
            id: "batch-expiring",
            records: [
              { entity: "job", recordId: "job-1" },
              { entity: "customer", recordId: "customer-1" },
            ],
            status: "COMPLETED",
          })),
          update: updateBatch,
          updateMany: vi.fn(async () => ({ count: 1 })),
        },
      };
      await expect(
        undoImportBatch(db as never, "batch-expiring", "owner-1")
      ).rejects.toMatchObject({ code: "IMPORT_UNDO_EXPIRED" });
      expect(db.importBatch.findUnique).toHaveBeenCalledTimes(1);
      expect(updateBatch).not.toHaveBeenCalled();
      const calls = db.$queryRawUnsafe.mock.calls;
      const lockIndex = (table: string) =>
        calls.findIndex(
          ([query]) =>
            typeof query === "string" &&
            query.includes(`FROM "${table}"`) &&
            query.includes("FOR UPDATE")
        );
      const jobLock = lockIndex("jobs");
      const customerLock = lockIndex("customers");
      const lineageLock = lockIndex("import_batch_records");
      expect(jobLock).toBeGreaterThanOrEqual(0);
      expect(customerLock).toBeGreaterThanOrEqual(0);
      expect(lineageLock).toBeGreaterThanOrEqual(0);
      expect(db.$queryRawUnsafe.mock.invocationCallOrder[jobLock]).toBeLessThan(
        db.$queryRawUnsafe.mock.invocationCallOrder[customerLock]
      );
      expect(
        db.$queryRawUnsafe.mock.invocationCallOrder[customerLock]
      ).toBeLessThan(db.$queryRawUnsafe.mock.invocationCallOrder[lineageLock]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("devolve o resultado persistido quando perde a corrida de undo", async () => {
    const stored = {
      changed: [],
      deleted: 1,
      partiallyRestored: 0,
      restored: 2,
      status: "UNDONE",
    };
    let reads = 0;
    const db = {
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
      importBatch: {
        findUnique: vi.fn(() => {
          reads += 1;
          if (reads === 1) {
            return Promise.resolve({
              createdAt: new Date(),
              entity: "parts",
              id: "batch-1",
              records: [],
              status: "COMPLETED",
            });
          }
          return Promise.resolve({ status: "UNDONE", undoResult: stored });
        }),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
    };
    const result = await undoImportBatch(db as never, "batch-1", "owner-1");
    expect(result).toMatchObject({
      batchId: "batch-1",
      deleted: 1,
      restored: 2,
      status: "UNDONE",
    });
    expect(db.importBatch.updateMany).toHaveBeenCalledWith({
      data: { status: "RUNNING" },
      where: { id: "batch-1", status: { in: ["COMPLETED", "FAILED"] } },
    });
  });

  it("marca lotes RUNNING interrompidos como FAILED ao reiniciar", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    await failInterruptedImportBatches({
      importBatch: { updateMany },
    } as never);
    expect(updateMany).toHaveBeenCalledWith({
      data: { status: "FAILED" },
      where: { status: "RUNNING" },
    });
  });
});
