import type { PrismaClient } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import type { CreateStockMovementInput } from "@shared/schemas/parts-catalog.schema";
import { z } from "zod";
import {
  countStockMovements,
  createStockMovement,
  findManyStockMovements,
  findStockMovementSortKey,
  findStockMovementUnique,
} from "../repositories/stock-movement.repository.js";
import {
  keysetOrderBy,
  requireKeysetCursor,
  withKeyset,
} from "../utils/keyset.js";
import { markStoreDirtyIfListed } from "./storefront.service.js";

export const listMovementsQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  type: z.enum(["PURCHASE", "CONSUMPTION", "RETURN", "ADJUSTMENT"]).optional(),
});

export type ListMovementsQueryInput = z.infer<typeof listMovementsQuerySchema>;

/**
 * Manual stock intake (supplier purchase): increments stock and appends
 * a PURCHASE movement in one transaction.
 */
export async function recordPurchase(
  prisma: PrismaClient,
  partId: string,
  input: CreateStockMovementInput,
  userId: string
) {
  const part = await prisma.partsCatalog.findUnique({
    where: { id: partId },
    select: { id: true, stockQuantity: true },
  });
  if (!part) {
    return null;
  }

  return prisma
    .$transaction(async (tx) => {
      // Uma única UPDATE fecha a corrida entre compras concorrentes: o
      // stockQuantity lido pelo SQL é o stock ANTES desta entrada e a linha
      // fica bloqueada até ao fim da transação. Sem custo na entrada, o
      // costPrice anterior mantém-se; sem custo anterior ou com stock <= 0,
      // o custo passa a ser o da entrada.
      const updated = await tx.$queryRaw<
        Array<{
          costPrice: number | string | null;
          stockQuantity: number | string;
        }>
      >`
        UPDATE "parts_catalog"
        SET
          "stockQuantity" = "stockQuantity" + ${input.quantity},
          "costPrice" = CASE
            WHEN ${input.unitCost ?? null}::numeric IS NULL THEN "costPrice"
            WHEN "costPrice" IS NULL OR "stockQuantity" <= 0 THEN ${input.unitCost ?? null}::numeric
            ELSE ROUND(
              (("stockQuantity"::numeric * "costPrice") + (${input.quantity}::numeric * ${input.unitCost ?? null}::numeric))
              / ("stockQuantity" + ${input.quantity}),
              2
            )
          END
        WHERE "id" = ${partId}
        RETURNING "stockQuantity", "costPrice"
      `;
      const balanceAfter = stockBalanceReader(updated);
      const costPrice = costPriceReader(updated);

      const movement = await createStockMovement(tx, {
        balanceAfter,
        createdById: userId,
        note: input.note ?? null,
        partId,
        quantity: input.quantity,
        reference: input.reference ?? null,
        supplier: input.supplier ?? null,
        type: "PURCHASE",
        unitCost: input.unitCost ?? null,
      });

      return { costPrice, movement, stockQuantity: balanceAfter };
    })
    .then(async (result) => {
      await markStoreDirtyIfListed(prisma, partId);
      return result;
    });
}

/**
 * Movement history for one part (newest first, cursor by id).
 */
export async function listByPart(
  prisma: PrismaClient,
  partId: string,
  query: ListMovementsQueryInput
) {
  const limit = query.limit ?? 30;
  const where = {
    partId,
    ...(query.type ? { type: query.type } : {}),
  };

  // Sorted by createdAt, so a page must resume on createdAt too — paging on id
  // alone would re-emit rows the caller already has and skip others.
  const pageWhere = query.cursor
    ? withKeyset(
        where,
        requireKeysetCursor(
          await findStockMovementSortKey(prisma, query.cursor),
          "createdAt"
        ),
        "createdAt",
        "desc"
      )
    : where;

  const movements = await findManyStockMovements(
    prisma,
    pageWhere,
    keysetOrderBy("createdAt", "desc"),
    limit + 1
  );
  const totalCount = await countStockMovements(prisma, where);

  let nextCursor: string | null = null;
  if (movements.length > limit) {
    const last = movements.pop();
    nextCursor = last?.id ?? null;
  }

  return { movements, nextCursor, totalCount };
}

/**
 * Manual correction (ADJUSTMENT movement) to reconcile physical counts.
 * quantity is the signed delta applied to current stock.
 */
export async function recordAdjustment(
  prisma: PrismaClient,
  partId: string,
  input: CreateStockMovementInput,
  userId: string
) {
  const part = await prisma.partsCatalog.findUnique({
    where: { id: partId },
    select: { id: true },
  });
  if (!part) {
    return null;
  }

  return prisma
    .$transaction(async (tx) => {
      // Atomic signed delta: the WHERE re-checks the balance inside the UPDATE
      // itself, so two concurrent adjustments can never both act on the same
      // stale read (the previous read-then-write let the second one silently
      // overwrite the first), and stock can never drop below zero.
      const updated = await tx.$queryRaw<
        Array<{ stockQuantity: number | string }>
      >`
      UPDATE "parts_catalog"
      SET "stockQuantity" = "stockQuantity" + ${input.quantity}
      WHERE "id" = ${partId}
        AND "stockQuantity" + ${input.quantity} >= 0
      RETURNING "stockQuantity"
    `;
      if (updated.length === 0) {
        throw new AppError("INSUFFICIENT_STOCK");
      }
      const balanceAfter = stockBalanceReader(updated);

      const movement = await createStockMovement(tx, {
        balanceAfter,
        createdById: userId,
        note: input.note ?? null,
        partId,
        quantity: input.quantity,
        reference: input.reference ?? null,
        type: "ADJUSTMENT",
      });

      return { movement, stockQuantity: balanceAfter };
    })
    .then(async (result) => {
      await markStoreDirtyIfListed(prisma, partId);
      return result;
    });
}

/** Reads the balance out of a RETURNING row, whatever type the driver chose. */
function stockBalanceReader(
  rows: Array<{ stockQuantity: number | string }>
): number {
  const first = rows[0]?.stockQuantity;
  return typeof first === "string" ? Number.parseInt(first, 10) : (first ?? 0);
}

function costPriceReader(
  rows: Array<{ costPrice?: number | string | null }>
): number | null {
  const first = rows[0]?.costPrice;
  if (first === null || first === undefined) {
    return null;
  }
  return typeof first === "string" ? Number.parseFloat(first) : first;
}

export function getMovement(prisma: PrismaClient, id: string) {
  return findStockMovementUnique(prisma, id);
}
