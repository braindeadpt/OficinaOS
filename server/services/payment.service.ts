import type { PrismaClient } from "@generated/client";
import { AuditAction } from "@generated/client";
import { JobStatus } from "@shared/constants/job-statuses";
import { AppError } from "@shared/errors/app-error.js";
import type {
  AddPaymentInput,
  PaymentOnDeliveryMethodType,
} from "@shared/schemas/payment.schema";
import { update as jobUpdate } from "../repositories/job.repository.js";
import {
  createPayment as createPaymentRepo,
  deletePaymentById,
  findJobWithPayments,
  findPaymentWithJob,
} from "../repositories/payment.repository.js";
import { isJobInvoiceLocked } from "../utils/job-mutations.js";
import { createAuditLog } from "./audit.service.js";
import {
  computeReceiptMoney,
  eurosToCents,
  sumEurosToCents,
} from "./balance.service.js";
import { resettleJobIssuanceLock } from "./invoicing.service.js";

export interface JobBalance {
  balanceDue: number;
  paidTotal: number;
}

function decimalOrNumber(
  value: { toNumber: () => number } | number | null | undefined
): number {
  if (value == null) {
    return 0;
  }
  return typeof value === "number" ? value : value.toNumber();
}

/**
 * Balance due = (parts + repairs | estimatedCost) − desconto faturado −
 * créditos − sinal − pagamentos líquidos. Partilha a base com
 * `computeReceiptMoney` para o saldo público nunca divergir do aceite.
 */
export function computeJobBalance(job: {
  creditNotes?: { creditTotalCents: number; status: string }[];
  depositAmount?: { toNumber: () => number } | number | null;
  /** Estimativa usada quando ainda não há linhas de peças/reparações —
   * mesma base que `computeReceiptMoney` / recibo público. */
  estimatedCost?: { toNumber: () => number } | number | null;
  /** Desconto global aplicado no documento fiscal (cêntimos) — o saldo
   * mede-se contra o total faturado, não contra a soma das linhas. */
  invoiceDiscountCents?: number | null;
  payments?: { amount: { toNumber: () => number } }[];
  partsUsed: { totalCost: { toNumber: () => number } }[];
  repairs: { price: { toNumber: () => number } }[];
}): JobBalance {
  // Somar em cêntimos desde a origem — nunca acumular floats em euros.
  const partsTotalCents = sumEurosToCents(
    job.partsUsed.map((p) => p.totalCost.toNumber())
  );
  const repairsTotalCents = sumEurosToCents(
    job.repairs.map((r) => r.price.toNumber())
  );
  const paymentsTotalCents = sumEurosToCents(
    (job.payments ?? []).map((p) => p.amount.toNumber())
  );
  // Uma única base com o recibo/tracking/ESC-POS — evita divergência quando
  // ainda só existe estimatedCost (linhas a zero).
  const money = computeReceiptMoney({
    creditNotes: job.creditNotes,
    depositCents: eurosToCents(decimalOrNumber(job.depositAmount)),
    estimatedCostCents: eurosToCents(decimalOrNumber(job.estimatedCost)),
    invoiceDiscountCents: job.invoiceDiscountCents,
    partsTotalCents,
    paymentsTotalCents,
    repairsTotalCents,
  });
  return { balanceDue: money.balanceDue, paidTotal: paymentsTotalCents / 100 };
}

// Payments are allowed on delivered jobs (customers often pay on pickup),
// but never on cancelled or returned jobs.
function isPaymentBlocked(status: string): boolean {
  return status === "CANCELLED" || status === "RETURNED";
}

export async function listForJob(prisma: PrismaClient, jobId: string) {
  const job = await prisma.job.findUnique({
    where: { id: jobId },
    select: { id: true },
  });
  if (!job) {
    return null;
  }
  const [payments, agg] = await prisma.$transaction([
    prisma.payment.findMany({
      where: { jobId },
      orderBy: { createdAt: "asc" },
      include: {
        createdBy: { select: { id: true, name: true, username: true } },
      },
    }),
    prisma.payment.aggregate({
      where: { jobId },
      _sum: { amount: true },
    }),
  ]);
  return { paidTotal: agg._sum.amount?.toNumber() ?? 0, payments };
}

export async function add(
  prisma: PrismaClient,
  jobId: string,
  input: AddPaymentInput,
  userId: string
) {
  const job = await findJobWithPayments(prisma, jobId);
  if (!job) {
    return null;
  }
  if (isPaymentBlocked(job.status)) {
    return { error: "JOB_IN_TERMINAL_STATUS" as const };
  }
  // Reparação faturada: acrescentar pagamentos é PERMITIDO até ao saldo em
  // falta (uma FS por pagar tem de poder ser liquidada) — o teto é
  // garantido pelo PAYMENT_EXCEEDS_BALANCE abaixo. O que fica bloqueado
  // é retirar/alterar pagamentos já registados e marcar PD.

  const { balanceDue } = computeJobBalance(job);
  // Compare in integer cents — float euros can reject/accept by ±0.01.
  if (Math.round(input.amount * 100) > Math.round(balanceDue * 100)) {
    return { error: "PAYMENT_EXCEEDS_BALANCE" as const, balanceDue };
  }

  try {
    const payment = await prisma.$transaction(async (tx) => {
      // Serialize concurrent checkouts on this job and re-read the balance
      // under the lock. The pre-transaction check above is advisory: without
      // the row lock two payments could both validate against the same stale
      // figure and overpay the job.
      await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${jobId} FOR UPDATE`;
      const fresh = await tx.job.findUnique({
        where: { id: jobId },
        select: {
          creditNotes: { select: { creditTotalCents: true, status: true } },
          depositAmount: true,
          invoiceDiscountCents: true,
          payments: { select: { amount: true } },
          partsUsed: { select: { totalCost: true } },
          repairs: { select: { price: true } },
        },
      });
      if (!fresh) {
        throw new AppError("JOB_NOT_FOUND");
      }
      const { balanceDue: current } = computeJobBalance(fresh);
      if (Math.round(input.amount * 100) > Math.round(current * 100)) {
        throw new AppError("PAYMENT_EXCEEDS_BALANCE", { balanceDue: current });
      }

      const created = await createPaymentRepo(tx, {
        amount: input.amount,
        job: { connect: { id: jobId } },
        method: input.method,
        note: input.note ?? null,
        reference: input.reference ?? null,
        createdBy: { connect: { id: userId } },
      });

      await createAuditLog(tx, {
        action: AuditAction.PAYMENT_ADDED,
        jobId,
        metadata: {
          method: input.method,
          paymentId: created.id,
          reference: input.reference ?? null,
        },
        toValue: `${input.amount} ${input.method}`,
        userId,
      });

      return created;
    });

    return payment;
  } catch (error) {
    if (error instanceof AppError && error.code === "PAYMENT_EXCEEDS_BALANCE") {
      const details = error.details as { balanceDue?: number } | undefined;
      if (details?.balanceDue !== undefined) {
        return {
          error: "PAYMENT_EXCEEDS_BALANCE" as const,
          balanceDue: details.balanceDue,
        };
      }
      return { error: "PAYMENT_EXCEEDS_BALANCE" as const };
    }
    throw error;
  }
}

export async function remove(
  prisma: PrismaClient,
  jobId: string,
  paymentId: string,
  userId: string
) {
  const payment = await findPaymentWithJob(prisma, paymentId);
  if (!payment || payment.job.id !== jobId) {
    return { error: "PAYMENT_NOT_FOUND" as const };
  }
  // Removal must be possible after delivery (corrections on paid-out jobs).
  if (isPaymentBlocked(payment.job.status)) {
    return { error: "JOB_IN_TERMINAL_STATUS" as const };
  }
  if (isJobInvoiceLocked(payment.job)) {
    const resettled = await resettleJobIssuanceLock(prisma, payment.job);
    if (resettled !== "mutable") {
      if (resettled === "unknown") {
        throw new AppError("INVOICE_CONFIRMING");
      }
      return { error: "JOB_INVOICED" as const };
    }
  }

  const deleted = await prisma.$transaction(async (tx) => {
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
    await deletePaymentById(tx, paymentId);
    await createAuditLog(tx, {
      action: AuditAction.PAYMENT_DELETED,
      fromValue: `${payment.amount} ${payment.method}`,
      jobId,
      metadata: { paymentId },
      userId,
    });
    return true;
  });

  return deleted;
}

// ─── Paid-on-delivery (one click) ────────────────────────────────────
// Marking stores only the chosen method; the actual Payment row is
// created automatically when the job reaches DELIVERED (settle below).

export async function setPaymentOnDelivery(
  prisma: PrismaClient,
  jobId: string,
  method: PaymentOnDeliveryMethodType,
  userId: string
) {
  // A confirmação fiscal faz chamadas HTTP ao provider — resolve-se FORA
  // da transação para não a manter aberta durante a rede.
  const preJob = await prisma.job.findUnique({
    select: { id: true, invoiceDocId: true, invoiceIssuingAt: true },
    where: { id: jobId },
  });
  if (preJob && isJobInvoiceLocked(preJob)) {
    const resettled = await resettleJobIssuanceLock(prisma, preJob);
    if (resettled !== "mutable") {
      if (resettled === "unknown") {
        throw new AppError("INVOICE_CONFIRMING");
      }
      return { error: "JOB_INVOICED" as const };
    }
  }
  return await prisma.$transaction(async (tx) => {
    // Lock the row and revalidate inside the tx — the prechecks (status,
    // already-marked, balance) race with a concurrent mark/deliver.
    await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${jobId} FOR UPDATE`;
    const job = await findJobWithPayments(tx, jobId);
    if (!job) {
      return null;
    }
    if (isPaymentBlocked(job.status)) {
      return { error: "JOB_IN_TERMINAL_STATUS" as const };
    }
    if (isJobInvoiceLocked(job)) {
      return { error: "JOB_INVOICED" as const };
    }
    if (job.paymentOnDeliveryMethod) {
      return { error: "PAYMENT_ON_DELIVERY_ALREADY_MARKED" as const };
    }
    const { balanceDue } = computeJobBalance(job);
    if (balanceDue <= 0) {
      return { error: "NO_PAYMENT_DUE" as const };
    }

    await jobUpdate(tx, jobId, { paymentOnDeliveryMethod: method }, {});
    await createAuditLog(tx, {
      action: AuditAction.JOB_UPDATED,
      jobId,
      metadata: { autoSource: "PAYMENT_ON_DELIVERY" },
      toValue: method,
      userId,
    });

    return { balanceDue, method };
  });
}

export async function clearPaymentOnDelivery(
  prisma: PrismaClient,
  jobId: string,
  userId: string
) {
  const job = await findJobWithPayments(prisma, jobId);
  if (!job) {
    return null;
  }
  if (!job.paymentOnDeliveryMethod) {
    return { error: "PAYMENT_ON_DELIVERY_NOT_MARKED" as const };
  }

  await prisma.$transaction(async (tx) => {
    await jobUpdate(tx, jobId, { paymentOnDeliveryMethod: null }, {});
    await createAuditLog(tx, {
      action: AuditAction.JOB_UPDATED,
      fromValue: job.paymentOnDeliveryMethod ?? undefined,
      jobId,
      metadata: { autoSource: "PAYMENT_ON_DELIVERY" },
      userId,
    });
  });

  return true;
}

/**
 * Deliver-time hook: when a job marked as paid-on-delivery reaches
 * DELIVERED, record the outstanding balance as a payment and clear the
 * flag — atomically. Skips silently when not marked, not delivered, or
 * when there is nothing left to collect.
 */
export async function settlePaymentOnDelivery(
  prisma: PrismaClient,
  jobId: string,
  userId: string
): Promise<void> {
  const job = await findJobWithPayments(prisma, jobId);
  if (!job?.paymentOnDeliveryMethod || job.status !== JobStatus.DELIVERED) {
    return;
  }
  const method = job.paymentOnDeliveryMethod as PaymentOnDeliveryMethodType;
  const { balanceDue } = computeJobBalance(job);
  if (balanceDue <= 0) {
    // Nothing to collect: just clear the stale mark.
    await jobUpdate(prisma, jobId, { paymentOnDeliveryMethod: null }, {});
    return;
  }

  await prisma.$transaction(async (tx) => {
    // Same lock-and-recheck as `add`: the delivery transition and a manual
    // payment can race, and only the serialized balance may be settled.
    await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${jobId} FOR UPDATE`;
    const fresh = await tx.job.findUnique({
      where: { id: jobId },
      select: {
        creditNotes: { select: { creditTotalCents: true, status: true } },
        depositAmount: true,
        invoiceDiscountCents: true,
        payments: { select: { amount: true } },
        partsUsed: { select: { totalCost: true } },
        repairs: { select: { price: true } },
      },
    });
    if (!fresh) {
      throw new AppError("JOB_NOT_FOUND");
    }
    const { balanceDue: current } = computeJobBalance(fresh);
    if (current <= 0) {
      // Settled by someone else in the meantime: clear the stale mark only.
      await jobUpdate(tx, jobId, { paymentOnDeliveryMethod: null }, {});
      return;
    }

    const created = await createPaymentRepo(tx, {
      amount: current,
      job: { connect: { id: jobId } },
      method,
      note: null,
      reference: null,
      createdBy: { connect: { id: userId } },
    });

    await createAuditLog(tx, {
      action: AuditAction.PAYMENT_ADDED,
      jobId,
      metadata: {
        autoSource: "PAYMENT_ON_DELIVERY",
        method,
        paymentId: created.id,
      },
      toValue: `${current} ${method}`,
      userId,
    });

    await jobUpdate(tx, jobId, { paymentOnDeliveryMethod: null }, {});
  });
}
