import { describe, expect, it, vi } from "vitest";
import {
  inventoryAtPreview,
  inventoryAtXml,
  weightedCostFromMovements,
} from "../inventory-at.service.js";

function makePrisma(input: {
  after?: Array<{ partId: string; _sum: { quantity: number | null } }>;
  latest?: Array<{ balanceAfter: number; partId: string }>;
  movements?: Array<{
    balanceAfter?: number;
    createdAt?: Date;
    id?: string;
    partCategory?: string | null;
    partCode?: string | null;
    partId: string | null;
    partLifetimeId?: string | null;
    partName?: string | null;
    quantity: number;
    unitCost: number | null;
  }>;
  tradeIns?: Array<{
    code: string;
    deviceBrand: string;
    deviceModel: string;
    id: string;
    purchasePrice: number;
    purchasedAt: Date;
    jobParts?: Array<{
      createdAt: Date;
      job: { cancelledAt: Date | null };
    }>;
    saleItems: Array<{ sale: { createdAt: Date } }>;
  }>;
  parts?: Array<{
    category: string;
    code: string;
    id: string;
    name: string;
    stockQuantity: number;
  }>;
}) {
  const client = {
    $queryRaw: vi.fn().mockResolvedValue(input.latest ?? []),
    partsCatalog: {
      findMany: vi.fn().mockResolvedValue(input.parts ?? []),
    },
    shopSettings: {
      findUnique: vi.fn().mockResolvedValue({
        countryCode: "PT",
        shopTaxId: "500123456",
        timezone: "Europe/Lisbon",
      }),
    },
    tradeIn: {
      findMany: vi
        .fn()
        .mockImplementation(({ where }: never) =>
          Promise.resolve(
            (input.tradeIns ?? [])
              .filter(
                (tradeIn) =>
                  tradeIn.purchasedAt <
                  (where as { purchasedAt: { lt: Date } }).purchasedAt.lt
              )
              .map((tradeIn) => ({ jobParts: [], ...tradeIn }))
          )
        ),
    },
    stockMovement: {
      findMany: vi.fn().mockImplementation(({ where }: never) =>
        Promise.resolve(
          (input.movements ?? []).filter((movement) => {
            const end = (where as { createdAt?: { lt?: Date } }).createdAt?.lt;
            return !(end && movement.createdAt) || movement.createdAt < end;
          })
        )
      ),
      groupBy: vi.fn().mockResolvedValue(input.after ?? []),
    },
  };
  return {
    ...client,
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(client)),
  };
}

describe("inventory-at", () => {
  it("reconstrói um artigo importado apagado pelo undo numa data anterior à reversão", async () => {
    const prisma = makePrisma({
      movements: [
        {
          balanceAfter: 5,
          createdAt: new Date("2025-12-20T10:00:00Z"),
          id: "m-import",
          partCategory: "PART",
          partCode: "P000123",
          partId: null,
          partLifetimeId: "life-1",
          partName: "Ecrã importado",
          quantity: 5,
          unitCost: 20,
        },
        {
          balanceAfter: 0,
          createdAt: new Date("2026-01-02T10:00:00Z"),
          id: "m-undo",
          partCategory: "PART",
          partCode: "P000123",
          partId: null,
          partLifetimeId: "life-1",
          partName: "Ecrã importado",
          quantity: -5,
          unitCost: null,
        },
      ],
    });

    const beforeUndo = await inventoryAtPreview(prisma as never, "2025-12-31");
    expect(beforeUndo.rows).toHaveLength(1);
    expect(beforeUndo.rows[0]).toMatchObject({
      category: "PART",
      code: "P000123",
      description: "Ecrã importado",
      quantity: 5,
      totalValue: 100,
      unitCost: 20,
    });

    const afterUndo = await inventoryAtPreview(prisma as never, "2026-01-03");
    expect(afterUndo.rows).toHaveLength(0);
  });

  it("não mistura vidas diferentes do catálogo com o mesmo nome e código", async () => {
    const prisma = makePrisma({
      movements: [
        {
          balanceAfter: 5,
          createdAt: new Date("2025-12-20T10:00:00Z"),
          id: "m-life-1",
          partCategory: "PART",
          partCode: "P000123",
          partId: null,
          partLifetimeId: "life-1",
          partName: "Ecrã importado",
          quantity: 5,
          unitCost: 20,
        },
        {
          balanceAfter: 3,
          createdAt: new Date("2025-12-21T10:00:00Z"),
          id: "m-life-2",
          partCategory: "PART",
          partCode: "P000123",
          partId: null,
          partLifetimeId: "life-2",
          partName: "Ecrã importado",
          quantity: 3,
          unitCost: 10,
        },
      ],
    });

    const preview = await inventoryAtPreview(prisma as never, "2025-12-31");
    expect(preview.rows).toHaveLength(2);
    expect(preview.rows.map((row) => row.quantity).sort()).toEqual([3, 5]);
    expect(preview.rows.map((row) => row.unitCost).sort()).toEqual([10, 20]);
  });

  it("calcula o stock numa data passada pelo último movimento anterior", async () => {
    const prisma = makePrisma({
      latest: [{ balanceAfter: 7, partId: "p1" }],
      parts: [
        {
          category: "PART",
          code: "P000001",
          id: "p1",
          name: "Ecrã",
          stockQuantity: 2,
        },
      ],
    });
    const preview = await inventoryAtPreview(prisma as never, "2025-12-31");
    expect(preview.rows[0]).toMatchObject({
      partId: "p1",
      quantity: 7,
    });
  });

  it("reconstrói stock sem movimento anterior a partir dos movimentos posteriores", async () => {
    const prisma = makePrisma({
      after: [{ _sum: { quantity: -5 }, partId: "p1" }],
      parts: [
        {
          category: "PART",
          code: "P000001",
          id: "p1",
          name: "Ecrã",
          stockQuantity: 2,
        },
      ],
    });
    const preview = await inventoryAtPreview(prisma as never, "2025-12-31");
    expect(preview.rows[0]?.quantity).toBe(7);
  });

  it("assinala NIF inválido em vez de gerar XML fora do XSD", async () => {
    const prisma = makePrisma({
      latest: [{ balanceAfter: 3, partId: "p1" }],
      parts: [
        {
          category: "PART",
          code: "P000001",
          id: "p1",
          name: "Ecrã",
          stockQuantity: 3,
        },
      ],
    });
    prisma.shopSettings.findUnique.mockResolvedValue({
      countryCode: "PT",
      shopTaxId: "123",
      timezone: "Europe/Lisbon",
    });
    const preview = await inventoryAtPreview(prisma as never, "2025-12-31");
    expect(preview.taxRegistrationNumber).toBeNull();
    expect(preview.warnings).toContain("invalid_tax_id");
  });

  it("assinala produto sem código", async () => {
    const prisma = makePrisma({
      latest: [{ balanceAfter: 3, partId: "p1" }],
      parts: [
        {
          category: "PART",
          code: " ",
          id: "p1",
          name: "Ecrã",
          stockQuantity: 3,
        },
      ],
    });
    const preview = await inventoryAtPreview(prisma as never, "2025-12-31");
    expect(preview.rows[0]?.warnings).toContain("missing_code");
  });

  it("inclui uma retoma comprada antes da data e vendida depois", async () => {
    const prisma = makePrisma({
      tradeIns: [
        {
          code: "RET-000001",
          deviceBrand: "Apple",
          deviceModel: "iPhone 12",
          id: "ti-1",
          purchasePrice: 120,
          purchasedAt: new Date("2025-12-20T10:00:00Z"),
          saleItems: [
            { sale: { createdAt: new Date("2026-01-02T10:00:00Z") } },
          ],
        },
      ],
    });
    const preview = await inventoryAtPreview(prisma as never, "2025-12-31");
    expect(preview.rows).toHaveLength(1);
    expect(preview.rows[0]).toMatchObject({
      category: "M",
      code: "RET-000001",
      description: "Apple iPhone 12",
      quantity: 1,
      totalValue: 120,
      unitCost: 120,
    });
  });

  it("não inclui uma retoma vendida antes da data", async () => {
    const prisma = makePrisma({
      tradeIns: [
        {
          code: "RET-000001",
          deviceBrand: "Apple",
          deviceModel: "iPhone 12",
          id: "ti-1",
          purchasePrice: 120,
          purchasedAt: new Date("2025-12-20T10:00:00Z"),
          saleItems: [
            { sale: { createdAt: new Date("2025-12-30T10:00:00Z") } },
          ],
        },
      ],
    });
    const preview = await inventoryAtPreview(prisma as never, "2025-12-31");
    expect(preview.rows).toHaveLength(0);
  });

  it("não inclui uma retoma comprada depois da data", async () => {
    const prisma = makePrisma({
      tradeIns: [
        {
          code: "RET-000001",
          deviceBrand: "Apple",
          deviceModel: "iPhone 12",
          id: "ti-1",
          purchasePrice: 120,
          purchasedAt: new Date("2026-01-02T10:00:00Z"),
          saleItems: [],
        },
      ],
    });
    const preview = await inventoryAtPreview(prisma as never, "2025-12-31");
    expect(preview.rows).toHaveLength(0);
  });

  it("não inclui uma retoma consumida numa reparação antes da data", async () => {
    const prisma = makePrisma({
      tradeIns: [
        {
          code: "RET-000001",
          deviceBrand: "Apple",
          deviceModel: "iPhone 12",
          id: "ti-1",
          jobParts: [
            {
              createdAt: new Date("2025-12-30T10:00:00Z"),
              job: { cancelledAt: null },
            },
          ],
          purchasePrice: 120,
          purchasedAt: new Date("2025-12-20T10:00:00Z"),
          saleItems: [],
        },
      ],
    });
    const preview = await inventoryAtPreview(prisma as never, "2025-12-31");
    expect(preview.rows).toHaveLength(0);
  });

  it("inclui uma retoma cuja reparação anterior foi cancelada", async () => {
    const prisma = makePrisma({
      tradeIns: [
        {
          code: "RET-000001",
          deviceBrand: "Apple",
          deviceModel: "iPhone 12",
          id: "ti-1",
          jobParts: [
            {
              createdAt: new Date("2025-12-30T10:00:00Z"),
              job: { cancelledAt: new Date("2025-12-30T12:00:00Z") },
            },
          ],
          purchasePrice: 120,
          purchasedAt: new Date("2025-12-20T10:00:00Z"),
          saleItems: [],
        },
      ],
    });
    const preview = await inventoryAtPreview(prisma as never, "2025-12-31");
    expect(preview.rows).toHaveLength(1);
  });

  it("não inclui uma retoma cuja reparação só foi cancelada depois da data", async () => {
    const prisma = makePrisma({
      tradeIns: [
        {
          code: "RET-000001",
          deviceBrand: "Apple",
          deviceModel: "iPhone 12",
          id: "ti-1",
          jobParts: [
            {
              createdAt: new Date("2025-12-30T10:00:00Z"),
              job: { cancelledAt: new Date("2026-01-02T10:00:00Z") },
            },
          ],
          purchasePrice: 120,
          purchasedAt: new Date("2025-12-20T10:00:00Z"),
          saleItems: [],
        },
      ],
    });
    const preview = await inventoryAtPreview(prisma as never, "2025-12-31");
    expect(preview.rows).toHaveLength(0);
  });

  it("inclui uma retoma consumida numa reparação só depois da data", async () => {
    const prisma = makePrisma({
      tradeIns: [
        {
          code: "RET-000001",
          deviceBrand: "Apple",
          deviceModel: "iPhone 12",
          id: "ti-1",
          jobParts: [
            {
              createdAt: new Date("2026-01-02T10:00:00Z"),
              job: { cancelledAt: null },
            },
          ],
          purchasePrice: 120,
          purchasedAt: new Date("2025-12-20T10:00:00Z"),
          saleItems: [],
        },
      ],
    });
    const preview = await inventoryAtPreview(prisma as never, "2025-12-31");
    expect(preview.rows).toHaveLength(1);
  });

  it("calcula o custo médio na data pelas compras anteriores", () => {
    expect(
      weightedCostFromMovements([
        { quantity: 10, unitCost: 8 },
        { quantity: 10, unitCost: 12 },
        { quantity: -5, unitCost: null },
      ])
    ).toBe(10);
  });

  it("mantém custo desconhecido depois de uma entrada sem custo", () => {
    expect(
      weightedCostFromMovements([
        { quantity: 10, unitCost: 8 },
        { quantity: 10, unitCost: null },
      ])
    ).toBeNull();
  });

  it("usa o custo da entrada quando stock negativo é coberto por uma compra", () => {
    expect(
      weightedCostFromMovements([
        { quantity: -2, unitCost: null },
        { quantity: 5, unitCost: 10 },
      ])
    ).toBe(10);
  });

  it("remove caracteres de controlo proibidos em XML 1.0", () => {
    const xml = inventoryAtXml({
      endDate: "2025-12-31",
      fiscalYear: 2025,
      rows: [
        {
          category: "PART",
          code: "P000001",
          description: "Ecrã\u0001 reutilizável",
          partId: "p1",
          quantity: 5,
          totalValue: 50,
          unitCost: 10,
          warnings: [],
        },
      ],
      taxRegistrationNumber: "500123456",
    });
    expect(xml).toContain(
      "<ns:ProductDescription>Ecrã reutilizável</ns:ProductDescription>"
    );
    expect(xml).not.toContain("\u0001");
  });

  it("gera XML 2_01 com a sequência de campos do exemplo oficial", () => {
    const xml = inventoryAtXml({
      endDate: "2025-12-31",
      fiscalYear: 2025,
      rows: [
        {
          category: "PART",
          code: "P000001",
          description: "Ecrã reutilizável",
          partId: "p1",
          quantity: 5,
          totalValue: 50,
          unitCost: 10,
          warnings: [],
        },
      ],
      taxRegistrationNumber: "500123456",
    });
    expect(xml).toContain("<ns:FileVersion>2_01</ns:FileVersion>");
    expect(xml).toContain(
      "<ns:TaxRegistrationNumber>500123456</ns:TaxRegistrationNumber>"
    );
    const itemFields = [
      "ProductCategory",
      "ProductCode",
      "ProductDescription",
      "ProductNumberCode",
      "ClosingStockQuantity",
      "UnitOfMeasure",
      "ClosingStockValue",
    ];
    const positions = itemFields.map((field) => xml.indexOf(`<ns:${field}>`));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(xml).toContain("<ns:ClosingStockValue>50.00</ns:ClosingStockValue>");
    expect(xml).toContain(
      "<ns:ProductDescription>Ecrã reutilizável</ns:ProductDescription>"
    );
  });
});
