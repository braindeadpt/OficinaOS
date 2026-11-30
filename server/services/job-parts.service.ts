import type { PrismaClient } from "@generated/client";
import { AuditAction } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import type { AddJobPartInput } from "@shared/schemas/job.schema";
import { getAppInstance } from "../jobs/app-registry.js";
import {
  createPart as createPartRepo,
  deletePartById,
  findJobById,
  findPartWithJob,
} from "../repositories/job-part.repository.js";
import { createStockMovement } from "../repositories/stock-movement.repository.js";
import {
  assertJobFinanciallyMutable,
  assertJobMutable,
} from "../utils/job-mutations.js";
import { createAuditLog } from "./audit.service.js";
import { resettleJobIssuanceLock } from "./invoicing.service.js";
import { alertLowStock } from "./low-stock.service.js";
import { markStoreDirtyIfListed } from "./storefront.service.js";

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

  // Catalog parts decrement stock atomically: the conditional raw update
  // guards against overselling when two jobs consume the last unit, and
  // RETURNING exposes the exact balance for the movement ledger.
  const result = await prisma.$transaction(async (tx) => {
    // A verificação fora da transação não fecha a corrida com a emissão:
    // este UPDATE condicional toma o lock da linha e devolve 0 se a
    // reparação já estiver reclamada/faturada — sem baixa de stock órfã.
    const stillOpen = await tx.$executeRaw`
      UPDATE "jobs" SET "updatedAt" = "updatedAt"
      WHERE "id" = ${jobId}
        AND "invoiceDocId" IS NULL
        AND "invoiceIssuingAt" IS NULL
    `;
    if (stillOpen === 0) {
      return { error: "JOB_INVOICED" as const };
    }

    let decremented: Array<{
      costPrice?: number | string | null;
      stockQuantity: number | string;
    }> = [];
    if (input.partId) {
      decremented = await tx.$queryRaw<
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
    }

    const unitCostAtUse = input.partId ? costPriceReader(decremented) : null;
    const created = await createPartRepo(tx, {
      category: input.category,
      isAccessory: input.isAccessory === true,
      job: { connect: { id: jobId } },
      part: input.partId ? { connect: { id: input.partId } } : undefined,
      partName: input.partName,
      quantity: input.quantity,
      supplier: input.supplier ?? null,
      totalCost,
      unitCostAtUse,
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
  });

  // Consumo de um artigo listado muda o "em stock" da montra pública.
  if (input.partId && !("error" in result)) {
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

  const removed = await prisma.$transaction(async (tx) => {
    // A verificação fora da transação não fecha a corrida com a emissão:
    // este UPDATE condicional toma o lock da linha e devolve 0 se a
    // reparação já estiver reclamada/faturada — sem baixa de stock órfã.
    const stillOpen = await tx.$executeRaw`
      UPDATE "jobs" SET "updatedAt" = "updatedAt"
      WHERE "id" = ${jobId}
        AND "invoiceIssuingAt" IS NULL
        AND "invoiceDocId" IS NULL
    `;
    if (stillOpen === 0) {
      return { error: "JOB_INVOICED" as const };
    }
    await deletePartById(tx, partId);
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
  });

  if (typeof removed === "object" && removed !== null && "error" in removed) {
    return removed;
  }

  if (part.partId) {
    await markStoreDirtyIfListed(prisma, part.partId);
  }

  return true;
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
