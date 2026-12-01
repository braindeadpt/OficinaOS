import type { Prisma, PrismaClient } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import type {
  CreateRepairInput,
  ListRepairsQueryInput,
  UpdateRepairInput,
} from "@shared/schemas/repair-catalog.schema";
import {
  countJobRepairsByRepairId,
  count as countRepairs,
  create as createRepair,
  deleteRepair as deleteRepairRepo,
  findMany as findManyRepairs,
  findSortKey as findRepairSortKey,
  findUnique as findRepairUnique,
  update as updateRepair,
} from "../repositories/repair.repository.js";
import {
  assertServiceCodeAvailable,
  assertServiceCodeEditable,
  generateUniqueServiceCode,
  normalizeItemCode,
  retryGeneratedCodeCollision,
} from "../utils/item-code.js";
import {
  keysetOrderBy,
  requireKeysetCursor,
  withKeyset,
} from "../utils/keyset.js";
import { markPricesDirty } from "./market-prices.service.js";

export async function list(prisma: PrismaClient, query: ListRepairsQueryInput) {
  const { cursor, limit, search, category, isActive } = query;

  const where: Prisma.RepairCatalogWhereInput = {};
  if (category) {
    where.category = category as Prisma.EnumRepairCategoryFilter;
  }
  if (isActive !== undefined) {
    where.isActive = isActive;
  }
  if (search) {
    where.name = { contains: search, mode: "insensitive" };
  }
  // The list is sorted by name, so a page must resume on name too — paging on
  // id alone would re-emit rows the caller already has and skip others.
  let pageWhere = where;
  if (cursor) {
    const sortKey = await findRepairSortKey(prisma, cursor);
    pageWhere = withKeyset(
      where,
      requireKeysetCursor(sortKey, "name"),
      "name",
      "asc"
    );
  }

  const [repairs, totalCount] = await Promise.all([
    findManyRepairs(prisma, pageWhere, keysetOrderBy("name", "asc"), limit + 1),
    cursor ? Promise.resolve(null) : countRepairs(prisma, where),
  ]);

  let nextCursor: string | null = null;
  if (repairs.length > limit) {
    const last = repairs.pop();
    if (last) {
      nextCursor = last.id;
    }
  }

  return { nextCursor, repairs, totalCount };
}

export async function getById(prisma: PrismaClient, id: string) {
  return await findRepairUnique(prisma, id);
}

export async function create(prisma: PrismaClient, input: CreateRepairInput) {
  const createWithCode = async (code: string) =>
    await createRepair(prisma, {
      code,
      category: input.category,
      defaultPrice: input.defaultPrice,
      name: input.name,
    });
  let repair: Awaited<ReturnType<typeof createWithCode>>;
  if (input.code) {
    const code = normalizeItemCode(input.code);
    await assertServiceCodeAvailable(prisma, code);
    repair = await createWithCode(code);
  } else {
    repair = await retryGeneratedCodeCollision(async () =>
      createWithCode(await generateUniqueServiceCode(prisma))
    );
  }
  await markPricesDirty(prisma).catch(() => null);
  return repair;
}

export async function update(
  prisma: PrismaClient,
  id: string,
  input: UpdateRepairInput
) {
  const existing = await findRepairUnique(prisma, id);
  if (!existing) {
    return null;
  }

  const normalizedInput =
    input.code === undefined
      ? input
      : { ...input, code: normalizeItemCode(input.code) };
  if (normalizedInput.code && normalizedInput.code !== existing.code) {
    await assertServiceCodeEditable(prisma, id);
    await assertServiceCodeAvailable(prisma, normalizedInput.code, id);
  }

  const updated = await updateRepair(prisma, id, normalizedInput);
  await markPricesDirty(prisma).catch(() => null);
  return updated;
}

export async function toggleActive(
  prisma: PrismaClient,
  id: string,
  isActive: boolean
) {
  const existing = await findRepairUnique(prisma, id);
  if (!existing) {
    return null;
  }

  const updated = await updateRepair(prisma, id, { isActive });
  await markPricesDirty(prisma).catch(() => null);
  return updated;
}

export async function remove(prisma: PrismaClient, id: string) {
  const existing = await findRepairUnique(prisma, id);
  if (!existing) {
    return null;
  }

  const refCount = await countJobRepairsByRepairId(prisma, id);
  if (refCount > 0) {
    throw new AppError("REPAIR_IN_USE");
  }

  const deleted = await deleteRepairRepo(prisma, id);
  await markPricesDirty(prisma).catch(() => null);
  return deleted;
}
