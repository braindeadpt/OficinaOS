import { AppError } from "@shared/errors/app-error.js";
import { describe, expect, it, vi } from "vitest";
import {
  createTradeIn,
  getTradeIn,
  getTradeInMarginReport,
  listTradeIns,
  transitionTradeIn,
  updateTradeIn,
} from "../trade-in.service.js";

const CODE_RE = /^RET-\d{4}-000007$/;

function makePrisma(overrides: Record<string, unknown> = {}) {
  const tradeIn = {
    findUnique: vi.fn().mockResolvedValue(null),
    findUniqueOrThrow: vi.fn().mockResolvedValue({ id: "ti-1" }),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    findMany: vi.fn().mockResolvedValue([]),
    count: vi.fn().mockResolvedValue(0),
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "ti-1",
      ...data,
    })),
    update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "ti-1",
      ...data,
    })),
    ...((overrides.tradeIn as object) ?? {}),
  };
  const prisma = {
    tradeIn,
    $queryRaw: vi.fn().mockResolvedValue([{ lastSeq: 7 }]),
    tradeInDocumentAttachment: {
      findFirst: vi.fn().mockResolvedValue({ id: "doc-1" }),
    },
    customer: {
      findUnique: vi.fn().mockResolvedValue({ id: "cust-1" }),
      ...(overrides.customer as object),
    },
  };
  (prisma as Record<string, unknown>).$transaction = vi.fn(
    async (fn: (tx: unknown) => unknown) => fn(prisma)
  );
  return prisma as unknown as any;
}

const baseInput = {
  condition: "GOOD" as const,
  customerId: "cust-1",
  deviceBrand: "Apple",
  deviceModel: "iPhone 12",
  paymentMethod: "CASH" as const,
  purchasePrice: 150,
  color: "Preto",
  sellerAddress: "Rua Central, 1",
  sellerIdNumber: "12345678",
  sellerIdType: "CC" as const,
};

describe("listTradeIns", () => {
  it("applies pagination offset to the query", async () => {
    const prisma = makePrisma();
    await listTradeIns(prisma, { page: 3, limit: 10 });
    expect(prisma.tradeIn.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 20, take: 10 })
    );
  });

  it("clamps limit and filters by status", async () => {
    const prisma = makePrisma();
    const result = await listTradeIns(prisma, {
      limit: 999,
      status: "OFFERED",
    });
    expect(result.limit).toBe(100);
    expect(prisma.tradeIn.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { status: "OFFERED" } })
    );
  });
});

describe("getTradeIn", () => {
  it("throws TRADE_IN_NOT_FOUND when missing", async () => {
    const prisma = makePrisma();
    await expect(getTradeIn(prisma, "nope")).rejects.toThrow(AppError);
    await expect(getTradeIn(prisma, "nope")).rejects.toMatchObject({
      code: "TRADE_IN_NOT_FOUND",
    });
  });
});

describe("createTradeIn", () => {
  it("rejects an unknown customer", async () => {
    const prisma = makePrisma({
      customer: { findUnique: vi.fn().mockResolvedValue(null) },
    });
    await expect(
      createTradeIn(prisma, baseInput, "user-1")
    ).rejects.toMatchObject({ code: "CUSTOMER_NOT_FOUND" });
  });

  it("creates with the generated code and OFFERED defaults", async () => {
    const prisma = makePrisma();
    const created = await createTradeIn(
      prisma,
      { ...baseInput, resalePrice: 220 },
      "user-1"
    );
    expect(prisma.tradeIn.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          code: expect.stringMatching(CODE_RE),
          createdById: "user-1",
          customerId: "cust-1",
          resalePrice: 220,
        }),
      })
    );
    expect(created.customerId).toBe("cust-1");
  });
});

describe("updateTradeIn", () => {
  it("allows edits while OFFERED", async () => {
    const prisma = makePrisma({
      tradeIn: {
        findUnique: vi
          .fn()
          .mockResolvedValue({ id: "ti-1", status: "OFFERED" }),
      },
    });
    await updateTradeIn(prisma, "ti-1", { purchasePrice: 200 });
    expect(prisma.tradeIn.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "ti-1", status: "OFFERED" },
      })
    );
  });

  it("allows resale price edits after purchase", async () => {
    const prisma = makePrisma({
      tradeIn: {
        findUnique: vi
          .fn()
          .mockResolvedValue({ id: "ti-1", status: "PURCHASED" }),
      },
    });

    await updateTradeIn(prisma, "ti-1", { resalePrice: 249.9 });

    expect(prisma.tradeIn.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ resalePrice: 249.9 }),
        where: { id: "ti-1", status: { in: ["OFFERED", "PURCHASED"] } },
      })
    );
  });

  it("rejects edits once the offer was decided", async () => {
    const prisma = makePrisma({
      tradeIn: {
        findUnique: vi
          .fn()
          .mockResolvedValue({ id: "ti-1", status: "PURCHASED" }),
      },
    });
    await expect(
      updateTradeIn(prisma, "ti-1", { purchasePrice: 200 })
    ).rejects.toMatchObject({ code: "TRADE_IN_INVALID_STATE" });
  });

  it("rejeita uma edição que perde a corrida para a conclusão da compra", async () => {
    const prisma = makePrisma({
      tradeIn: {
        findUnique: vi
          .fn()
          .mockResolvedValue({ id: "ti-1", status: "OFFERED" }),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    });
    await expect(
      updateTradeIn(prisma, "ti-1", {
        idDocumentVerified: false,
        signatureDataUrl: null,
      })
    ).rejects.toMatchObject({ code: "TRADE_IN_INVALID_STATE" });
  });
});

describe("transitionTradeIn", () => {
  function prismaWith(status: string, signatureDataUrl: string | null = "sig") {
    return makePrisma({
      tradeIn: {
        findUnique: vi
          .fn()
          .mockResolvedValue({ id: "ti-1", status, signatureDataUrl }),
      },
    });
  }

  it("moves OFFERED to PURCHASED when the seller signature exists", async () => {
    const prisma = prismaWith("OFFERED", "data:image/png;base64,x");
    await transitionTradeIn(prisma, "ti-1", "PURCHASED");
    expect(prisma.tradeIn.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { purchasedAt: expect.any(Date), status: "PURCHASED" },
      })
    );
  });

  it("requires the seller signature before PURCHASED", async () => {
    const prisma = prismaWith("OFFERED", null);
    await expect(
      transitionTradeIn(prisma, "ti-1", "PURCHASED")
    ).rejects.toMatchObject({ code: "TRADE_IN_SIGNATURE_REQUIRED" });
  });

  it("requires the verified-ID checkbox or a digital ID copy before PURCHASED", async () => {
    const prisma = prismaWith("OFFERED", "data:image/png;base64,x");
    // a verificação da prova digital corre na mesma transação da
    // reclamação do estado, via SELECT … FOR UPDATE em $queryRaw
    (prisma as { $queryRaw: ReturnType<typeof vi.fn> }).$queryRaw = vi
      .fn()
      .mockResolvedValue([]);
    await expect(
      transitionTradeIn(prisma, "ti-1", "PURCHASED")
    ).rejects.toMatchObject({ code: "TRADE_IN_ID_DOCUMENT_REQUIRED" });
    expect(prisma.tradeIn.updateMany).not.toHaveBeenCalled();
  });

  it("rejects skipping straight to SOLD", async () => {
    const prisma = prismaWith("OFFERED");
    await expect(
      transitionTradeIn(prisma, "ti-1", "SOLD")
    ).rejects.toMatchObject({ code: "TRADE_IN_INVALID_STATE" });
  });

  it("blocks direct PURCHASED to SOLD — resale must be a linked sale/repair line", async () => {
    const purchased = prismaWith("PURCHASED");
    await expect(
      transitionTradeIn(purchased, "ti-1", "SOLD")
    ).rejects.toMatchObject({ code: "TRADE_IN_INVALID_STATE" });
    expect(purchased.tradeIn.updateMany).not.toHaveBeenCalled();

    const sold = prismaWith("SOLD");
    await expect(
      transitionTradeIn(sold, "ti-1", "CANCELLED")
    ).rejects.toMatchObject({ code: "TRADE_IN_INVALID_STATE" });
  });

  it("conclusão verifica a prova digital na mesma transação da reclamação", async () => {
    const prisma = prismaWith("OFFERED", "data:image/png;base64,x");
    await transitionTradeIn(prisma, "ti-1", "PURCHASED");
    // a transação envolve o SELECT … FOR UPDATE da prova e o updateMany
    // da reclamação — sem ela, um apagamento a meio completava a compra
    // já sem a prova que a habilitou
    expect(
      (prisma as { $transaction: ReturnType<typeof vi.fn> }).$transaction
    ).toHaveBeenCalled();
    expect(
      (prisma as { $queryRaw: ReturnType<typeof vi.fn> }).$queryRaw
    ).toHaveBeenCalled();
  });

  it("cancels an open offer", async () => {
    const prisma = prismaWith("OFFERED");
    await transitionTradeIn(prisma, "ti-1", "CANCELLED");
    expect(prisma.tradeIn.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: "CANCELLED" } })
    );
  });
});

describe("getTradeInMarginReport", () => {
  it("calcula margem e IVA da margem por aparelho; margem negativa apura zero", async () => {
    const prisma = {
      shopSettings: {
        findUnique: vi.fn().mockResolvedValue({ fiscalRegion: "CONTINENTE" }),
      },
      saleItem: {
        findMany: vi.fn().mockResolvedValue([
          {
            lineTotal: 223,
            sale: { createdAt: new Date("2026-01-10") },
            tradeIn: {
              code: "RET-2026-000001",
              deviceBrand: "Apple",
              deviceModel: "iPhone 12",
              id: "ti-1",
              purchasePrice: 100,
            },
          },
          {
            lineTotal: 90,
            sale: { createdAt: new Date("2026-01-11") },
            tradeIn: {
              code: "RET-2026-000002",
              deviceBrand: "Samsung",
              deviceModel: "A54",
              id: "ti-2",
              purchasePrice: 100,
            },
          },
        ]),
      },
      jobPart: { findMany: vi.fn().mockResolvedValue([]) },
    } as never;

    const report = await getTradeInMarginReport(prisma, {});

    expect(report.items[0]).toMatchObject({
      marginCents: 12_300,
      purchasePriceCents: 10_000,
      salePriceCents: 22_300,
      vatOnMarginCents: 2300,
    });
    expect(report.items[1]).toMatchObject({
      marginCents: 0,
      vatOnMarginCents: 0,
    });
    expect(report.totals).toEqual({
      marginCents: 12_300,
      vatOnMarginCents: 2300,
    });
  });

  it("usa o custo congelado da linha antes do preço de compra atual da retoma", async () => {
    const prisma = {
      shopSettings: {
        findUnique: vi.fn().mockResolvedValue({ fiscalRegion: "CONTINENTE" }),
      },
      saleItem: {
        findMany: vi.fn().mockResolvedValue([
          {
            lineTotal: 203,
            sale: { createdAt: new Date("2026-01-10") },
            tradeIn: {
              code: "RET-2026-000001",
              deviceBrand: "Apple",
              deviceModel: "iPhone 12",
              id: "ti-1",
              purchasePrice: 100,
            },
            unitCostAtUse: 80,
          },
        ]),
      },
      jobPart: { findMany: vi.fn().mockResolvedValue([]) },
    } as never;

    const report = await getTradeInMarginReport(prisma, {});

    expect(report.items[0]).toMatchObject({
      marginCents: 12_300,
      purchasePriceCents: 8000,
      vatOnMarginCents: 2300,
    });
  });

  it("usa a data de emissão e a taxa normal congelada na linha", async () => {
    const issuedAt = new Date("2026-01-10T12:00:00.000Z");
    const prisma = {
      shopSettings: {
        findUnique: vi.fn().mockResolvedValue({
          fiscalRegion: "CONTINENTE",
          timezone: "Europe/Lisbon",
        }),
      },
      saleItem: {
        findMany: vi.fn().mockResolvedValue([
          {
            lineTotal: 216,
            sale: {
              createdAt: new Date("2025-12-20T12:00:00.000Z"),
              invoicedAt: issuedAt,
            },
            marginVatRatePercent: 16,
            tradeIn: {
              code: "RET-2026-000001",
              deviceBrand: "Apple",
              deviceModel: "iPhone 12",
              id: "ti-1",
              purchasePrice: 100,
            },
          },
        ]),
      },
      jobPart: { findMany: vi.fn().mockResolvedValue([]) },
    } as never;

    const report = await getTradeInMarginReport(prisma, {});

    expect(report.items[0]).toMatchObject({
      date: issuedAt,
      marginCents: 11_600,
      ratePercent: 16,
      // 116 € com IVA16 incluído → 16 €; a taxa atual 23 % não reescreve o passado.
      vatOnMarginCents: 1600,
    });
  });

  it("filtra por emissão nos limites do dia civil no fuso da loja", async () => {
    const saleFindMany = vi.fn().mockResolvedValue([]);
    const jobFindMany = vi.fn().mockResolvedValue([]);
    const prisma = {
      shopSettings: {
        findUnique: vi.fn().mockResolvedValue({
          fiscalRegion: "CONTINENTE",
          timezone: "Europe/Lisbon",
        }),
      },
      saleItem: { findMany: saleFindMany },
      jobPart: { findMany: jobFindMany },
    } as never;

    await getTradeInMarginReport(prisma, {
      from: "2026-06-10",
      to: "2026-06-10",
    });

    const saleWhere = saleFindMany.mock.calls[0][0].where;
    expect(saleWhere.sale.invoicedAt).toEqual({
      not: null,
      gte: new Date("2026-06-09T23:00:00.000Z"),
      lt: new Date("2026-06-10T23:00:00.000Z"),
    });
    expect(saleWhere.sale.createdAt).toBeUndefined();
    const jobWhere = jobFindMany.mock.calls[0][0].where;
    expect(jobWhere.createdAt).toBeUndefined();
    expect(jobWhere.job.invoicedAt).toEqual(saleWhere.sale.invoicedAt);
  });
});
