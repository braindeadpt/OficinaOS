import type { Prisma, PrismaClient } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import type { ConfirmSupplierInvoiceInput } from "@shared/schemas/supplier-invoice.schema";
import {
  calculateSupplierInvoiceLine,
  reconcileSupplierInvoice,
  roundMoney,
} from "@shared/supplier-invoice-totals";
import {
  generateUniquePartCode,
  retryGeneratedCodeCollision,
} from "../utils/item-code.js";
import { isModuleEnabled } from "../utils/modules.js";
import { isUniqueViolation } from "../utils/prisma-errors.js";
import { markStoreDirtyIfListed } from "./storefront.service.js";

const MODULE = "invoicing";

type Db = PrismaClient | Prisma.TransactionClient;

function normalizeTaxId(value: string): string {
  return value.replace(/\D/g, "");
}

export function normalizeDocumentNumber(value: string): string {
  return value.trim().replace(/\s+/g, " ").toUpperCase();
}

function normalizeSupplierReference(value: string): string {
  return value.trim().replace(/\s+/g, " ").toUpperCase();
}

async function assertModuleEnabled(prisma: PrismaClient): Promise<void> {
  const settings = await prisma.shopSettings.findUnique({
    select: { cloudEntitlements: true, cloudSyncedAt: true },
    where: { id: "default" },
  });
  if (!isModuleEnabled(settings, MODULE)) {
    throw new AppError("CLOUD_MODULE_REQUIRED", { module: MODULE });
  }
}

export async function findDuplicateSupplierInvoice(
  prisma: Db,
  supplierTaxId: string,
  documentNumber: string
) {
  return await prisma.supplierInvoice.findUnique({
    select: { createdAt: true, id: true },
    where: {
      supplierTaxId_documentNumberNormalized: {
        documentNumberNormalized: normalizeDocumentNumber(documentNumber),
        supplierTaxId,
      },
    },
  });
}

function duplicateError(existing: { createdAt: Date; id: string }): never {
  throw new AppError("SUPPLIER_INVOICE_DUPLICATE", {
    existingInvoiceId: existing.id,
    importedAt: existing.createdAt.toISOString(),
  });
}

async function resolveSupplier(
  tx: Prisma.TransactionClient,
  input: ConfirmSupplierInvoiceInput
) {
  const supplierTaxId = normalizeTaxId(input.supplierTaxId);
  if (input.supplierId) {
    const supplier = await tx.supplier.findUnique({
      where: { id: input.supplierId },
    });
    if (!supplier) {
      throw new AppError("NOT_FOUND");
    }
    if (supplier.taxId && normalizeTaxId(supplier.taxId) !== supplierTaxId) {
      throw new AppError("VALIDATION_ERROR", {
        errors: { supplierId: ["validations.supplier_tax_id_mismatch"] },
      });
    }
    return supplier;
  }
  const existing = await tx.supplier.findFirst({
    orderBy: { createdAt: "asc" },
    where: { isActive: true, taxId: supplierTaxId },
  });
  if (existing) {
    return existing;
  }
  if (!input.supplierName) {
    throw new AppError("VALIDATION_ERROR", {
      errors: { supplierName: ["validations.required"] },
    });
  }
  return await tx.supplier.create({
    data: {
      name: input.supplierName,
      taxId: supplierTaxId,
    },
  });
}

async function updateStockAndCost(
  tx: Prisma.TransactionClient,
  input: {
    lineValue: number;
    partId: string;
    quantity: number;
    unitCost: number;
  }
): Promise<{ balanceAfter: number; unitCost: number }> {
  if (input.quantity > 0) {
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
          WHEN "costPrice" IS NULL OR "stockQuantity" <= 0 THEN ROUND(${input.lineValue}::numeric / NULLIF(${input.quantity}, 0), 2)
          ELSE ROUND(
            (("stockQuantity"::numeric * "costPrice") + ${input.lineValue}::numeric)
            / ("stockQuantity" + ${input.quantity}),
            2
          )
        END
      WHERE "id" = ${input.partId}
      RETURNING "stockQuantity", "costPrice"
    `;
    const row = updated[0];
    if (!row) {
      throw new AppError("PART_NOT_FOUND");
    }
    return {
      balanceAfter: Number(row.stockQuantity),
      unitCost: Number(row.costPrice),
    };
  }

  const current = await tx.partsCatalog.findUnique({
    select: { costPrice: true },
    where: { id: input.partId },
  });
  if (!current) {
    throw new AppError("PART_NOT_FOUND");
  }
  const updated = await tx.$queryRaw<Array<{ stockQuantity: number | string }>>`
    UPDATE "parts_catalog"
    SET "stockQuantity" = "stockQuantity" + ${input.quantity}
    WHERE "id" = ${input.partId}
      AND "stockQuantity" + ${input.quantity} >= 0
    RETURNING "stockQuantity"
  `;
  const row = updated[0];
  if (!row) {
    throw new AppError("INSUFFICIENT_STOCK");
  }
  return {
    balanceAfter: Number(row.stockQuantity),
    unitCost: Number(current.costPrice ?? input.unitCost),
  };
}

type InputLine = ConfirmSupplierInvoiceInput["lines"][number];
type CalculatedInputLine = InputLine &
  ReturnType<typeof calculateSupplierInvoiceLine>;

function invoiceTotals(lines: CalculatedInputLine[]) {
  const sum = (select: (line: CalculatedInputLine) => number) =>
    roundMoney(lines.reduce((total, line) => total + select(line), 0));
  const shipping = lines.filter((line) => line.isShipping);
  return {
    shippingNet: roundMoney(
      shipping.reduce((total, line) => total + line.lineNet, 0)
    ),
    shippingTax: roundMoney(
      shipping.reduce((total, line) => total + line.lineTax, 0)
    ),
    totalNet: sum((line) => line.lineNet),
    totalTax: sum((line) => line.lineTax),
  };
}

async function resolveLinePart(
  tx: Prisma.TransactionClient,
  line: CalculatedInputLine,
  supplier: { id: string; name: string }
): Promise<{ id: string; name: string }> {
  if (line.partId) {
    const part = await tx.partsCatalog.findUnique({
      select: { id: true, name: true },
      where: { id: line.partId },
    });
    if (!part) {
      throw new AppError("PART_NOT_FOUND");
    }
    return part;
  }
  if (!line.newPartName) {
    throw new AppError("PART_NOT_FOUND");
  }
  const created = await tx.partsCatalog.create({
    data: {
      code: await generateUniquePartCode(tx),
      category: line.category ?? "OTHER",
      defaultPrice: line.defaultPrice ?? 0,
      name: line.newPartName,
      supplier: supplier.name,
      supplierId: supplier.id,
    },
    select: { id: true, name: true },
  });
  return created;
}

async function rememberSupplierReference(
  tx: Prisma.TransactionClient,
  input: { partId: string; reference?: string; supplierId: string }
) {
  if (!input.reference) {
    return;
  }
  const reference = normalizeSupplierReference(input.reference);
  await tx.supplierPartReference.upsert({
    create: {
      lastUsedAt: new Date(),
      partId: input.partId,
      supplierId: input.supplierId,
      supplierReference: reference,
    },
    update: { lastUsedAt: new Date(), partId: input.partId },
    where: {
      supplierId_supplierReference: {
        supplierId: input.supplierId,
        supplierReference: reference,
      },
    },
  });
}

async function createStockLine(
  tx: Prisma.TransactionClient,
  input: {
    documentNumber: string;
    documentType: string;
    invoiceId: string;
    line: CalculatedInputLine;
    supplier: { id: string; name: string };
    userId: string;
  }
): Promise<{ movementId: string; part: { id: string; name: string } }> {
  const part = await resolveLinePart(tx, input.line, input.supplier);
  const signedQuantity =
    input.documentType === "NC" ? -input.line.quantity : input.line.quantity;
  const stock = await updateStockAndCost(tx, {
    lineValue: input.line.lineNet,
    partId: part.id,
    quantity: signedQuantity,
    unitCost: input.line.effectiveUnitCost,
  });
  const movement = await tx.stockMovement.create({
    data: {
      balanceAfter: stock.balanceAfter,
      createdById: input.userId,
      note:
        input.documentType === "NC"
          ? `Nota de crédito de fornecedor ${input.documentNumber}`
          : `Fatura de fornecedor ${input.documentNumber}`,
      partId: part.id,
      partLifetimeId: part.id,
      quantity: signedQuantity,
      reference: input.documentNumber,
      supplier: input.supplier.name,
      supplierInvoiceId: input.invoiceId,
      type: "PURCHASE",
      unitCost: input.line.effectiveUnitCost,
    },
    select: { id: true },
  });
  await rememberSupplierReference(tx, {
    partId: part.id,
    reference: input.line.supplierReference,
    supplierId: input.supplier.id,
  });
  return { movementId: movement.id, part };
}

function documentTotals(input: ConfirmSupplierInvoiceInput) {
  const documentNet = roundMoney(
    input.vatRateTotals.reduce((total, rate) => total + rate.base, 0) +
      input.notSubjectAmount
  );
  const documentTax = roundMoney(
    input.vatRateTotals.reduce((total, rate) => total + rate.tax, 0) +
      input.stampTax
  );
  if (
    input.totalTax !== null &&
    input.totalTax !== undefined &&
    Math.abs(roundMoney(input.totalTax - documentTax)) > 0.01
  ) {
    throw new AppError("VALIDATION_ERROR", {
      errors: { totalTax: ["validations.total_tax_mismatch"] },
    });
  }
  return { documentNet, documentTax };
}

function supplierInvoiceCreateData(
  input: ConfirmSupplierInvoiceInput,
  supplier: { id: string; name: string },
  supplierTaxId: string,
  userId: string,
  totals: ReturnType<typeof invoiceTotals>,
  documentNet: number,
  documentTax: number
): Prisma.SupplierInvoiceUncheckedCreateInput {
  return {
    atcud: input.atcud || null,
    attachmentMime: input.attachment?.mime ?? null,
    attachmentName: input.attachment?.name ?? null,
    attachmentPath: input.attachment?.path ?? null,
    buyerTaxId: input.buyerTaxId || null,
    createdById: userId,
    documentDate: new Date(`${input.documentDate}T00:00:00.000Z`),
    documentNumber: input.documentNumber.trim(),
    documentNumberNormalized: normalizeDocumentNumber(input.documentNumber),
    documentType: input.documentType,
    notSubjectAmount: input.notSubjectAmount,
    rawQr: input.rawQr || null,
    stampTax: input.stampTax,
    shippingNet: totals.shippingNet,
    shippingTax: totals.shippingTax,
    supplierId: supplier.id,
    supplierName: supplier.name,
    supplierTaxId,
    taxBreakdown: input.vatRateTotals as Prisma.InputJsonValue,
    totalGross: input.totalDocument,
    totalNet: documentNet,
    totalTax: documentTax,
    withholdingTax: input.withholdingTax ?? null,
  };
}

/** Confirma a fatura do fornecedor: movimentos PURCHASE (assinados em NC),
 * registo fiscal local, portes como despesa e memória de referências. */
export async function confirmSupplierInvoice(
  prisma: PrismaClient,
  input: ConfirmSupplierInvoiceInput,
  userId: string
) {
  await assertModuleEnabled(prisma);
  if (input.documentStatus === "A") {
    throw new AppError("SUPPLIER_INVOICE_CANCELLED_DOCUMENT");
  }

  const supplierTaxId = normalizeTaxId(input.supplierTaxId);
  const existing = await findDuplicateSupplierInvoice(
    prisma,
    supplierTaxId,
    input.documentNumber
  );
  if (existing) {
    duplicateError(existing);
  }

  const reconciliation = reconcileSupplierInvoice(
    input.lines,
    input.vatRateTotals,
    input.totalDocument,
    {
      notSubjectAmount: input.notSubjectAmount,
      stampTax: input.stampTax,
    }
  );
  if (!reconciliation.matches) {
    throw new AppError("SUPPLIER_INVOICE_TOTAL_MISMATCH", {
      differences: reconciliation.differences,
      totalActual: reconciliation.totalActual,
      totalDifference: reconciliation.totalDifference,
      totalExpected: reconciliation.totalExpected,
    });
  }

  const affectedPartIds = new Set<string>();
  try {
    const invoice = await retryGeneratedCodeCollision(() =>
      prisma.$transaction(async (tx) => {
        const supplier = await resolveSupplier(tx, input);
        const calculatedLines = input.lines.map(calculateSupplierInvoiceLine);
        const totals = invoiceTotals(calculatedLines);
        const { documentNet, documentTax } = documentTotals(input);

        const invoice = await tx.supplierInvoice.create({
          data: supplierInvoiceCreateData(
            input,
            supplier,
            supplierTaxId,
            userId,
            totals,
            documentNet,
            documentTax
          ),
        });

        for (const line of calculatedLines) {
          let partId: string | null = null;
          let movementId: string | null = null;
          let partName = line.newPartName || "Peça";
          if (!line.isShipping) {
            const stockLine = await createStockLine(tx, {
              documentNumber: input.documentNumber,
              documentType: input.documentType,
              invoiceId: invoice.id,
              line,
              supplier,
              userId,
            });
            partId = stockLine.part.id;
            affectedPartIds.add(partId);
            partName = stockLine.part.name;
            movementId = stockLine.movementId;
          }

          await tx.supplierInvoiceLine.create({
            data: {
              discountPercent: line.discountPercent,
              invoiceId: invoice.id,
              isShipping: line.isShipping,
              lineNet: line.lineNet,
              lineTax: line.lineTax,
              partId,
              partName: line.isShipping ? "Portes" : partName,
              quantity: line.quantity,
              stockMovementId: movementId,
              supplierReference: line.supplierReference
                ? normalizeSupplierReference(line.supplierReference)
                : null,
              unitCost: line.unitCost,
              vatRate: line.vatRate,
            },
          });
        }

        return await tx.supplierInvoice.findUniqueOrThrow({
          include: {
            createdBy: { select: { id: true, name: true, username: true } },
            lines: {
              include: {
                part: { select: { id: true, name: true } },
                stockMovement: {
                  select: { id: true, quantity: true, unitCost: true },
                },
              },
              orderBy: { id: "asc" },
            },
            supplier: { select: { id: true, name: true, taxId: true } },
          },
          where: { id: invoice.id },
        });
      })
    );
    await Promise.all(
      [...affectedPartIds].map((partId) =>
        markStoreDirtyIfListed(prisma, partId)
      )
    );
    return invoice;
  } catch (error) {
    if (isUniqueViolation(error)) {
      const raced = await findDuplicateSupplierInvoice(
        prisma,
        supplierTaxId,
        input.documentNumber
      );
      if (raced) {
        duplicateError(raced);
      }
    }
    throw error;
  }
}

export async function listSupplierInvoices(
  prisma: PrismaClient,
  input: { cursor?: string; limit?: number }
) {
  const limit = input.limit ?? 30;
  const invoices = await prisma.supplierInvoice.findMany({
    include: {
      createdBy: { select: { id: true, name: true, username: true } },
      supplier: { select: { id: true, name: true, taxId: true } },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
    ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
  });
  const page = invoices.slice(0, limit);
  return {
    data: page,
    nextCursor: invoices.length > limit ? (page.at(-1)?.id ?? null) : null,
  };
}

export async function getSupplierInvoice(prisma: PrismaClient, id: string) {
  const invoice = await prisma.supplierInvoice.findUnique({
    include: {
      createdBy: { select: { id: true, name: true, username: true } },
      lines: {
        include: {
          part: { select: { id: true, name: true } },
          stockMovement: {
            select: { id: true, quantity: true, unitCost: true },
          },
        },
        orderBy: { id: "asc" },
      },
      supplier: { select: { id: true, name: true, taxId: true } },
    },
    where: { id },
  });
  if (!invoice) {
    throw new AppError("NOT_FOUND");
  }
  return invoice;
}

export async function supplierReferenceSuggestion(
  prisma: PrismaClient,
  input: { reference: string; supplierTaxId: string }
) {
  const supplier = await prisma.supplier.findFirst({
    select: { id: true },
    where: { isActive: true, taxId: normalizeTaxId(input.supplierTaxId) },
  });
  if (!supplier) {
    return null;
  }
  return await prisma.supplierPartReference.findUnique({
    include: { part: { select: { id: true, name: true, category: true } } },
    where: {
      supplierId_supplierReference: {
        supplierId: supplier.id,
        supplierReference: normalizeSupplierReference(input.reference),
      },
    },
  });
}

export async function supplierInvoiceModuleEnabled(
  prisma: PrismaClient
): Promise<boolean> {
  const settings = await prisma.shopSettings.findUnique({
    select: { cloudEntitlements: true, cloudSyncedAt: true },
    where: { id: "default" },
  });
  return isModuleEnabled(settings, MODULE);
}
