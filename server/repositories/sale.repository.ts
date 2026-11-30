import type { Prisma } from "@generated/client";
import type { DbClient } from "./types.js";

export interface StockCandidate {
  code: string;
  costPrice: Prisma.Decimal | null;
  defaultPrice: Prisma.Decimal;
  id: string;
  listedOnline: boolean;
  stockQuantity: number;
}

export function findCatalogPartsByIds(
  prisma: DbClient,
  ids: string[]
): Promise<StockCandidate[]> {
  return prisma.partsCatalog.findMany({
    where: { id: { in: ids } },
    select: {
      code: true,
      id: true,
      stockQuantity: true,
      costPrice: true,
      defaultPrice: true,
      listedOnline: true,
    },
  });
}

export async function decrementStock(
  prisma: DbClient,
  id: string,
  quantity: number
): Promise<{ balanceAfter: number; costPrice: number | null } | null> {
  const rows = await prisma.$queryRaw<
    Array<{
      costPrice: number | string | null;
      stockQuantity: number | string;
    }>
  >`
    UPDATE "parts_catalog"
    SET "stockQuantity" = "stockQuantity" - ${quantity}
    WHERE "id" = ${id} AND "stockQuantity" >= ${quantity}
    RETURNING "stockQuantity", "costPrice"
  `;
  if (rows.length === 0) {
    return null;
  }
  const first = rows[0];
  return {
    balanceAfter:
      typeof first?.stockQuantity === "string"
        ? Number.parseInt(first.stockQuantity, 10)
        : (first?.stockQuantity ?? 0),
    costPrice:
      first?.costPrice === null || first?.costPrice === undefined
        ? null
        : Number(first.costPrice),
  };
}

export function createSale(
  prisma: DbClient,
  data: Prisma.SaleCreateInput
): Promise<{ id: string; saleCode: string }> {
  return prisma.sale.create({
    data,
    select: { id: true, saleCode: true },
  });
}

export function findSaleById(prisma: DbClient, id: string) {
  return prisma.sale.findUnique({
    where: { id },
    include: {
      items: true,
      payments: true,
      customer: { select: { id: true, name: true, phone: true } },
      createdBy: { select: { id: true, name: true } },
    },
  });
}

/** Sort key of a row, for resolving a keyset cursor back to its position. */
export function findSaleSortKey(prisma: DbClient, id: string) {
  return prisma.sale.findUnique({
    where: { id },
    select: { id: true, createdAt: true },
  });
}
