import type { Prisma, PrismaClient } from "@generated/client";
import { AuditAction } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import type {
  CreatePartInput,
  ListPartsQueryInput,
  UpdatePartInput,
} from "@shared/schemas/parts-catalog.schema";
import {
  countJobPartsByPartId,
  count as countParts,
  create as createPart,
  deletePart as deletePartRepo,
  findMany as findManyParts,
  findSortKey as findPartSortKey,
  findUnique as findPartUnique,
  update as updatePart,
} from "../repositories/part.repository.js";
import {
  countStockMovements,
  createStockMovement,
} from "../repositories/stock-movement.repository.js";
import {
  assertPartCodeAvailable,
  assertPartCodeEditable,
  generateUniquePartCode,
  normalizeItemCode,
  retryGeneratedCodeCollision,
} from "../utils/item-code.js";
import {
  keysetOrderBy,
  requireKeysetCursor,
  withKeyset,
} from "../utils/keyset.js";
import { createAuditLog } from "./audit.service.js";
import { markPricesDirty } from "./market-prices.service.js";
import { markStoreDirty } from "./storefront.service.js";

async function readLockedCost(
  tx: Prisma.TransactionClient,
  partId: string
): Promise<number | null> {
  const rows = await tx.$queryRaw<Array<{ costPrice: unknown }>>`
    SELECT "costPrice" FROM "parts_catalog" WHERE "id" = ${partId} FOR UPDATE
  `;
  const value = rows[0]?.costPrice;
  return value === null || value === undefined ? null : Number(value);
}

function costInputChanged(
  lockedCost: number | null,
  inputCost: number | null | undefined
): boolean {
  if (inputCost === undefined) {
    return false;
  }
  if (inputCost === null) {
    return lockedCost !== null;
  }
  return lockedCost !== inputCost;
}

function auditCostValues(cost: number | null | undefined): string {
  return cost === null || cost === undefined ? "sem custo" : String(cost);
}

export async function list(prisma: PrismaClient, query: ListPartsQueryInput) {
  const { category, cursor, isActive, limit, needsRestock, search } = query;

  const where: Prisma.PartsCatalogWhereInput = {};
  if (category) {
    where.category = category as Prisma.EnumPartCategoryFilter<"PartsCatalog">;
  }
  if (isActive !== undefined) {
    where.isActive = isActive;
  }
  if (search) {
    where.name = { contains: search, mode: "insensitive" };
  }
  if (needsRestock) {
    // Same threshold as the owner low-stock alert (see shared/utils/stock-level):
    // a configured reorder level with stock at or below it.
    where.AND = [
      { reorderLevel: { gt: 0 } },
      { stockQuantity: { lte: prisma.partsCatalog.fields.reorderLevel } },
    ];
  }
  // The list is sorted by name, so a page must resume on name too — paging on
  // id alone would re-emit rows the caller already has and skip others.
  let pageWhere = where;
  if (cursor) {
    const sortKey = await findPartSortKey(prisma, cursor);
    pageWhere = withKeyset(
      where,
      requireKeysetCursor(sortKey, "name"),
      "name",
      "asc"
    );
  }

  const [parts, totalCount] = await Promise.all([
    findManyParts(prisma, pageWhere, keysetOrderBy("name", "asc"), limit + 1),
    cursor ? Promise.resolve(null) : countParts(prisma, where),
  ]);

  let nextCursor: string | null = null;
  if (parts.length > limit) {
    const last = parts.pop();
    if (last) {
      nextCursor = last.id;
    }
  }

  return { nextCursor, parts, totalCount };
}

export async function getById(prisma: PrismaClient, id: string) {
  return await findPartUnique(prisma, id);
}

export async function create(
  prisma: PrismaClient,
  input: CreatePartInput,
  userId?: string
) {
  if (input.supplierId) {
    const supplier = await prisma.supplier.findUnique({
      where: { id: input.supplierId },
      select: { id: true },
    });
    if (!supplier) {
      throw new AppError("NOT_FOUND");
    }
  }
  const initialStock = input.stockQuantity ?? 0;
  const buildData = (code: string) => ({
    code,
    category: input.category,
    defaultPrice: input.defaultPrice,
    listedOnline: input.listedOnline ?? false,
    name: input.name,
    reorderLevel: input.reorderLevel ?? 0,
    stockQuantity: initialStock,
    supplier: input.supplier ?? null,
    ...(input.supplierId
      ? { supplierRef: { connect: { id: input.supplierId } } }
      : {}),
  });
  // The initial count used to be dropped (stock always started at 0). When
  // there is opening stock it is recorded as a PURCHASE so the movement
  // ledger and the physical count agree from day one.
  const createWithCode = async (code: string) => {
    const data = buildData(code);
    return initialStock > 0 && userId
      ? await prisma.$transaction(async (tx) => {
          const created = await createPart(tx, data);
          await createStockMovement(tx, {
            balanceAfter: created.stockQuantity,
            createdById: userId,
            note: "Stock inicial",
            partId: created.id,
            quantity: initialStock,
            supplier: input.supplier ?? null,
            type: "PURCHASE",
          });
          return created;
        })
      : await createPart(prisma, data);
  };
  let part: Awaited<ReturnType<typeof createWithCode>>;
  if (input.code) {
    const code = normalizeItemCode(input.code);
    await assertPartCodeAvailable(prisma, code);
    part = await createWithCode(code);
  } else {
    part = await retryGeneratedCodeCollision(async () =>
      createWithCode(await generateUniquePartCode(prisma))
    );
  }
  if (part.listedOnline) {
    await markStoreDirty(prisma).catch(() => null);
  }
  await markPricesDirty(prisma).catch(() => null);
  return part;
}

export async function update(
  prisma: PrismaClient,
  id: string,
  input: UpdatePartInput,
  userId: string
) {
  const part = await findPartUnique(prisma, id);
  if (!part) {
    return null;
  }
  if (input.supplierId) {
    const supplier = await prisma.supplier.findUnique({
      where: { id: input.supplierId },
      select: { id: true },
    });
    if (!supplier) {
      throw new AppError("NOT_FOUND");
    }
  }

  const normalizedInput =
    input.code === undefined
      ? input
      : { ...input, code: normalizeItemCode(input.code) };
  if (normalizedInput.code && normalizedInput.code !== part.code) {
    await assertPartCodeEditable(prisma, id);
    await assertPartCodeAvailable(prisma, normalizedInput.code, id);
  }

  const markDirty = async (listedBefore: boolean, listedAfter?: boolean) => {
    if (listedBefore || listedAfter) {
      await markStoreDirty(prisma).catch(() => null);
    }
  };

  // Physical count: absolute `stockQuantity` plus `expectedStock` (qty when
  // counting started). Lock the row, refuse if live stock drifted (e.g. a
  // concurrent POS sale), then write the counted target. Never overwrite a
  // concurrent sale by applying a stale absolute count onto a moved balance.
  if (input.stockQuantity === undefined) {
    const { expectedStock: _ignoredExpected, ...fieldsOnly } = normalizedInput;
    const updated =
      input.costPrice === undefined
        ? await updatePart(prisma, id, fieldsOnly)
        : await prisma.$transaction(async (tx) => {
            const lockedCost = await readLockedCost(tx, id);
            const row = await updatePart(tx, id, fieldsOnly);
            if (costInputChanged(lockedCost, input.costPrice)) {
              await createAuditLog(tx, {
                action: AuditAction.COST_UPDATED,
                fromValue: auditCostValues(lockedCost),
                jobId: null,
                metadata: { partId: id, partName: part.name },
                toValue: auditCostValues(input.costPrice),
                userId,
              });
            }
            return row;
          });
    await markDirty(part.listedOnline, updated.listedOnline);
    await markPricesDirty(prisma).catch(() => null);
    return updated;
  }

  const targetStock = input.stockQuantity;
  if (targetStock < 0) {
    throw new AppError("VALIDATION_ERROR");
  }
  if (input.expectedStock === undefined) {
    throw new AppError("VALIDATION_ERROR");
  }
  const expectedStock = input.expectedStock;
  const {
    stockQuantity: _target,
    expectedStock: _expected,
    ...rest
  } = normalizedInput;
  const updated = await prisma.$transaction(async (tx) => {
    const lockedStock = await tx.$queryRaw<
      Array<{ stockQuantity: number | string }>
    >`
      SELECT "stockQuantity" FROM "parts_catalog" WHERE "id" = ${id} FOR UPDATE
    `;
    if (lockedStock.length === 0) {
      throw new AppError("NOT_FOUND");
    }
    const currentRaw = lockedStock[0]?.stockQuantity;
    const currentStock =
      typeof currentRaw === "string"
        ? Number.parseInt(currentRaw, 10)
        : Number(currentRaw ?? 0);
    if (currentStock !== expectedStock) {
      throw new AppError("STOCK_CHANGED");
    }
    const stockDelta = targetStock - currentStock;
    const lockedCost =
      input.costPrice === undefined ? null : await readLockedCost(tx, id);
    const part2 = await updatePart(tx, id, {
      ...rest,
      stockQuantity: targetStock,
    });
    if (stockDelta !== 0) {
      await createStockMovement(tx, {
        balanceAfter: part2.stockQuantity,
        createdById: userId,
        partId: id,
        quantity: stockDelta,
        type: "ADJUSTMENT",
      });
    }
    if (costInputChanged(lockedCost, input.costPrice)) {
      await createAuditLog(tx, {
        action: AuditAction.COST_UPDATED,
        fromValue: auditCostValues(lockedCost),
        jobId: null,
        metadata: { partId: id, partName: part.name },
        toValue: auditCostValues(input.costPrice),
        userId,
      });
    }
    return part2;
  });
  // Stock de um artigo listado afeta o "em stock" da montra pública.
  await markDirty(part.listedOnline, updated.listedOnline);
  await markPricesDirty(prisma).catch(() => null);
  return updated;
}

export async function toggleActive(
  prisma: PrismaClient,
  id: string,
  isActive: boolean
) {
  const part = await findPartUnique(prisma, id);
  if (!part) {
    return null;
  }

  const updated = await updatePart(prisma, id, { isActive });
  if (part.listedOnline) {
    await markStoreDirty(prisma).catch(() => null);
  }
  await markPricesDirty(prisma).catch(() => null);
  return updated;
}

export async function remove(prisma: PrismaClient, id: string) {
  return await prisma.$transaction(async (tx) => {
    // Stock writers update the same catalog row and keep its write lock until
    // commit. Locking the row before counting ledger rows serializes this
    // delete with them; otherwise a movement committed between the check and
    // the delete would be detached by the SetNull FK introduced for import undo.
    const locked = await tx.$queryRaw<
      Array<{ id: string; listedOnline: boolean }>
    >`
      SELECT "id", "listedOnline" FROM "parts_catalog"
      WHERE "id" = ${id}
      FOR UPDATE
    `;
    const part = locked[0];
    if (!part) {
      return null;
    }

    const [refCount, movementCount] = await Promise.all([
      countJobPartsByPartId(tx, id),
      countStockMovements(tx, { partId: id }),
    ]);
    if (refCount > 0 || movementCount > 0) {
      throw new AppError("PART_IN_USE");
    }

    const deleted = await deletePartRepo(tx, id);
    if (deleted.listedOnline) {
      await markStoreDirty(tx).catch(() => null);
    }
    await markPricesDirty(tx).catch(() => null);
    return deleted;
  });
}

/** Valor do stock ao custo médio conhecido, com cobertura de custo. */
export async function stockValuation(prisma: PrismaClient) {
  const rows = await prisma.$queryRaw<
    Array<{
      known: number | string;
      total: number | string;
      value: number | string;
    }>
  >`
    SELECT
      COALESCE(SUM("stockQuantity" * "costPrice"), 0)::text AS value,
      COUNT(*) FILTER (WHERE "stockQuantity" > 0)::int AS total,
      COUNT(*) FILTER (WHERE "stockQuantity" > 0 AND "costPrice" IS NOT NULL)::int AS known
    FROM "parts_catalog"
    WHERE "isActive" = true
  `;
  const row = rows[0];
  return {
    coverage: {
      known: Number(row?.known ?? 0),
      total: Number(row?.total ?? 0),
    },
    value: Number(row?.value ?? 0),
  };
}
