import type { PrismaClient } from "@generated/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { add, remove } from "../job-parts.service";

vi.mock("../audit.service.js", () => ({
  createAuditLog: vi.fn().mockResolvedValue(undefined),
}));

function mockPrisma() {
  const mock = {
    job: {
      findUnique: vi.fn(),
    },
    jobPart: {
      create: vi.fn(),
      findFirst: vi.fn(),
      delete: vi.fn(),
    },
    partsCatalog: {
      findUnique: vi.fn().mockResolvedValue({ code: "P-000001" }),
      update: vi.fn().mockResolvedValue({ stockQuantity: 9 }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    shopSettings: {
      findUnique: vi.fn().mockResolvedValue({ fiscalRegion: "MADEIRA" }),
    },
    stockMovement: {
      create: vi.fn().mockResolvedValue({}),
    },
    tradeIn: {
      findUnique: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    $queryRaw: vi.fn().mockResolvedValue([{ stock_quantity: 9 }]),
    $executeRaw: vi.fn().mockResolvedValue(1),
    $transaction: vi.fn(async (callback) => callback(mock)),
  };
  return mock as unknown as PrismaClient;
}

describe("add", () => {
  let prisma: ReturnType<typeof mockPrisma>;

  beforeEach(() => {
    prisma = mockPrisma();
  });

  it("returns null when job not found", async () => {
    (prisma.job.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    const result = await add(
      prisma,
      "job-1",
      {
        category: "SCREEN",
        partId: undefined,
        partName: "iPhone 14 Screen",
        quantity: 1,
        supplier: undefined,
        unitPrice: 150,
      },
      "user-1"
    );

    expect(result).toBeNull();
  });

  it("accessory from the catalog: stock decrements and isAccessory is persisted", async () => {
    (prisma.job.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "job-1",
      status: "IN_PROGRESS",
    });
    (prisma.jobPart.create as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ data }) => ({ id: "jp-1", ...data })
    );

    const result = await add(
      prisma,
      "job-1",
      {
        category: "OTHER",
        partId: "part-9",
        partName: "Capa iPhone 14",
        quantity: 1,
        supplier: undefined,
        unitPrice: 12.9,
        isAccessory: true,
      },
      "user-1"
    );

    // baixa de stock atómica no catálogo
    expect(prisma.$queryRaw).toHaveBeenCalled();
    // movimento de consumo registado
    expect(prisma.stockMovement.create).toHaveBeenCalled();
    // linha criada com a flag de acessório
    const createCall = (prisma.jobPart.create as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as { data: Record<string, unknown> };
    expect(createCall.data.isAccessory).toBe(true);
    expect((result as { id?: string }).id).toBe("jp-1");
  });

  it("congela a taxa normal da loja numa revenda M13", async () => {
    (prisma.job.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "job-1",
      status: "IN_PROGRESS",
    });
    (prisma.tradeIn.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      code: "RET-2026-000001",
      id: "ti-1",
      purchasePrice: 100,
      status: "PURCHASED",
    });
    (prisma.tradeIn.updateMany as ReturnType<typeof vi.fn>).mockResolvedValue({
      count: 1,
    });
    (prisma.jobPart.create as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ data }) => ({ id: "jp-margin", ...data })
    );

    await add(
      prisma,
      "job-1",
      {
        category: "OTHER",
        partId: undefined,
        partName: "iPhone 12 usado",
        quantity: 1,
        supplier: undefined,
        tradeInId: "ti-1",
        unitPrice: 200,
      },
      "user-1"
    );

    const createCall = (prisma.jobPart.create as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as { data: Record<string, unknown> };
    expect(createCall.data).toMatchObject({
      itemCode: "RET-2026-000001",
      taxExemptionReason: "M13",
      marginVatRatePercent: 22,
      unitCostAtUse: 100,
    });
  });

  it("regular part (no flag) persists isAccessory false", async () => {
    (prisma.job.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "job-1",
      status: "IN_PROGRESS",
    });
    (prisma.jobPart.create as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ data }) => ({ id: "jp-2", ...data })
    );

    await add(
      prisma,
      "job-1",
      {
        category: "SCREEN",
        partId: undefined,
        partName: "Ecrã",
        quantity: 1,
        supplier: undefined,
        unitPrice: 99,
      },
      "user-1"
    );

    const createCall = (prisma.jobPart.create as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as { data: Record<string, unknown> };
    expect(createCall.data.isAccessory).toBe(false);
  });

  it("returns error when job is in terminal status", async () => {
    (prisma.job.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "job-1",
      status: "DELIVERED",
    });

    const result = await add(
      prisma,
      "job-1",
      {
        category: "SCREEN",
        partId: undefined,
        partName: "iPhone 14 Screen",
        quantity: 1,
        supplier: undefined,
        unitPrice: 150,
      },
      "user-1"
    );

    expect(result).toEqual({ error: "JOB_IN_TERMINAL_STATUS" });
  });

  it("relê o estado sob lock e não reclama retoma numa reparação entretanto cancelada", async () => {
    (prisma.job.findUnique as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ id: "job-1", status: "IN_REPAIR" })
      .mockResolvedValueOnce({ id: "job-1", status: "CANCELLED" });
    (prisma.tradeIn.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      code: "RET-2026-000001",
      id: "ti-1",
      status: "PURCHASED",
    });

    const result = await add(
      prisma,
      "job-1",
      {
        category: "SCREEN",
        partId: undefined,
        partName: "iPhone 12 usado",
        quantity: 1,
        supplier: undefined,
        tradeInId: "ti-1",
        unitPrice: 200,
      },
      "user-1"
    );

    expect(result).toEqual({ error: "JOB_IN_TERMINAL_STATUS" });
    expect(prisma.tradeIn.updateMany).not.toHaveBeenCalled();
    expect(prisma.jobPart.create).not.toHaveBeenCalled();
  });

  it("calculates totalCost as unitPrice * quantity", async () => {
    (prisma.job.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "job-1",
      status: "IN_REPAIR",
    });
    (prisma.jobPart.create as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "part-1",
      totalCost: 300,
    });

    await add(
      prisma,
      "job-1",
      {
        category: "BATTERY",
        partId: "catalog-1",
        partName: "iPhone Battery",
        quantity: 2,
        supplier: "Apple",
        unitPrice: 150,
      },
      "user-1"
    );

    const createCall = (prisma.jobPart.create as ReturnType<typeof vi.fn>).mock
      .calls[0];
    expect(createCall[0].data.totalCost).toBe(300);
  });

  it("creates job part with correct data", async () => {
    (prisma.job.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "job-1",
      status: "IN_REPAIR",
    });
    (prisma.jobPart.create as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "part-1",
      jobId: "job-1",
      partName: "Screen",
      quantity: 1,
      totalCost: 100,
      unitPrice: 100,
    });

    const result = await add(
      prisma,
      "job-1",
      {
        category: "SCREEN",
        partId: "catalog-1",
        partName: "Screen",
        quantity: 1,
        supplier: "Supplier A",
        unitPrice: 100,
      },
      "user-1"
    );

    expect(result).toHaveProperty("id", "part-1");
    expect(prisma.jobPart.create).toHaveBeenCalled();
  });
});

describe("remove", () => {
  let prisma: ReturnType<typeof mockPrisma>;

  beforeEach(() => {
    prisma = mockPrisma();
    (prisma.job.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "job-1",
      status: "IN_REPAIR",
    });
  });

  it("returns null when part not found", async () => {
    (prisma.jobPart.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      null
    );

    const result = await remove(prisma, "job-1", "part-1", "user-1");

    expect(result).toBeNull();
  });

  it("returns error when job is in terminal status", async () => {
    (prisma.jobPart.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "part-1",
      job: { status: "DELIVERED" },
      partName: "Screen",
      quantity: 1,
    });

    const result = await remove(prisma, "job-1", "part-1", "user-1");

    expect(result).toEqual({ error: "JOB_IN_TERMINAL_STATUS" });
  });

  it("relê a reparação sob lock antes de libertar a retoma", async () => {
    (prisma.jobPart.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "part-1",
      job: { status: "IN_REPAIR" },
      partName: "iPhone 12 usado",
      quantity: 1,
      tradeInId: "ti-1",
    });
    (prisma.job.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "job-1",
      status: "CANCELLED",
    });

    const result = await remove(prisma, "job-1", "part-1", "user-1");

    expect(result).toEqual({ error: "JOB_IN_TERMINAL_STATUS" });
    expect(prisma.jobPart.delete).not.toHaveBeenCalled();
    expect(prisma.tradeIn.updateMany).not.toHaveBeenCalled();
  });

  it("deletes part and returns true on success", async () => {
    (prisma.jobPart.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "part-1",
      job: { status: "IN_REPAIR" },
      partName: "Screen",
      quantity: 1,
    });
    (prisma.jobPart.delete as ReturnType<typeof vi.fn>).mockResolvedValue({});

    const result = await remove(prisma, "job-1", "part-1", "user-1");

    expect(result).toBe(true);
    // delete is called inside $transaction, so we just verify the result
  });
});
