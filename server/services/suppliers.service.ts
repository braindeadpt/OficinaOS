import type { PrismaClient } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import type {
  createSupplierRmaSchema,
  createSupplierSchema,
  updateSupplierRmaSchema,
  updateSupplierSchema,
} from "@shared/schemas/supplier.schema";
import type { z } from "zod";

type CreateSupplierInput = z.infer<typeof createSupplierSchema>;
type UpdateSupplierInput = z.infer<typeof updateSupplierSchema>;
type CreateRmaInput = z.infer<typeof createSupplierRmaSchema>;
type UpdateRmaInput = z.infer<typeof updateSupplierRmaSchema>;

const SUPPLIER_LIST_TAKE = 500;

export async function listSuppliers(
  prisma: PrismaClient,
  opts: { search?: string; includeInactive?: boolean }
) {
  const where = {
    ...(opts.includeInactive ? {} : { isActive: true }),
    ...(opts.search
      ? { name: { contains: opts.search, mode: "insensitive" as const } }
      : {}),
  };
  // Fetch one extra row to detect truncation without a separate COUNT.
  const rows = await prisma.supplier.findMany({
    where,
    orderBy: { name: "asc" },
    include: { _count: { select: { rmas: true } } },
    take: SUPPLIER_LIST_TAKE + 1,
  });
  const truncated = rows.length > SUPPLIER_LIST_TAKE;
  const data = truncated ? rows.slice(0, SUPPLIER_LIST_TAKE) : rows;
  return {
    data,
    total: truncated ? null : data.length,
    truncated,
  };
}

export function createSupplier(
  prisma: PrismaClient,
  input: CreateSupplierInput
) {
  return prisma.supplier.create({ data: input });
}

export async function updateSupplier(
  prisma: PrismaClient,
  id: string,
  input: UpdateSupplierInput
) {
  const existing = await prisma.supplier.findUnique({ where: { id } });
  if (!existing) {
    throw new AppError("NOT_FOUND");
  }
  return prisma.supplier.update({ where: { id }, data: input });
}

/** Detail view: supplier + linked catalog parts + recent RMAs. */
export async function getSupplierDetail(prisma: PrismaClient, id: string) {
  const supplier = await prisma.supplier.findUnique({
    where: { id },
    include: {
      parts: {
        where: { isActive: true },
        orderBy: { name: "asc" },
        select: {
          id: true,
          name: true,
          category: true,
          defaultPrice: true,
          stockQuantity: true,
        },
        take: 500,
      },
      rmas: {
        orderBy: { createdAt: "desc" },
        include: {
          part: { select: { id: true, name: true } },
          createdBy: { select: { id: true, name: true, username: true } },
        },
        take: 200,
      },
    },
  });
  if (!supplier) {
    throw new AppError("NOT_FOUND");
  }
  return supplier;
}

const RMA_LIST_TAKE = 500;

export async function listRmas(
  prisma: PrismaClient,
  opts: { supplierId?: string; status?: string; jobId?: string }
) {
  const where = {
    ...(opts.supplierId ? { supplierId: opts.supplierId } : {}),
    ...(opts.jobId ? { jobId: opts.jobId } : {}),
    ...(opts.status ? { status: opts.status as never } : {}),
  };
  const rows = await prisma.supplierRma.findMany({
    where,
    orderBy: { createdAt: "desc" },
    include: {
      supplier: { select: { id: true, name: true } },
      job: { select: { id: true, jobCode: true } },
      part: { select: { id: true, name: true } },
      createdBy: { select: { id: true, name: true, username: true } },
    },
    take: RMA_LIST_TAKE + 1,
  });
  const truncated = rows.length > RMA_LIST_TAKE;
  const data = truncated ? rows.slice(0, RMA_LIST_TAKE) : rows;
  return { data, total: truncated ? null : data.length, truncated };
}

export async function createRma(
  prisma: PrismaClient,
  input: CreateRmaInput,
  userId: string
) {
  const supplier = await prisma.supplier.findUnique({
    where: { id: input.supplierId },
  });
  if (!supplier) {
    throw new AppError("NOT_FOUND");
  }
  const { jobCode, ...rmaInput } = input;
  const job = jobCode
    ? await prisma.job.findUnique({ where: { jobCode } })
    : null;
  if (jobCode && !job) {
    throw new AppError("JOB_NOT_FOUND");
  }
  if (input.partId) {
    const part = await prisma.partsCatalog.findUnique({
      where: { id: input.partId },
    });
    if (!part) {
      throw new AppError("NOT_FOUND");
    }
  }
  return prisma.supplierRma.create({
    data: { ...rmaInput, jobId: job?.id, createdById: userId },
    include: {
      supplier: { select: { id: true, name: true } },
      part: { select: { id: true, name: true } },
    },
  });
}

const TERMINAL_RMA_STATUSES = new Set(["RESOLVED", "CANCELLED"]);

// RMA lifecycle: OPEN → SENT → RECEIVED → RESOLVED, CANCELLED from any
// non-terminal state. A terminal RMA can only be reopened to OPEN, which
// clears sentAt/resolvedAt — anything else is INVALID_TRANSITION (409).
const RMA_TRANSITIONS: Record<string, string[]> = {
  OPEN: ["SENT", "CANCELLED"],
  SENT: ["RECEIVED", "CANCELLED"],
  RECEIVED: ["RESOLVED", "CANCELLED"],
  RESOLVED: ["OPEN"],
  CANCELLED: ["OPEN"],
};

export async function updateRma(
  prisma: PrismaClient,
  id: string,
  input: UpdateRmaInput
) {
  const existing = await prisma.supplierRma.findUnique({ where: { id } });
  if (!existing) {
    throw new AppError("NOT_FOUND");
  }
  const include = {
    supplier: { select: { id: true, name: true } },
    part: { select: { id: true, name: true } },
  };
  const data: Record<string, unknown> = { ...input };
  if (input.status && input.status !== existing.status) {
    if (!RMA_TRANSITIONS[existing.status]?.includes(input.status)) {
      throw new AppError("INVALID_TRANSITION");
    }
    if (input.status === "OPEN") {
      data.sentAt = null;
      data.resolvedAt = null;
    } else {
      if (input.status === "SENT") {
        data.sentAt = new Date();
      }
      if (TERMINAL_RMA_STATUSES.has(input.status)) {
        data.resolvedAt = new Date();
      }
    }
    // Atomic claim: two concurrent transitions must not both pass the check
    // above — the write only lands if the status is still what we read.
    const claimed = await prisma.supplierRma.updateMany({
      where: { id, status: existing.status },
      data,
    });
    if (claimed.count === 0) {
      throw new AppError("INVALID_TRANSITION");
    }
    return prisma.supplierRma.findUniqueOrThrow({ where: { id }, include });
  }
  return prisma.supplierRma.update({ where: { id }, data, include });
}
