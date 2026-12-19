import { AppError } from "@shared/errors/app-error.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  alertLowStock: vi.fn().mockResolvedValue(true),
}));

vi.mock("../low-stock.service.js", () => ({
  alertLowStock: mocks.alertLowStock,
}));

vi.mock("../../utils/sale-code.js", () => ({
  generateSaleCode: vi.fn().mockResolvedValue("SALE-2026-000001"),
}));

import { create, getById, list } from "../sale.service.js";

afterEach(() => {
  vi.useRealTimers();
});

function makePrisma(
  catalogParts: Array<{
    id: string;
    stockQuantity: number;
    defaultPrice: number;
  }>
) {
  const prisma = {
    partsCatalog: {
      findMany: vi.fn().mockResolvedValue(catalogParts),
    },
    shopSettings: {
      findUnique: vi
        .fn()
        .mockResolvedValue({ fiscalRegion: "ACORES", timezone: "UTC" }),
    },
    stockMovement: {
      create: vi.fn().mockResolvedValue({}),
    },
    tradeIn: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    sale: {
      count: vi.fn().mockResolvedValue(0),
      create: vi
        .fn()
        .mockImplementation(({ data }) =>
          Promise.resolve({ id: "sale-1", saleCode: data.saleCode })
        ),
      findUnique: vi.fn(),
      findMany: vi.fn().mockResolvedValue([]),
    },
    $queryRaw: vi.fn().mockResolvedValue([{ stockQuantity: 8 }]),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
  };
  return prisma as unknown as any;
}

function makeApp() {
  return { log: { warn: vi.fn(), error: vi.fn() } } as unknown as any;
}

const baseInput = {
  items: [
    {
      category: "SCREEN" as const,
      name: "iPhone 14 Screen",
      partId: "part-1",
      quantity: 2,
      unitPrice: 3500,
    },
  ],
  payments: [{ amount: 7000, method: "CASH" as const }],
};

describe("create sale", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("creates a sale with snapshotted items and decrements stock", async () => {
    const prisma = makePrisma([
      { id: "part-1", stockQuantity: 10, defaultPrice: 3500 },
    ]);

    const result = await create(prisma, makeApp(), baseInput, "user-1");

    expect(result).toEqual({
      id: "sale-1",
      saleCode: "SALE-2026-000001",
    });
    expect(prisma.$queryRaw).toHaveBeenCalled();
    expect(prisma.sale.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          total: 7000,
          saleCode: "SALE-2026-000001",
        }),
      })
    );
  });

  it("supports ad-hoc items without stock operations", async () => {
    const prisma = makePrisma([]);
    const input = {
      items: [
        {
          category: "OTHER" as const,
          name: "Screen protector",
          quantity: 1,
          unitPrice: 500,
        },
      ],
      payments: [{ amount: 500, method: "CASH" as const }],
    };

    const result = await create(prisma, makeApp(), input, "user-1");

    expect(result.saleCode).toBe("SALE-2026-000001");
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("aborts and rolls back when stock is insufficient", async () => {
    const prisma = makePrisma([
      { id: "part-1", stockQuantity: 10, defaultPrice: 3500 },
    ]);
    prisma.$queryRaw.mockResolvedValue([]);

    await expect(
      create(prisma, makeApp(), baseInput, "user-1")
    ).rejects.toThrow(AppError);
    expect(prisma.sale.create).not.toHaveBeenCalled();
  });

  it("rejects unknown catalog part ids", async () => {
    const prisma = makePrisma([]);

    await expect(
      create(prisma, makeApp(), baseInput, "user-1")
    ).rejects.toThrow(AppError);
    expect(prisma.sale.create).not.toHaveBeenCalled();
  });

  it("allows a trade-in resale without a reference price when override is allowed", async () => {
    const prisma = makePrisma([]);
    prisma.tradeIn.findMany.mockResolvedValue([
      {
        code: "RET-2026-000001",
        id: "ti-1",
        purchasePrice: 10_000,
        status: "PURCHASED",
      },
    ]);
    const input = {
      items: [
        {
          category: "OTHER" as const,
          name: "iPhone 12 usado",
          quantity: 1,
          tradeInId: "ti-1",
          unitPrice: 22_300,
        },
      ],
      payments: [{ amount: 22_300, method: "CASH" as const }],
    };

    await create(prisma, makeApp(), input, "user-1", {
      canOverridePrice: true,
    });

    expect(prisma.tradeIn.updateMany).toHaveBeenCalledWith({
      data: { status: "SOLD" },
      where: { id: "ti-1", status: "PURCHASED" },
    });
    expect(prisma.sale.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          items: expect.objectContaining({
            create: [
              expect.objectContaining({
                itemCode: "RET-2026-000001",
                taxExemptionReason: "M13",
                marginVatRatePercent: 16,
              }),
            ],
          }),
        }),
      })
    );
  });

  it("sells a trade-in at its resale price without override permission", async () => {
    const prisma = makePrisma([]);
    prisma.tradeIn.findMany.mockResolvedValue([
      {
        code: "RET-2026-000001",
        id: "ti-1",
        purchasePrice: 10_000,
        resalePrice: 22_300,
        status: "PURCHASED",
      },
    ]);
    const input = {
      items: [
        {
          category: "OTHER" as const,
          name: "iPhone 12 usado",
          quantity: 1,
          seenResalePrice: 22_300,
          tradeInId: "ti-1",
          unitPrice: 22_300,
        },
      ],
      payments: [{ amount: 22_300, method: "CASH" as const }],
    };

    const result = await create(prisma, makeApp(), input, "user-1");

    expect(result.saleCode).toBe("SALE-2026-000001");
    expect(prisma.sale.create).toHaveBeenCalled();
  });

  it("rejects with 409 when the resale price changes before sale commit", async () => {
    const prisma = makePrisma([]);
    const before = {
      code: "RET-2026-000001",
      id: "ti-1",
      purchasePrice: 10_000,
      resalePrice: 22_300,
      status: "PURCHASED",
    };
    const after = { ...before, resalePrice: 24_900 };
    prisma.tradeIn.findMany
      .mockResolvedValueOnce([before])
      .mockResolvedValueOnce([after]);
    const input = {
      items: [
        {
          category: "OTHER" as const,
          name: "iPhone 12 usado",
          quantity: 1,
          seenResalePrice: 22_300,
          tradeInId: "ti-1",
          unitPrice: 22_300,
        },
      ],
      payments: [{ amount: 22_300, method: "CASH" as const }],
    };

    await expect(
      create(prisma, makeApp(), input, "user-1")
    ).rejects.toMatchObject({
      code: "TRADE_IN_RESALE_PRICE_CHANGED",
      message: "errors.trade_in_resale_price_changed",
    });
    expect(prisma.tradeIn.findMany).toHaveBeenCalledTimes(2);
    expect(prisma.sale.create).not.toHaveBeenCalled();
  });

  it("rejects changing a trade-in resale price without parts:overridePrice", async () => {
    const prisma = makePrisma([]);
    prisma.tradeIn.findMany.mockResolvedValue([
      {
        code: "RET-2026-000001",
        id: "ti-1",
        purchasePrice: 10_000,
        resalePrice: 22_300,
        status: "PURCHASED",
      },
    ]);
    const input = {
      items: [
        {
          category: "OTHER" as const,
          name: "iPhone 12 usado",
          quantity: 1,
          tradeInId: "ti-1",
          unitPrice: 24_900,
        },
      ],
      payments: [{ amount: 24_900, method: "CASH" as const }],
    };

    await expect(
      create(prisma, makeApp(), input, "user-1")
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(prisma.sale.create).not.toHaveBeenCalled();
  });

  it("treats a zero resale price as missing when override is missing", async () => {
    const prisma = makePrisma([]);
    prisma.tradeIn.findMany.mockResolvedValue([
      {
        code: "RET-2026-000001",
        id: "ti-1",
        purchasePrice: 10_000,
        resalePrice: 0,
        status: "PURCHASED",
      },
    ]);
    const input = {
      items: [
        {
          category: "OTHER" as const,
          name: "iPhone 12 usado",
          quantity: 1,
          tradeInId: "ti-1",
          unitPrice: 22_300,
        },
      ],
      payments: [{ amount: 22_300, method: "CASH" as const }],
    };

    await expect(
      create(prisma, makeApp(), input, "user-1")
    ).rejects.toMatchObject({
      code: "TRADE_IN_RESALE_PRICE_REQUIRED",
    });
    expect(prisma.sale.create).not.toHaveBeenCalled();
  });

  it("rejects a trade-in without resale price when override is missing", async () => {
    const prisma = makePrisma([]);
    prisma.tradeIn.findMany.mockResolvedValue([
      {
        code: "RET-2026-000001",
        id: "ti-1",
        purchasePrice: 10_000,
        status: "PURCHASED",
      },
    ]);
    const input = {
      items: [
        {
          category: "OTHER" as const,
          name: "iPhone 12 usado",
          quantity: 1,
          tradeInId: "ti-1",
          unitPrice: 22_300,
        },
      ],
      payments: [{ amount: 22_300, method: "CASH" as const }],
    };

    await expect(
      create(prisma, makeApp(), input, "user-1")
    ).rejects.toMatchObject({
      code: "TRADE_IN_RESALE_PRICE_REQUIRED",
      message: "errors.trade_in_resale_price_required",
    });
    expect(prisma.sale.create).not.toHaveBeenCalled();
  });

  it("fires the low-stock hook inside the transaction", async () => {
    const prisma = makePrisma([
      { id: "part-1", stockQuantity: 10, defaultPrice: 3500 },
    ]);

    await create(prisma, makeApp(), baseInput, "user-1");

    expect(mocks.alertLowStock).toHaveBeenCalledWith(
      expect.anything(),
      "part-1",
      prisma
    );
  });

  it("writes a CONSUMPTION ledger entry per catalog line", async () => {
    const prisma = makePrisma([
      { id: "part-1", stockQuantity: 10, defaultPrice: 3500 },
    ]);

    await create(prisma, makeApp(), baseInput, "user-1");

    expect(prisma.stockMovement.create).toHaveBeenCalledWith({
      data: {
        balanceAfter: 8,
        createdById: "user-1",
        partId: "part-1",
        partLifetimeId: "part-1",
        quantity: -2,
        type: "CONSUMPTION",
      },
    });
  });

  it("writes stock movements sequentially when two lines share a partId", async () => {
    const prisma = makePrisma([
      { id: "part-1", stockQuantity: 10, defaultPrice: 3500 },
    ]);
    let stock = 10;
    prisma.$queryRaw.mockImplementation(() => {
      stock -= 1;
      return Promise.resolve([{ stockQuantity: stock, costPrice: 1000 }]);
    });
    const callOrder: number[] = [];
    prisma.stockMovement.create.mockImplementation(
      (args: { data: { balanceAfter: number } }) => {
        callOrder.push(args.data.balanceAfter);
        return Promise.resolve({});
      }
    );

    await create(
      prisma,
      makeApp(),
      {
        items: [
          {
            category: "SCREEN" as const,
            name: "Line A",
            partId: "part-1",
            quantity: 1,
            unitPrice: 3500,
          },
          {
            category: "SCREEN" as const,
            name: "Line B",
            partId: "part-1",
            quantity: 1,
            unitPrice: 3500,
          },
        ],
        payments: [{ amount: 7000, method: "CASH" as const }],
      },
      "user-1"
    );

    expect(callOrder).toEqual([9, 8]);
    expect(prisma.stockMovement.create).toHaveBeenCalledTimes(2);
  });

  it("rejects duplicate trade-in ids on the same sale", async () => {
    const prisma = makePrisma([]);
    prisma.tradeIn.findMany.mockResolvedValue([
      {
        code: "RET-2026-000001",
        id: "ti-1",
        purchasePrice: 10_000,
        status: "PURCHASED",
      },
    ]);

    await expect(
      create(
        prisma,
        makeApp(),
        {
          items: [
            {
              category: "OTHER" as const,
              name: "Used phone",
              quantity: 1,
              tradeInId: "ti-1",
              unitPrice: 15_000,
            },
            {
              category: "OTHER" as const,
              name: "Used phone again",
              quantity: 1,
              tradeInId: "ti-1",
              unitPrice: 15_000,
            },
          ],
          payments: [{ amount: 30_000, method: "CASH" as const }],
        },
        "user-1",
        { canOverridePrice: true }
      )
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(prisma.tradeIn.updateMany).not.toHaveBeenCalled();
    expect(prisma.sale.create).not.toHaveBeenCalled();
  });

  it("rejects a catalog price override without the permission", async () => {
    const prisma = makePrisma([
      { id: "part-1", stockQuantity: 10, defaultPrice: 3500 },
    ]);
    const input = {
      ...baseInput,
      items: [{ ...baseInput.items[0], unitPrice: 1 }],
    };

    await expect(create(prisma, makeApp(), input, "user-1")).rejects.toThrow(
      AppError
    );
    expect(prisma.sale.create).not.toHaveBeenCalled();
  });

  it("allows a catalog price override with parts:overridePrice", async () => {
    const prisma = makePrisma([
      { id: "part-1", stockQuantity: 10, defaultPrice: 3500 },
    ]);
    const input = {
      ...baseInput,
      items: [{ ...baseInput.items[0], unitPrice: 100 }],
      payments: [{ amount: 200, method: "CASH" as const }],
    };

    const result = await create(prisma, makeApp(), input, "user-1", {
      canOverridePrice: true,
    });

    expect(result.saleCode).toBe("SALE-2026-000001");
  });

  it("sums totals in integer cents (3x0.10 + 1x0.20 = 0.50 exact)", async () => {
    const prisma = makePrisma([]);
    const input = {
      items: [
        {
          category: "OTHER" as const,
          name: "Cable",
          quantity: 3,
          unitPrice: 0.1,
        },
        {
          category: "OTHER" as const,
          name: "Adapter",
          quantity: 1,
          unitPrice: 0.2,
        },
      ],
      payments: [{ amount: 0.5, method: "CASH" as const }],
    };

    await create(prisma, makeApp(), input, "user-1");

    expect(prisma.sale.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ total: 0.5 }),
      })
    );
  });

  it("does not drift on float-hostile sums (0.10 + 0.20 = 0.30 exact)", async () => {
    const prisma = makePrisma([]);
    const input = {
      items: [
        {
          category: "OTHER" as const,
          name: "Cable",
          quantity: 1,
          unitPrice: 0.1,
        },
        {
          category: "OTHER" as const,
          name: "Adapter",
          quantity: 1,
          unitPrice: 0.2,
        },
      ],
      payments: [{ amount: 0.3, method: "CASH" as const }],
    };

    await create(prisma, makeApp(), input, "user-1");

    // Per-line float addition would give 0.30000000000000004.
    expect(prisma.sale.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ total: 0.3 }),
      })
    );
  });

  it("skips ledger entries for ad-hoc items", async () => {
    const prisma = makePrisma([]);
    const input = {
      items: [
        {
          category: "OTHER" as const,
          name: "Screen protector",
          quantity: 1,
          unitPrice: 500,
        },
      ],
      payments: [{ amount: 500, method: "CASH" as const }],
    };

    await create(prisma, makeApp(), input, "user-1");

    expect(prisma.stockMovement.create).not.toHaveBeenCalled();
  });
});

describe("getById / list", () => {
  it("returns null via findUnique passthrough", async () => {
    const prisma = makePrisma([]);
    prisma.sale.findUnique.mockResolvedValue(null);

    const result = await getById(prisma, "nope");
    expect(result).toBeNull();
  });

  it("lists sales with cursor pagination", async () => {
    const prisma = makePrisma([]);
    prisma.sale.findMany.mockResolvedValue([
      { id: "s1" },
      { id: "s2" },
      { id: "s3" },
    ]);

    const result = await list(prisma, { limit: 2 });
    expect(result.sales).toHaveLength(2);
    // The cursor is the last row the caller received; using the overflow row
    // would skip it on the next keyset page.
    expect(result.nextCursor).toBe("s2");
  });

  it("filters uninvoiced sales over the last 30 days by default", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-15T12:00:00Z"));
    const prisma = makePrisma([]);
    prisma.sale.count.mockResolvedValue(7);

    const result = await list(prisma, { invoiced: "false", limit: 20 });

    expect(prisma.sale.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        where: {
          createdAt: { gte: new Date("2026-02-14T00:00:00Z") },
          invoiceDocId: null,
        },
      })
    );
    expect(prisma.sale.count).toHaveBeenCalledWith({
      where: {
        createdAt: { gte: new Date("2026-02-14T00:00:00Z") },
        invoiceDocId: null,
      },
    });
    expect(result.total).toBe(7);
    expect(result.defaultFrom).toBe("2026-02-14");
  });

  it("labels the default window with the shop timezone rather than the process date", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T00:30:00Z"));
    const prisma = makePrisma([]);
    prisma.shopSettings.findUnique.mockResolvedValue({
      fiscalRegion: "ACORES",
      timezone: "Atlantic/Azores",
    });

    const result = await list(prisma, { invoiced: "false", limit: 20 });

    expect(result.defaultFrom).toBe("2026-11-15");
    expect(prisma.sale.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          createdAt: { gte: new Date("2026-11-15T01:00:00Z") },
          invoiceDocId: null,
        },
      })
    );
  });

  it("applies explicit dates and includes the customer needed by the list", async () => {
    const prisma = makePrisma([]);

    await list(prisma, {
      from: "2026-01-01",
      invoiced: "false",
      to: "2026-01-31",
    });

    const call = prisma.sale.findMany.mock.calls[0][0];
    expect(call.where).toEqual({
      createdAt: {
        gte: new Date("2026-01-01T00:00:00Z"),
        lt: new Date("2026-02-01T00:00:00Z"),
      },
      invoiceDocId: null,
    });
    expect(call.include.customer).toEqual({
      select: { id: true, name: true, phone: true },
    });
  });

  it("keeps pagination scoped to the same fiscal filters", async () => {
    const prisma = makePrisma([]);
    prisma.sale.findUnique.mockResolvedValue({
      createdAt: new Date("2026-03-10T10:00:00Z"),
      id: "cursor-1",
    });

    await list(prisma, {
      cursor: "cursor-1",
      invoiced: "false",
      limit: 2,
    });

    const where = prisma.sale.findMany.mock.calls[0][0].where;
    expect(where.invoiceDocId).toBeNull();
    expect(where.AND?.[0]).toMatchObject({
      OR: [
        { createdAt: { lt: new Date("2026-03-10T10:00:00Z") } },
        {
          createdAt: new Date("2026-03-10T10:00:00Z"),
          id: { lt: "cursor-1" },
        },
      ],
    });
  });
});
