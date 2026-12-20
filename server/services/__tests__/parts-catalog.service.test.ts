import type { PrismaClient } from "@generated/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  create,
  getById,
  list,
  remove,
  toggleActive,
  update,
} from "../parts-catalog.service";

function mockPrisma() {
  const mock = {
    partsCatalog: {
      findMany: vi.fn(),
      count: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      // Field-reference sentinel for column-to-column comparisons
      fields: { reorderLevel: "partsCatalog.reorderLevel" },
    },
    jobPart: { count: vi.fn(async () => 0) },
    stockMovement: { count: vi.fn(async () => 0), create: vi.fn() },
    supplier: { findUnique: vi.fn() },
    $queryRaw: vi.fn(async () => [{ costPrice: null, stockQuantity: 10 }]),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(mock)),
  };
  return mock as unknown as PrismaClient;
}

describe("list", () => {
  let prisma: ReturnType<typeof mockPrisma>;

  beforeEach(() => {
    prisma = mockPrisma();
  });

  it("returns parts with pagination", async () => {
    const mockParts = [
      { id: "1", name: "Screen iPhone 14", category: "SCREEN", isActive: true },
      { id: "2", name: "Battery Samsung", category: "BATTERY", isActive: true },
    ];
    (
      prisma.partsCatalog.findMany as ReturnType<typeof vi.fn>
    ).mockResolvedValue(mockParts);
    (prisma.partsCatalog.count as ReturnType<typeof vi.fn>).mockResolvedValue(
      2
    );

    const result = await list(prisma, {
      category: undefined,
      cursor: undefined,
      isActive: undefined,
      limit: 10,
      search: undefined,
    });

    expect(result.parts).toHaveLength(2);
    expect(result.totalCount).toBe(2);
    expect(result.nextCursor).toBeNull();
  });

  it("filters by category", async () => {
    (
      prisma.partsCatalog.findMany as ReturnType<typeof vi.fn>
    ).mockResolvedValue([]);
    (prisma.partsCatalog.count as ReturnType<typeof vi.fn>).mockResolvedValue(
      0
    );

    await list(prisma, {
      category: "SCREEN",
      cursor: undefined,
      isActive: undefined,
      limit: 10,
      search: undefined,
    });

    const findManyCall = (
      prisma.partsCatalog.findMany as ReturnType<typeof vi.fn>
    ).mock.calls[0];
    expect(findManyCall[0].where.category).toBe("SCREEN");
  });

  it("filters by isActive", async () => {
    (
      prisma.partsCatalog.findMany as ReturnType<typeof vi.fn>
    ).mockResolvedValue([]);
    (prisma.partsCatalog.count as ReturnType<typeof vi.fn>).mockResolvedValue(
      0
    );

    await list(prisma, {
      category: undefined,
      cursor: undefined,
      isActive: true,
      limit: 10,
      search: undefined,
    });

    const findManyCall = (
      prisma.partsCatalog.findMany as ReturnType<typeof vi.fn>
    ).mock.calls[0];
    expect(findManyCall[0].where.isActive).toBe(true);
  });

  it("filters parts needing restock via column comparison", async () => {
    (
      prisma.partsCatalog.findMany as ReturnType<typeof vi.fn>
    ).mockResolvedValue([]);
    (prisma.partsCatalog.count as ReturnType<typeof vi.fn>).mockResolvedValue(
      0
    );

    await list(prisma, {
      category: undefined,
      cursor: undefined,
      isActive: undefined,
      limit: 10,
      needsRestock: true,
      search: undefined,
    });

    const findManyCall = (
      prisma.partsCatalog.findMany as ReturnType<typeof vi.fn>
    ).mock.calls[0];
    // Column-to-column comparison (stockQuantity <= reorderLevel) plus the
    // "a reorder level is configured" guard.
    expect(findManyCall[0].where.AND).toEqual([
      { reorderLevel: { gt: 0 } },
      {
        stockQuantity: {
          lte: prisma.partsCatalog.fields.reorderLevel,
        },
      },
    ]);
  });

  it("searches by name", async () => {
    (
      prisma.partsCatalog.findMany as ReturnType<typeof vi.fn>
    ).mockResolvedValue([]);
    (prisma.partsCatalog.count as ReturnType<typeof vi.fn>).mockResolvedValue(
      0
    );

    await list(prisma, {
      category: undefined,
      cursor: undefined,
      isActive: undefined,
      limit: 10,
      search: "iPhone",
    });

    const findManyCall = (
      prisma.partsCatalog.findMany as ReturnType<typeof vi.fn>
    ).mock.calls[0];
    expect(findManyCall[0].where.name).toEqual({
      contains: "iPhone",
      mode: "insensitive",
    });
  });

  it("sets nextCursor when more results exist", async () => {
    const mockParts = new Array(11).fill(null).map((_, i) => ({
      category: "SCREEN",
      id: String(i + 1),
      isActive: true,
      name: `Part ${i + 1}`,
    }));
    (
      prisma.partsCatalog.findMany as ReturnType<typeof vi.fn>
    ).mockResolvedValue([...mockParts]);
    (prisma.partsCatalog.count as ReturnType<typeof vi.fn>).mockResolvedValue(
      11
    );

    const result = await list(prisma, {
      category: undefined,
      cursor: undefined,
      isActive: undefined,
      limit: 10,
      search: undefined,
    });

    expect(result.parts).toHaveLength(10);
    expect(result.nextCursor).toBe("11");
  });

  it("does not count when cursor is provided", async () => {
    (
      prisma.partsCatalog.findMany as ReturnType<typeof vi.fn>
    ).mockResolvedValue([]);
    // The list is sorted by name, so the cursor resolves to a name first.
    (
      prisma.partsCatalog.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({ id: "100", name: "Screen iPhone 14" });

    const result = await list(prisma, {
      category: undefined,
      cursor: "100",
      isActive: undefined,
      limit: 10,
      search: undefined,
    });

    expect(result.totalCount).toBeNull();
    expect(prisma.partsCatalog.count).not.toHaveBeenCalled();
  });

  it("pages on the name it was sorted by, not on id", async () => {
    (
      prisma.partsCatalog.findMany as ReturnType<typeof vi.fn>
    ).mockResolvedValue([]);
    (
      prisma.partsCatalog.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({ id: "100", name: "Screen iPhone 14" });

    await list(prisma, {
      category: undefined,
      cursor: "100",
      isActive: undefined,
      limit: 10,
      search: undefined,
    });

    const call = (prisma.partsCatalog.findMany as ReturnType<typeof vi.fn>).mock
      .calls[0][0];
    expect(call.orderBy).toEqual([{ name: "asc" }, { id: "asc" }]);
    expect(call.where.AND).toEqual([
      {
        OR: [
          { name: { gt: "Screen iPhone 14" } },
          { name: "Screen iPhone 14", id: { gt: "100" } },
        ],
      },
    ]);
  });

  it("rejects a cursor whose part no longer exists", async () => {
    (
      prisma.partsCatalog.findMany as ReturnType<typeof vi.fn>
    ).mockResolvedValue([]);
    (
      prisma.partsCatalog.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue(null);

    await expect(
      list(prisma, {
        category: undefined,
        cursor: "gone",
        isActive: undefined,
        limit: 10,
        search: undefined,
      })
    ).rejects.toThrow("errors.invalid_cursor");
  });
});

describe("getById", () => {
  let prisma: ReturnType<typeof mockPrisma>;

  beforeEach(() => {
    prisma = mockPrisma();
  });

  it("returns part when found", async () => {
    (
      prisma.partsCatalog.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      category: "SCREEN",
      id: "part-1",
      name: "iPhone Screen",
    });

    const result = await getById(prisma, "part-1");

    expect(result).toHaveProperty("id", "part-1");
    expect(result).toHaveProperty("name", "iPhone Screen");
  });

  it("returns null when not found", async () => {
    (
      prisma.partsCatalog.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue(null);

    const result = await getById(prisma, "non-existent");

    expect(result).toBeNull();
  });
});

describe("create", () => {
  let prisma: ReturnType<typeof mockPrisma>;

  beforeEach(() => {
    prisma = mockPrisma();
  });

  it("creates part with correct data", async () => {
    (prisma.partsCatalog.create as ReturnType<typeof vi.fn>).mockResolvedValue({
      category: "SCREEN",
      defaultPrice: 150,
      id: "part-1",
      name: "iPhone 14 Screen",
      supplier: "Apple",
    });

    const result = await create(prisma, {
      category: "SCREEN",
      defaultPrice: 150,
      name: "iPhone 14 Screen",
      supplier: "Apple",
    });

    expect(result).toHaveProperty("id", "part-1");
    expect(result).toHaveProperty("name", "iPhone 14 Screen");
  });

  it("creates part without optional supplier", async () => {
    (prisma.partsCatalog.create as ReturnType<typeof vi.fn>).mockResolvedValue({
      category: "BATTERY",
      defaultPrice: 80,
      id: "part-2",
      name: "Generic Battery",
      supplier: null,
    });

    const result = await create(prisma, {
      category: "BATTERY",
      defaultPrice: 80,
      name: "Generic Battery",
    });

    expect(result).toHaveProperty("name", "Generic Battery");
    expect(result).toHaveProperty("supplier", null);
  });

  it("saves the initial stock and reorder level, with a PURCHASE movement", async () => {
    (prisma.partsCatalog.create as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "part-3",
      stockQuantity: 5,
    });

    await create(
      prisma,
      {
        category: "SCREEN",
        defaultPrice: 34.9,
        name: "Ecrã iPhone 11",
        reorderLevel: 2,
        stockQuantity: 5,
      },
      "user-1"
    );

    expect(prisma.partsCatalog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ reorderLevel: 2, stockQuantity: 5 }),
    });
    expect(prisma.stockMovement.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        balanceAfter: 5,
        createdById: "user-1",
        partId: "part-3",
        quantity: 5,
        type: "PURCHASE",
      }),
    });
  });

  it("writes no movement when there is no opening stock", async () => {
    (prisma.partsCatalog.create as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "part-4",
      stockQuantity: 0,
    });
    await create(
      prisma,
      { category: "OTHER", defaultPrice: 1, name: "Cola B-7000" },
      "user-1"
    );
    expect(prisma.stockMovement.create).not.toHaveBeenCalled();
  });

  it("connects the supplier record when supplierId is provided", async () => {
    (prisma.supplier.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "s1",
    });
    (prisma.partsCatalog.create as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "part-5",
      stockQuantity: 0,
    });

    await create(
      prisma,
      {
        category: "SCREEN",
        defaultPrice: 10,
        name: "Screen",
        supplierId: "s1",
      },
      "user-1"
    );

    expect(prisma.partsCatalog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        supplierRef: { connect: { id: "s1" } },
      }),
    });
  });

  it("404s when supplierId does not match a supplier", async () => {
    (prisma.supplier.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(
      null
    );

    await expect(
      create(prisma, {
        category: "SCREEN",
        defaultPrice: 10,
        name: "Screen",
        supplierId: "ghost",
      })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(prisma.partsCatalog.create).not.toHaveBeenCalled();
  });
});

describe("update", () => {
  let prisma: ReturnType<typeof mockPrisma>;

  beforeEach(() => {
    prisma = mockPrisma();
  });

  it("returns null when part not found", async () => {
    (
      prisma.partsCatalog.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue(null);

    const result = await update(
      prisma,
      "non-existent",
      { name: "New Name" },
      "user-1"
    );

    expect(result).toBeNull();
  });

  it("updates part with provided data", async () => {
    (
      prisma.partsCatalog.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      id: "part-1",
      name: "Old Name",
    });
    (prisma.partsCatalog.update as ReturnType<typeof vi.fn>).mockResolvedValue({
      defaultPrice: 200,
      id: "part-1",
      name: "New Name",
    });

    const result = await update(
      prisma,
      "part-1",
      {
        name: "New Name",
        defaultPrice: 200,
      },
      "user-1"
    );

    expect(result).toHaveProperty("name", "New Name");
    expect(result).toHaveProperty("defaultPrice", 200);
  });

  it("rejects a negative absolute stock target", async () => {
    (
      prisma.partsCatalog.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      id: "part-1",
      name: "Part",
      stockQuantity: 10,
    });

    await expect(
      update(
        prisma,
        "part-1",
        { expectedStock: 10, stockQuantity: -5 },
        "user-1"
      )
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("rejects a stock count without expectedStock", async () => {
    (
      prisma.partsCatalog.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      id: "part-1",
      name: "Part",
      stockQuantity: 10,
    });

    await expect(
      update(prisma, "part-1", { stockQuantity: 4 }, "user-1")
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("records an ADJUSTMENT movement when stockQuantity changes", async () => {
    (
      prisma.partsCatalog.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      id: "part-1",
      name: "Old Name",
      stockQuantity: 10,
    });
    (prisma.partsCatalog.update as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "part-1",
      stockQuantity: 4,
    });
    (prisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([
      { stockQuantity: 10 },
    ]);

    await update(
      prisma,
      "part-1",
      { expectedStock: 10, stockQuantity: 4 },
      "user-1"
    );

    expect(prisma.partsCatalog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ stockQuantity: 4 }),
      })
    );
    expect(
      (prisma as unknown as { stockMovement: { create: unknown } })
        .stockMovement.create
    ).toHaveBeenCalledWith({
      data: {
        balanceAfter: 4,
        createdById: "user-1",
        partId: "part-1",
        partLifetimeId: "part-1",
        quantity: -6,
        type: "ADJUSTMENT",
      },
    });
  });

  it("refuses a count when a concurrent sale moved stock since expectedStock", async () => {
    (
      prisma.partsCatalog.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      id: "part-1",
      name: "Part",
      stockQuantity: 10,
    });
    // Count started at 10; a POS sale reduced live stock to 7 before save.
    (prisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([
      { stockQuantity: 7 },
    ]);

    await expect(
      update(
        prisma,
        "part-1",
        { expectedStock: 10, stockQuantity: 4 },
        "user-1"
      )
    ).rejects.toMatchObject({ code: "STOCK_CHANGED" });
    expect(prisma.partsCatalog.update).not.toHaveBeenCalled();
    expect(
      (prisma as unknown as { stockMovement: { create: unknown } })
        .stockMovement.create
    ).not.toHaveBeenCalled();
  });

  it("locks the part row and applies the count when live stock matches expectedStock", async () => {
    (
      prisma.partsCatalog.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      id: "part-1",
      name: "Part",
      stockQuantity: 10,
    });
    (prisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([
      { stockQuantity: 10 },
    ]);
    (prisma.partsCatalog.update as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "part-1",
      stockQuantity: 4,
    });

    await update(
      prisma,
      "part-1",
      { expectedStock: 10, stockQuantity: 4 },
      "user-1"
    );

    const [strings, ...values] = (prisma.$queryRaw as ReturnType<typeof vi.fn>)
      .mock.calls[0] as [readonly string[], ...unknown[]];
    expect(strings.join(" ")).toContain("FOR UPDATE");
    expect(values).toContain("part-1");
    expect(
      (prisma as unknown as { stockMovement: { create: unknown } })
        .stockMovement.create
    ).toHaveBeenCalledWith({
      data: expect.objectContaining({
        balanceAfter: 4,
        quantity: -6,
        type: "ADJUSTMENT",
      }),
    });
  });

  it("passes supplierId through — null clears the link", async () => {
    (
      prisma.partsCatalog.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({ id: "part-1", stockQuantity: 0 });
    (prisma.partsCatalog.update as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "part-1",
    });

    await update(prisma, "part-1", { supplierId: null }, "user-1");
    expect(prisma.partsCatalog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ supplierId: null }),
      })
    );
  });

  it("does not write a movement when stockQuantity is omitted", async () => {
    (
      prisma.partsCatalog.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      id: "part-1",
      stockQuantity: 10,
    });
    (prisma.partsCatalog.update as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "part-1",
      stockQuantity: 10,
    });

    await update(prisma, "part-1", { name: "Renamed" }, "user-1");

    expect(
      (prisma as unknown as { stockMovement: { create: unknown } })
        .stockMovement.create
    ).not.toHaveBeenCalled();
  });

  it("does not write a movement when the locked stock already matches the target", async () => {
    (
      prisma.partsCatalog.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      id: "part-1",
      stockQuantity: 10,
    });
    (prisma.$queryRaw as ReturnType<typeof vi.fn>).mockResolvedValue([
      { stockQuantity: 10 },
    ]);
    (prisma.partsCatalog.update as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "part-1",
      stockQuantity: 10,
    });

    await update(
      prisma,
      "part-1",
      { expectedStock: 10, stockQuantity: 10 },
      "user-1"
    );

    expect(
      (prisma as unknown as { stockMovement: { create: unknown } })
        .stockMovement.create
    ).not.toHaveBeenCalled();
  });
});

describe("toggleActive", () => {
  let prisma: ReturnType<typeof mockPrisma>;

  beforeEach(() => {
    prisma = mockPrisma();
  });

  it("returns null when part not found", async () => {
    (
      prisma.partsCatalog.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue(null);

    const result = await toggleActive(prisma, "non-existent", false);

    expect(result).toBeNull();
  });

  it("sets isActive to false", async () => {
    (
      prisma.partsCatalog.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      id: "part-1",
      isActive: true,
    });
    (prisma.partsCatalog.update as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "part-1",
      isActive: false,
    });

    const result = await toggleActive(prisma, "part-1", false);

    const updateCall = (prisma.partsCatalog.update as ReturnType<typeof vi.fn>)
      .mock.calls[0];
    expect(updateCall[0].data.isActive).toBe(false);
    expect(result).toHaveProperty("isActive", false);
  });

  it("sets isActive to true", async () => {
    (
      prisma.partsCatalog.findUnique as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      id: "part-1",
      isActive: false,
    });
    (prisma.partsCatalog.update as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "part-1",
      isActive: true,
    });

    const result = await toggleActive(prisma, "part-1", true);

    expect(result).toHaveProperty("isActive", true);
  });
});

describe("remove", () => {
  it("locks the part row before counting stock movements", async () => {
    const prisma = mockPrisma() as PrismaClient & {
      $queryRaw: ReturnType<typeof vi.fn>;
      jobPart: { count: ReturnType<typeof vi.fn> };
      partsCatalog: {
        findUnique: ReturnType<typeof vi.fn>;
      };
      stockMovement: { count: ReturnType<typeof vi.fn> };
    };
    prisma.$queryRaw.mockResolvedValue([{ id: "p1", listedOnline: false }]);
    const deletePart = vi.fn(async () => ({
      id: "p1",
      listedOnline: false,
    }));
    (prisma.partsCatalog as unknown as { delete: typeof deletePart }).delete =
      deletePart;

    const result = await remove(prisma, "p1");

    expect(result).toMatchObject({ id: "p1" });
    expect(prisma.$queryRaw).toHaveBeenCalled();
    const [strings, ...values] = prisma.$queryRaw.mock.calls[0] as [
      readonly string[],
      ...unknown[],
    ];
    expect(strings.join(" ")).toContain("FOR UPDATE");
    expect(values).toContain("p1");
    expect(prisma.stockMovement.count).toHaveBeenCalled();
    expect(prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.stockMovement.count.mock.invocationCallOrder[0]
    );
  });
});
