import type { PrismaClient } from "@generated/client";
import { AuditAction, type RepairCategory } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import type { AddJobRepairInput } from "@shared/schemas/job.schema";
import {
  createRepair as createRepairRepo,
  deleteRepairById,
  findDuplicateRepair,
  findJobById,
  findRepairWithJob,
} from "../repositories/job-repair.repository.js";
import {
  assertJobFinanciallyMutable,
  assertJobMutable,
} from "../utils/job-mutations.js";
import { createAuditLog } from "./audit.service.js";
import { resettleJobIssuanceLock } from "./invoicing.service.js";

export async function add(
  prisma: PrismaClient,
  jobId: string,
  input: AddJobRepairInput,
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

  if (input.repairId) {
    const existing = await findDuplicateRepair(prisma, jobId, input.repairId);
    if (existing) {
      return { error: "DUPLICATE_REPAIR" as const };
    }
  }

  const catalogRepair = input.repairId
    ? await prisma.repairCatalog.findUnique({
        select: { code: true },
        where: { id: input.repairId },
      })
    : null;

  const jobRepair = await prisma.$transaction(async (tx) => {
    // Recheck dentro da transação com lock da linha: uma emissão que
    // reclame a reparação depois da verificação externa é aqui recusada —
    // nenhuma escrita financeira acontece depois de a fatura ler as linhas.
    const stillOpen = await tx.$executeRaw`
      UPDATE "jobs" SET "updatedAt" = "updatedAt"
      WHERE "id" = ${jobId}
        AND "invoiceDocId" IS NULL
        AND "invoiceIssuingAt" IS NULL
    `;
    if (stillOpen === 0) {
      return { error: "JOB_INVOICED" as const };
    }
    const created = await createRepairRepo(tx, {
      itemCode: catalogRepair?.code ?? "SRV-REPARACAO",
      job: { connect: { id: jobId } },
      repair: input.repairId ? { connect: { id: input.repairId } } : undefined,
      repairName: input.repairName,
      category: input.category as RepairCategory,
      price: input.price,
      createdBy: { connect: { id: userId } },
    });

    await createAuditLog(tx, {
      jobId,
      userId,
      action: AuditAction.REPAIR_ADDED,
      toValue: `${input.repairName} — ${input.price}`,
      metadata: { repairId: input.repairId },
    });

    return created;
  });

  return jobRepair;
}

export async function remove(
  prisma: PrismaClient,
  jobId: string,
  repairId: string,
  userId: string
) {
  const repair = await findRepairWithJob(prisma, repairId, jobId);
  if (!repair) {
    return null;
  }
  const mutabilityError = assertJobMutable(repair.job);
  if (mutabilityError) {
    return mutabilityError;
  }
  const invoiceError = assertJobFinanciallyMutable(repair.job);
  if (invoiceError) {
    const resettled = await resettleJobIssuanceLock(prisma, repair.job);
    if (resettled !== "mutable") {
      if (resettled === "unknown") {
        throw new AppError("INVOICE_CONFIRMING");
      }
      return invoiceError;
    }
  }

  const removed = await prisma.$transaction(async (tx) => {
    // Recheck dentro da transação com lock da linha: uma emissão que
    // reclame a reparação depois da verificação externa é aqui recusada —
    // nenhuma escrita financeira acontece depois de a fatura ler as linhas.
    const stillOpen = await tx.$executeRaw`
      UPDATE "jobs" SET "updatedAt" = "updatedAt"
      WHERE "id" = ${jobId}
        AND "invoiceDocId" IS NULL
        AND "invoiceIssuingAt" IS NULL
    `;
    if (stillOpen === 0) {
      return { error: "JOB_INVOICED" as const };
    }
    await deleteRepairById(tx, repairId);
    await createAuditLog(tx, {
      jobId,
      userId,
      action: AuditAction.REPAIR_REMOVED,
      fromValue: `${repair.repairName} — ${repair.price}`,
    });
    return true;
  });

  return removed;
}
