import { AuditAction } from "@generated/client";
import { describe, expect, it, vi } from "vitest";
import { undoImportBatch } from "../services/import-batches.service.js";
import { previewParts } from "../services/import-catalog.service.js";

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

function undoDb(options: {
  current: Record<string, unknown>;
  record: Record<string, unknown>;
}) {
  const movements: Record<string, unknown>[] = [];
  const audit: Record<string, unknown>[] = [];
  let deleted = false;
  const part = { ...options.current };
  const batchRecord = {
    action: "create",
    createdAt: new Date("2026-01-02T00:00:00Z"),
    entity: "part",
    id: "line-1",
    mutationValues: null,
    previousValues: null,
    recordId: "part-1",
    rowNo: 2,
    snapshot: null,
    writtenAt: new Date("2026-01-02T00:00:01Z"),
    ...options.record,
  };
  const db = {
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
    auditLog: {
      create: vi.fn((args: { data: Record<string, unknown> }) => {
        audit.push(args.data);
        return Promise.resolve({});
      }),
    },
    importBatch: {
      findUnique: vi.fn(async () => ({
        entity: "parts",
        id: "batch-1",
        records: [batchRecord],
        status: "COMPLETED",
      })),
      update: vi.fn(async () => ({})),
    },
    importBatchRecord: {
      update: vi.fn(async () => ({})),
    },
    partsCatalog: {
      deleteMany: vi.fn(() => {
        deleted = true;
        return Promise.resolve({ count: 1 });
      }),
      findUnique: vi.fn(async () => (deleted ? null : { ...part })),
      update: vi.fn((args: { data: Record<string, unknown> }) => {
        Object.assign(part, args.data);
        return Promise.resolve({});
      }),
      updateMany: vi.fn((args: { data: Record<string, unknown> }) => {
        Object.assign(part, args.data);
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
    audit,
    batchRecord,
    db: db as never,
    deleted: () => deleted,
    movements,
    part,
  };
}

const createdPartSnapshot = {
  category: "SCREEN",
  code: "P000001",
  defaultPrice: 10,
  externalRef: "LEG-1",
  isActive: true,
  name: "Vidro fictício",
  reorderLevel: 0,
  stockQuantity: 10,
  supplier: null,
  supplierId: null,
};

describe("desfazer lotes de importação", () => {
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
      partId: null,
      partName: "Vidro fictício",
      quantity: -10,
      type: "ADJUSTMENT",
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
    });
  });
});
