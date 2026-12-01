import type { PrismaClient } from "@generated/client";
import { AuditAction } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import { normalVatRatePercent } from "@shared/fiscal.js";
import type { AddJobPartInput } from "@shared/schemas/job.schema";
import { getAppInstance } from "../jobs/app-registry.js";
import {
  createPart as createPartRepo,
  deletePartById,
  findJobById,
  findPartWithJob,
} from "../repositories/job-part.repository.js";
import { getOrCreateShopSettings } from "../repositories/settings.repository.js";
import { createStockMovement } from "../repositories/stock-movement.repository.js";
import {
  assertJobFinanciallyMutable,
  assertJobMutable,
} from "../utils/job-mutations.js";
import { createAuditLog } from "./audit.service.js";
import { resettleJobIssuanceLock } from "./invoicing.service.js";
import { alertLowStock } from "./low-stock.service.js";
import { markStoreDirtyIfListed } from "./storefront.service.js";

function jobMutationError(job: {
  invoiceDocId?: string | null;
  invoiceIssuingAt?: Date | null;
  status: string;
}) {
  return assertJobMutable(job) ?? assertJobFinanciallyMutable(job);
}

async function lockJobForPartMutation(
  tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0],
  jobId: string
) {
  await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${jobId} FOR UPDATE`;
  return await tx.job.findUnique({
    select: { invoiceDocId: true, invoiceIssuingAt: true, status: true },
    where: { id: jobId },
  });
}

function resolveJobPartCode(
  catalogCode: string | undefined,
  tradeInCode: string | undefined,
  partId: string | undefined
): string | null {
  if (catalogCode) {
    return catalogCode;
  }
  if (tradeInCode) {
    return tradeInCode;
  }
  return partId ? null : "PRT-GENERICO";
}

async function decrementCatalogPart(
  tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0],
  input: AddJobPartInput,
  userId: string
): Promise<{ error: "INSUFFICIENT_STOCK" } | { costPrice: number | null }> {
  if (!input.partId) {
    return { costPrice: null };
  }
  const decremented = await tx.$queryRaw<
    Array<{
      costPrice?: number | string | null;
      stockQuantity: number | string;
    }>
  >`
    UPDATE "parts_catalog"
    SET "stockQuantity" = "stockQuantity" - ${input.quantity}
    WHERE "id" = ${input.partId} AND "stockQuantity" >= ${input.quantity}
    RETURNING "stockQuantity", "costPrice"
  `;
  if (decremented.length === 0) {
    return { error: "INSUFFICIENT_STOCK" as const };
  }

  await createStockMovement(tx, {
    balanceAfter: decrementedReader(decremented),
    createdById: userId,
    partId: input.partId,
    quantity: -input.quantity,
    type: "CONSUMPTION",
  });
  return { costPrice: costPriceReader(decremented) };
}

async function claimTradeInForJobPart(
  tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0],
  tradeInId: string | undefined
): Promise<void> {
  if (!tradeInId) {
    return;
  }
  const claimed = await tx.tradeIn.updateMany({
    data: { status: "SOLD" },
    where: { id: tradeInId, status: "PURCHASED" },
  });
  if (claimed.count === 0) {
    throw new AppError("TRADE_IN_INVALID_STATE");
  }
}

async function createJobPartAfterLock(
  tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0],
  jobId: string,
  input: AddJobPartInput,
  userId: string,
  totalCost: number,
  tradeInCode: string | undefined,
  tradeInCost: number | null
) {
  const stockResult = await decrementCatalogPart(tx, input, userId);
  if ("error" in stockResult) {
    return stockResult;
  }
  await claimTradeInForJobPart(tx, input.tradeInId);
  const catalogPart = input.partId
    ? await tx.partsCatalog.findUnique({
        select: { code: true },
        where: { id: input.partId },
      })
    : null;

  let unitCostAtUse: number | null = null;
  if (input.tradeInId) {
    unitCostAtUse = tradeInCost;
  } else if (input.partId) {
    unitCostAtUse = stockResult.costPrice;
  }
  const normalRatePercent = input.tradeInId
    ? normalVatRatePercent((await getOrCreateShopSettings(tx)).fiscalRegion)
    : null;
  const created = await createPartRepo(tx, {
    category: input.category,
    isAccessory: input.isAccessory === true,
    itemCode: resolveJobPartCode(catalogPart?.code, tradeInCode, input.partId),
    job: { connect: { id: jobId } },
    part: input.partId ? { connect: { id: input.partId } } : undefined,
    partName: input.partName,
    quantity: input.quantity,
    supplier: input.supplier ?? null,
    taxExemptionReason: input.tradeInId ? "M13" : null,
    marginVatRatePercent: normalRatePercent,
    totalCost,
    unitCostAtUse,
    tradeIn: input.tradeInId ? { connect: { id: input.tradeInId } } : undefined,
    unitPrice: input.unitPrice,
    createdBy: { connect: { id: userId } },
  });

  // Alert OWNERs when this consumption pushed a catalog part to its
  // reorder level. Runs inside the same tx and swallows its own errors.
  if (input.partId) {
    const app = getAppInstance();
    if (app) {
      await alertLowStock(app, input.partId, tx);
    }
  }

  await createAuditLog(tx, {
    action: AuditAction.PART_ADDED,
    jobId,
    metadata: { partId: input.partId, totalCost },
    toValue: `${input.partName} x${input.quantity}`,
    userId,
  });

  return created;
}

export async function add(
  prisma: PrismaClient,
  jobId: string,
  input: AddJobPartInput,
  userId: string
) {
  const job = await findJobById(prisma, jobId);
  if (!job) {
    return null;
  }
  const mutabilityError = assertJobMutable(job);
  if (mutabilityError) {
    return mutabilityError;
  }
  const invoiceError = assertJobFinanciallyMutable(job);
  if (invoiceError) {
    const resettled = await resettleJobIssuanceLock(prisma, job);
    if (resettled !== "mutable") {
      if (resettled === "unknown") {
        throw new AppError("INVOICE_CONFIRMING");
      }
      return invoiceError;
    }
  }

  const totalCost = input.unitPrice * input.quantity;

  const tradeIn = input.tradeInId
    ? await prisma.tradeIn.findUnique({ where: { id: input.tradeInId } })
    : null;
  if (
    input.tradeInId &&
    (!tradeIn || tradeIn.status !== "PURCHASED" || input.quantity !== 1)
  ) {
    throw new AppError("TRADE_IN_INVALID_STATE");
  }

  // Catalog parts decrement stock atomically: the conditional raw update
  // guards against overselling when two jobs consume the last unit, and
  // RETURNING exposes the exact balance for the movement ledger.
  const result = await prisma.$transaction(async (tx) => {
    const lockedJob = await lockJobForPartMutation(tx, jobId);
    if (!lockedJob) {
      return null;
    }
    const lockedMutationError = jobMutationError(lockedJob);
    if (lockedMutationError) {
      return lockedMutationError;
    }

    return await createJobPartAfterLock(
      tx,
      jobId,
      input,
      userId,
      totalCost,
      tradeIn?.code,
      tradeIn?.purchasePrice === null || tradeIn?.purchasePrice === undefined
        ? null
        : Number(tradeIn.purchasePrice)
    );
  });

  // Consumo de um artigo listado muda o "em stock" da montra pública.
  if (input.partId && result && !("error" in result)) {
    await markStoreDirtyIfListed(prisma, input.partId);
  }

  return result;
}

export async function remove(
  prisma: PrismaClient,
  jobId: string,
  partId: string,
  userId: string
) {
  const part = await findPartWithJob(prisma, partId, jobId);
  if (!part) {
    return null;
  }
  const mutabilityError = assertJobMutable(part.job);
  if (mutabilityError) {
    return mutabilityError;
  }
  // Retirar peça de reparação faturada também fica bloqueado — a devolução
  // de stock associada não pode acontecer depois do documento fiscal.
  const invoiceError = assertJobFinanciallyMutable(part.job);
  if (invoiceError) {
    const resettled = await resettleJobIssuanceLock(prisma, part.job);
    if (resettled !== "mutable") {
      if (resettled === "unknown") {
        throw new AppError("INVOICE_CONFIRMING");
      }
      return invoiceError;
    }
  }

  const result = await prisma.$transaction(async (tx) => {
    const lockedJob = await lockJobForPartMutation(tx, jobId);
    if (!lockedJob) {
      return null;
    }
    const lockedMutationError = jobMutationError(lockedJob);
    if (lockedMutationError) {
      return lockedMutationError;
    }

    await deletePartById(tx, partId);
    // Uma revenda ligada retirada antes da fatura volta ao stock de retomas.
    if (part.tradeInId) {
      await tx.tradeIn.updateMany({
        data: { status: "PURCHASED" },
        where: { id: part.tradeInId, status: "SOLD" },
      });
    }
    // Restore stock for catalog parts consumed by this line.
    if (part.partId) {
      const updated = await tx.partsCatalog.update({
        where: { id: part.partId },
        data: { stockQuantity: { increment: part.quantity } },
        select: { stockQuantity: true },
      });
      await createStockMovement(tx, {
        balanceAfter: updated.stockQuantity,
        createdById: userId,
        partId: part.partId,
        quantity: part.quantity,
        type: "RETURN",
      });
    }
    await createAuditLog(tx, {
      action: AuditAction.PART_REMOVED,
      fromValue: `${part.partName} x${part.quantity}`,
      jobId,
      userId,
    });
    return true;
  });

  if (part.partId && result === true) {
    await markStoreDirtyIfListed(prisma, part.partId);
  }

  return result;
}

function costPriceReader(
  rows: Array<{ costPrice?: number | string | null }>
): number | null {
  const first = rows[0]?.costPrice;
  if (first === null || first === undefined) {
    return null;
  }
  return Number(first);
}

function decrementedReader(
  rows: Array<{ stockQuantity: number | string }>
): number {
  // RETURNING echoes the column as written in the query — "stockQuantity",
  // camelCase and quoted — not the snake_case alias an earlier draft assumed.
  // Reading "stock_quantity" here silently yielded undefined, so every
  // CONSUMPTION movement was recorded with balanceAfter 0.
  const first = rows[0]?.stockQuantity;
  return typeof first === "string" ? Number.parseInt(first, 10) : (first ?? 0);
}
