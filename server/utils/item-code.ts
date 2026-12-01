import type { Prisma, PrismaClient } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";

const CODE_RE = /^[A-Z0-9][A-Z0-9-]{1,59}$/;

export function normalizeItemCode(code: string): string {
  const normalized = code.trim().toUpperCase();
  if (!CODE_RE.test(normalized)) {
    throw new AppError("VALIDATION_ERROR");
  }
  return normalized;
}

export function generatePartCode(
  _prisma: PrismaClient | Prisma.TransactionClient
): string {
  return `P-${String(Math.floor(Math.random() * 1_000_000_000)).padStart(9, "0")}`;
}

export function generateServiceCode(
  _prisma: PrismaClient | Prisma.TransactionClient
): string {
  return `SRV-${String(Math.floor(Math.random() * 1_000_000_000)).padStart(9, "0")}`;
}

const GENERATED_CODE_ATTEMPTS = 3;

type ItemCodeDb = PrismaClient | Prisma.TransactionClient;

/** Código gerado com nova tentativa limitada quando o aleatório colide com
 * um código já existente. Códigos manuais continuam sem retry — aí a
 * colisão é erro do utilizador, não do gerador. */
export async function generateUniquePartCode(
  prisma: ItemCodeDb
): Promise<string> {
  for (let attempt = 0; attempt < GENERATED_CODE_ATTEMPTS; attempt += 1) {
    const code = generatePartCode(prisma);
    const existing = await prisma.partsCatalog.findUnique({
      select: { id: true },
      where: { code },
    });
    if (!existing) {
      return code;
    }
  }
  throw new AppError("DUPLICATE_PRODUCT_CODE");
}

export async function generateUniqueServiceCode(
  prisma: ItemCodeDb
): Promise<string> {
  for (let attempt = 0; attempt < GENERATED_CODE_ATTEMPTS; attempt += 1) {
    const code = generateServiceCode(prisma);
    const existing = await prisma.repairCatalog.findUnique({
      select: { id: true },
      where: { code },
    });
    if (!existing) {
      return code;
    }
  }
  throw new AppError("DUPLICATE_PRODUCT_CODE");
}

export async function assertPartCodeAvailable(
  prisma: PrismaClient,
  code: string,
  exceptId?: string
): Promise<void> {
  const existing = await prisma.partsCatalog.findFirst({
    select: { id: true },
    where: { code, ...(exceptId ? { id: { not: exceptId } } : {}) },
  });
  if (existing) {
    throw new AppError("DUPLICATE_PRODUCT_CODE");
  }
}

export async function assertServiceCodeAvailable(
  prisma: PrismaClient,
  code: string,
  exceptId?: string
): Promise<void> {
  const existing = await prisma.repairCatalog.findFirst({
    select: { id: true },
    where: { code, ...(exceptId ? { id: { not: exceptId } } : {}) },
  });
  if (existing) {
    throw new AppError("DUPLICATE_PRODUCT_CODE");
  }
}

export async function assertPartCodeEditable(
  prisma: PrismaClient,
  partId: string
): Promise<void> {
  const [saleCount, jobPartCount] = await Promise.all([
    prisma.saleItem.count({
      where: { partId, sale: { invoiceDocId: { not: null } } },
    }),
    prisma.jobPart.count({
      where: { partId, job: { invoiceDocId: { not: null } } },
    }),
  ]);
  if (saleCount + jobPartCount > 0) {
    throw new AppError("PRODUCT_CODE_LOCKED");
  }
}

export async function assertServiceCodeEditable(
  prisma: PrismaClient,
  repairId: string
): Promise<void> {
  const count = await prisma.jobRepair.count({
    where: { repairId, job: { invoiceDocId: { not: null } } },
  });
  if (count > 0) {
    throw new AppError("PRODUCT_CODE_LOCKED");
  }
}
