import type { PrismaClient } from "@generated/client";
import { AuditAction } from "@generated/client";
import type { PartCategoryType, RepairCategoryType } from "@shared/constants";
import { AppError } from "@shared/errors/app-error.js";
import type {
  ImportEntity,
  ImportOptions,
  ImportPreviewResult,
  ImportRowError,
  ImportSummary,
  PartImportRow,
  RepairImportRow,
} from "@shared/schemas/data-io.schema";
import {
  partImportRowSchema,
  repairImportRowSchema,
} from "@shared/schemas/data-io.schema";
import type { z } from "zod";
import type { DbClient } from "../repositories/types.js";
import {
  generateUniquePartCode,
  generateUniqueServiceCode,
  retryGeneratedCodeCollision,
} from "../utils/item-code.js";
import { resolveValidationMessage } from "../utils/resolve-validation-messages.js";
import {
  addCatalogName,
  catalogNameIndex,
  catalogNameMatches,
  changedPatch,
  externalRefIndex,
  externalRefMatches,
  makeSupplierResolver,
  normalizedCatalogName,
  normalizedExternalRef,
  partCatalogPatch,
  previewParts,
  previewRepairs,
  refreshExternalRefIndex,
  repairCatalogPatch,
} from "./import-catalog.service.js";
import { processCustomerRows } from "./import-customers.service.js";
import { processJobRows } from "./import-jobs.service.js";
import {
  IMPORT_UNDO_PROVENANCE_KEY,
  type ImportLineageCollector,
  importUndoProvenance,
  lineagePick,
} from "./import-lineage.js";
import {
  IMPORT_STOCK_SOURCE,
  IMPORT_UNDO_STOCK_SOURCE,
  NON_IMPORT_MOVEMENT_COUNT_KEY,
  stockMovementIdentity,
} from "./import-stock-source.js";
import {
  rethrowImportWriteFailure,
  withImportRowSavepoint,
} from "./import-transaction.js";
import { isImportedTerminalAudit } from "./import-utils.js";

const CSV_NEEDS_QUOTES = /[",\n\r;]/;
const CSV_QUOTE = /"/g;
// Cells that open with these run as formulas/commands in Excel and Sheets —
// third-party text (e.g. the public pre-check form) can weaponise an export.
const CSV_FORMULA_PREFIX = /^[=+\-@\t\r]/;

/** Page size for streamed exports — no 50k-row findMany held in memory. */
const EXPORT_PAGE_SIZE = 1000;

function csvEscape(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  let s = String(value);
  if (CSV_FORMULA_PREFIX.test(s)) {
    s = `'${s}`;
  }
  return CSV_NEEDS_QUOTES.test(s) ? `"${s.replace(CSV_QUOTE, '""')}"` : s;
}

export interface ExportResult {
  csv: string;
  rows: number;
}

/** DELIVERED transition per job, with imported terminal dates as fallback. */
async function deliveredAtByJob(
  prisma: PrismaClient,
  jobIds: string[]
): Promise<Map<string, Date>> {
  const rows = await prisma.auditLog.findMany({
    where: {
      jobId: { in: jobIds },
      action: AuditAction.STATUS_CHANGED,
      toValue: { in: ["DELIVERED", "RETURNED", "CANCELLED"] },
    },
    orderBy: { createdAt: "asc" },
    select: { jobId: true, createdAt: true, metadata: true, toValue: true },
  });
  const delivered = new Map<string, Date>();
  const importedTerminal = new Map<string, Date>();
  for (const r of rows) {
    if (!r.jobId) {
      continue;
    }
    if (r.toValue === "DELIVERED") {
      delivered.set(r.jobId, r.createdAt);
    } else if (
      isImportedTerminalAudit(r.metadata) &&
      !importedTerminal.has(r.jobId)
    ) {
      importedTerminal.set(r.jobId, r.createdAt);
    }
  }
  for (const [jobId, date] of importedTerminal) {
    if (!delivered.has(jobId)) {
      delivered.set(jobId, date);
    }
  }
  return delivered;
}

export async function exportJobsCsv(
  prisma: PrismaClient
): Promise<ExportResult> {
  const lines = [
    [
      "jobCode",
      "createdAt",
      "status",
      "customerName",
      "customerPhone",
      "customerEmail",
      "deviceBrand",
      "deviceModel",
      "problem",
      "estimatedCost",
      "deliveredAt",
    ]
      .map(csvEscape)
      .join(";"),
  ];
  let count = 0;
  let cursor: string | undefined;
  for (;;) {
    const page = await prisma.job.findMany({
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      include: {
        customer: { select: { name: true, phone: true, email: true } },
        device: { include: { brand: { select: { name: true } } } },
      },
      take: EXPORT_PAGE_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (page.length === 0) {
      break;
    }
    const delivered = await deliveredAtByJob(
      prisma,
      page.map((j) => j.id)
    );
    for (const j of page) {
      lines.push(
        [
          j.jobCode,
          j.createdAt.toISOString(),
          j.status,
          j.customer.name,
          j.customer.phone,
          j.customer.email,
          j.device.brand.name,
          j.device.model,
          j.reportedProblem,
          j.estimatedCost?.toString(),
          delivered.get(j.id)?.toISOString(),
        ]
          .map(csvEscape)
          .join(";")
      );
      count += 1;
    }
    if (page.length < EXPORT_PAGE_SIZE) {
      break;
    }
    cursor = page.at(-1)?.id;
  }
  return { csv: `﻿${lines.join("\r\n")}`, rows: count };
}

export async function exportPartsCsv(
  prisma: PrismaClient
): Promise<ExportResult> {
  const lines = [
    ["name", "category", "price", "stock", "reorderLevel", "supplier", "active"]
      .map(csvEscape)
      .join(";"),
  ];
  let count = 0;
  let cursor: string | undefined;
  for (;;) {
    const page = await prisma.partsCatalog.findMany({
      orderBy: { id: "asc" },
      take: EXPORT_PAGE_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (page.length === 0) {
      break;
    }
    for (const p of page) {
      lines.push(
        [
          p.name,
          p.category,
          p.defaultPrice.toString(),
          p.stockQuantity,
          p.reorderLevel,
          p.supplier,
          p.isActive ? 1 : 0,
        ]
          .map(csvEscape)
          .join(";")
      );
      count += 1;
    }
    if (page.length < EXPORT_PAGE_SIZE) {
      break;
    }
    cursor = page.at(-1)?.id;
  }
  return { csv: `﻿${lines.join("\r\n")}`, rows: count };
}

export async function exportRepairsCsv(
  prisma: PrismaClient
): Promise<ExportResult> {
  const lines = [
    ["name", "category", "price", "warrantyDays", "active"]
      .map(csvEscape)
      .join(";"),
  ];
  let count = 0;
  let cursor: string | undefined;
  for (;;) {
    const page = await prisma.repairCatalog.findMany({
      orderBy: { id: "asc" },
      take: EXPORT_PAGE_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (page.length === 0) {
      break;
    }
    for (const r of page) {
      lines.push(
        [
          r.name,
          r.category,
          r.defaultPrice.toString(),
          r.warrantyDays,
          r.isActive ? 1 : 0,
        ]
          .map(csvEscape)
          .join(";")
      );
      count += 1;
    }
    if (page.length < EXPORT_PAGE_SIZE) {
      break;
    }
    cursor = page.at(-1)?.id;
  }
  return { csv: `﻿${lines.join("\r\n")}`, rows: count };
}

// ---------------------------------------------------------------------------
// Row-level import helpers
// ---------------------------------------------------------------------------

function pushIssues(
  error: z.ZodError,
  row: number,
  errors: ImportRowError[],
  locale: string
) {
  for (const issue of error.issues) {
    errors.push({
      row,
      field: String(issue.path[0] ?? ""),
      message: resolveValidationMessage(issue.message, locale),
    });
  }
}

function pushRowError(
  row: number,
  field: string,
  key: string,
  errors: ImportRowError[],
  locale: string
) {
  errors.push({ row, field, message: resolveValidationMessage(key, locale) });
}

function emptySummary(): ImportSummary {
  return { created: 0, updated: 0, skipped: 0, review: 0, errors: [] };
}

// ---------------------------------------------------------------------------
// Parts / repairs
// ---------------------------------------------------------------------------

/**
 * Per-row transaction: catalog field patch +, when the stock column is
 * present and differs from the LOCKED balance, an ADJUSTMENT StockMovement
 * with the signed delta — the ledger keeps the who/when/why instead of a
 * silent overwrite. The balance is read with FOR UPDATE inside the
 * transaction so a sale that lands between the name lookup and this write
 * can't produce a fake delta or a ledger balance that never existed.
 */
async function adjustImportedPartStock(
  tx: DbClient,
  existing: { id: string; name: string },
  row: PartImportRow,
  lockedRow: Record<string, unknown> & { name: string; stockQuantity: unknown },
  userId: string,
  mutationValues: Record<string, unknown>,
  previousValues: Record<string, unknown>
): Promise<boolean> {
  if (row.stock === undefined) {
    return false;
  }
  const current = Number(lockedRow.stockQuantity);
  if (!Number.isFinite(current)) {
    throw new AppError("CONFLICT");
  }
  const delta = row.stock - current;
  if (delta === 0) {
    return false;
  }
  mutationValues.stockQuantity = row.stock;
  previousValues.stockQuantity = current;
  const updated = await tx.$queryRaw<Array<{ stockQuantity: number | string }>>`
    UPDATE "parts_catalog"
    SET "stockQuantity" = ${row.stock}
    WHERE "id" = ${existing.id}
    RETURNING "stockQuantity"
  `;
  const balanceAfter = Number(updated[0]?.stockQuantity);
  if (updated.length === 0 || !Number.isFinite(balanceAfter)) {
    throw new AppError("CONFLICT");
  }
  await tx.stockMovement.create({
    data: {
      partId: existing.id,
      ...stockMovementIdentity({
        category: lockedRow.category,
        code: lockedRow.code,
        id: existing.id,
        name: String(lockedRow.name ?? existing.name),
      }),
      type: "ADJUSTMENT",
      quantity: delta,
      balanceAfter,
      note: "import",
      source: IMPORT_STOCK_SOURCE,
      createdById: userId,
    },
  });
  return true;
}

async function updatePartFromRow(
  prisma: DbClient,
  existing: { externalRef?: string; id: string; name: string },
  row: PartImportRow,
  userId: string,
  supplierId: string | null,
  rowNo: number,
  inOuterTransaction: boolean,
  collector: ImportLineageCollector | undefined,
  matchedByExternalRef: boolean,
  movementBaselines: Map<string, number> | undefined
): Promise<boolean> {
  let changed = false;
  let movementCount: number | undefined;
  let lineage:
    | {
        mutationValues: Record<string, unknown>;
        previousValues: Record<string, unknown>;
      }
    | undefined;
  const writePart = async (tx: DbClient) => {
    const locked = await tx.$queryRaw<
      Array<Record<string, unknown> & { name: string; stockQuantity: unknown }>
    >`
      SELECT "name", "code", "stockQuantity", "category", "defaultPrice",
             "reorderLevel", "supplier", "supplierId", "externalRef", "isActive",
             "updatedAt"
      FROM "parts_catalog"
      WHERE "id" = ${existing.id}
      FOR UPDATE
    `;
    const lockedRow = locked[0];
    const sameIdentity = matchedByExternalRef
      ? normalizedExternalRef(String(lockedRow?.externalRef ?? "")) ===
        normalizedExternalRef(String(existing.externalRef ?? ""))
      : normalizedCatalogName(String(lockedRow?.name ?? "")) ===
        normalizedCatalogName(existing.name);
    if (!(lockedRow && sameIdentity)) {
      throw new AppError("CONFLICT");
    }
    const patch = changedPatch(lockedRow, partCatalogPatch(row, supplierId));
    const mutationValues: Record<string, unknown> = { ...patch };
    const previousValues = lineagePick(lockedRow, Object.keys(patch));
    let mutationUpdatedAt: unknown = lockedRow.updatedAt;
    if (
      collector &&
      row.stock !== undefined &&
      row.stock !== Number(lockedRow.stockQuantity)
    ) {
      movementCount =
        movementBaselines?.get(existing.id) ??
        (await tx.stockMovement.count({
          where: {
            OR: [
              { source: null },
              {
                source: {
                  notIn: [IMPORT_STOCK_SOURCE, IMPORT_UNDO_STOCK_SOURCE],
                },
              },
            ],
            partId: existing.id,
          },
        }));
      previousValues[NON_IMPORT_MOVEMENT_COUNT_KEY] = movementCount;
    }
    const patchChanged = Object.keys(patch).length > 0;
    if (patchChanged) {
      const updated = await tx.partsCatalog.update({
        data: patch,
        where: { id: existing.id },
      });
      mutationUpdatedAt = updated.updatedAt;
    }
    const stockChanged = await adjustImportedPartStock(
      tx,
      existing,
      row,
      lockedRow,
      userId,
      mutationValues,
      previousValues
    );
    previousValues[IMPORT_UNDO_PROVENANCE_KEY] = importUndoProvenance(
      lockedRow.updatedAt,
      mutationUpdatedAt
    );
    changed = patchChanged || stockChanged;
    lineage = changed ? { mutationValues, previousValues } : undefined;
  };
  if (inOuterTransaction) {
    await withImportRowSavepoint(prisma, rowNo, () => writePart(prisma));
  } else {
    await prisma.$transaction(async (tx) => {
      await writePart(tx as unknown as DbClient);
    });
  }
  // A rollback can release the part lock. Cache only after the savepoint
  // succeeds, and only when the outer transaction retains that lock.
  if (movementCount !== undefined) {
    movementBaselines?.set(existing.id, movementCount);
  }
  if (changed && lineage) {
    Object.assign(existing, lineage.mutationValues);
    collector?.partUpdated({
      mutationValues: lineage.mutationValues,
      previousValues: lineage.previousValues,
      recordId: existing.id,
      rowNo,
    });
  }
  return changed;
}

async function createPartFromRow(
  prisma: DbClient,
  row: PartImportRow,
  userId: string,
  supplierId: string | null,
  rowNo: number,
  inOuterTransaction: boolean,
  collector?: ImportLineageCollector
) {
  const createPart = async (tx: DbClient) => {
    const part = await tx.partsCatalog.create({
      data: {
        code: await generateUniquePartCode(tx),
        externalRef: row.externalRef ?? null,
        name: row.name.trim(),
        category: (row.category ?? "OTHER") as PartCategoryType,
        defaultPrice: row.price ?? 0,
        stockQuantity: row.stock ?? 0,
        reorderLevel: row.reorderLevel ?? 0,
        supplier: row.supplier ?? null,
        supplierId,
        isActive: row.active ?? true,
      },
    });
    const stock = row.stock ?? 0;
    if (stock > 0) {
      await tx.stockMovement.create({
        data: {
          partId: part.id,
          ...stockMovementIdentity(part),
          type: "ADJUSTMENT",
          quantity: stock,
          balanceAfter: stock,
          note: "import",
          source: IMPORT_STOCK_SOURCE,
          createdById: userId,
        },
      });
    }
    return part;
  };
  const part = await retryGeneratedCodeCollision(() => {
    if (inOuterTransaction) {
      return withImportRowSavepoint(prisma, rowNo, () => createPart(prisma));
    }
    return prisma.$transaction(async (tx) =>
      createPart(tx as unknown as DbClient)
    );
  });
  if (part) {
    collector?.partCreated({
      recordId: part.id,
      rowNo,
      snapshot: lineagePick(part as unknown as Record<string, unknown>, [
        "code",
        "costPrice",
        "externalRef",
        "lastLowStockAlertAt",
        "listedOnline",
        "name",
        "category",
        "defaultPrice",
        "stockQuantity",
        "reorderLevel",
        "supplier",
        "supplierId",
        "isActive",
      ]),
    });
  }
  return part;
}

type CatalogNameMap = Map<
  string,
  Array<Record<string, unknown> & { id: string; name: string }>
>;

type SupplierResolver = (name: string | undefined) => Promise<string | null>;

async function updateExistingCatalogPart(
  prisma: DbClient,
  refs: Map<string, Record<string, unknown>[]>,
  existing: Record<string, unknown>,
  row: PartImportRow,
  userId: string,
  supplierId: string | null,
  rowNo: number,
  inOuterTransaction: boolean,
  collector: ImportLineageCollector | undefined,
  matchedByExternalRef: boolean,
  movementBaselines: Map<string, number> | undefined
): Promise<boolean> {
  const previousRef = existing.externalRef as string | null | undefined;
  const updated = await updatePartFromRow(
    prisma,
    existing as { externalRef?: string; id: string; name: string },
    row,
    userId,
    supplierId,
    rowNo,
    inOuterTransaction,
    collector,
    matchedByExternalRef,
    movementBaselines
  );
  if (updated) {
    refreshExternalRefIndex(
      refs,
      existing as Record<string, unknown> & { externalRef?: string | null },
      previousRef
    );
  }
  return updated;
}

async function importPartRow(
  prisma: DbClient,
  names: CatalogNameMap,
  refs: Map<string, Record<string, unknown>[]>,
  row: PartImportRow,
  userId: string,
  resolveSupplierId: SupplierResolver,
  rowNo: number,
  inOuterTransaction: boolean,
  collector: ImportLineageCollector | undefined,
  movementBaselines: Map<string, number> | undefined
): Promise<"created" | "duplicate" | "skipped" | "updated"> {
  // Preview and write share the same trim+case rule, including legacy
  // stored names with surrounding whitespace.
  const nameMatches = catalogNameMatches(names, row.name);
  const refMatches = externalRefMatches(refs, row.externalRef);
  const refMatch = refMatches.length === 1 ? refMatches[0] : undefined;
  const conflictingRef =
    refMatch &&
    nameMatches.length === 1 &&
    String((nameMatches[0] as { id?: unknown }).id) !==
      String((refMatch as { id?: unknown }).id);
  if (nameMatches.length > 1 || refMatches.length > 1 || conflictingRef) {
    return "duplicate";
  }
  const existing = refMatch ?? nameMatches[0];
  const supplierId = await resolveSupplierId(row.supplier);
  if (existing) {
    const updated = await updateExistingCatalogPart(
      prisma,
      refs,
      existing,
      row,
      userId,
      supplierId,
      rowNo,
      inOuterTransaction,
      collector,
      Boolean(refMatch),
      movementBaselines
    );
    return updated ? "updated" : "skipped";
  }
  // A brand-new part that arrives with stock still needs the ledger
  // entry — the opening balance is an ADJUSTMENT like any other.
  const createdPart = await createPartFromRow(
    prisma,
    row,
    userId,
    supplierId,
    rowNo,
    inOuterTransaction,
    collector
  );
  if (createdPart?.id) {
    // One canonical object must sit in both indexes: later rows mutate it in
    // place and refreshExternalRefIndex removes index entries by identity.
    const indexedPart = createdPart as unknown as Record<string, unknown> & {
      id: string;
      name: string;
    };
    if (row.externalRef) {
      const key = row.externalRef.trim().toLowerCase();
      refs.set(key, [...(refs.get(key) ?? []), indexedPart]);
    }
    addCatalogName(names, indexedPart);
  }
  return "created";
}

export async function importParts(
  prisma: DbClient,
  rows: unknown[],
  userId: string,
  locale: string,
  inOuterTransaction = false,
  collector?: ImportLineageCollector,
  abortOnWriteFailure = inOuterTransaction
): Promise<ImportSummary> {
  const summary = emptySummary();
  const resolveSupplierId = makeSupplierResolver(prisma);
  const existingCatalog = await prisma.partsCatalog.findMany({
    select: {
      id: true,
      name: true,
      category: true,
      defaultPrice: true,
      stockQuantity: true,
      reorderLevel: true,
      supplier: true,
      supplierId: true,
      externalRef: true,
      isActive: true,
    },
  });
  const refs = externalRefIndex(
    existingCatalog as unknown as Array<{ externalRef?: string | null }>
  ) as Map<string, Record<string, unknown>[]>;
  const names: CatalogNameMap = catalogNameIndex(
    existingCatalog.map(
      (row) =>
        row as unknown as Record<string, unknown> & { id: string; name: string }
    )
  );
  const movementBaselines =
    inOuterTransaction && collector ? new Map<string, number>() : undefined;
  for (const [index, raw] of rows.entries()) {
    const rowNo = index + 2;
    const parsed = partImportRowSchema.safeParse(raw);
    if (!parsed.success) {
      pushIssues(parsed.error, rowNo, summary.errors, locale);
      continue;
    }
    try {
      const outcome = await importPartRow(
        prisma,
        names,
        refs,
        parsed.data,
        userId,
        resolveSupplierId,
        rowNo,
        inOuterTransaction,
        collector,
        movementBaselines
      );
      if (outcome === "duplicate") {
        pushRowError(
          rowNo,
          "name",
          "validations.import_duplicate",
          summary.errors,
          locale
        );
      } else {
        summary[outcome] += 1;
      }
    } catch (error) {
      rethrowImportWriteFailure(error, abortOnWriteFailure, rowNo);
      pushRowError(
        rowNo,
        "",
        "validations.import_error",
        summary.errors,
        locale
      );
    }
  }
  return summary;
}

async function updateRepairFromRow(
  prisma: DbClient,
  existing: { id: string; name: string },
  row: RepairImportRow,
  rowNo: number,
  inOuterTransaction: boolean,
  collector?: ImportLineageCollector
): Promise<boolean> {
  let changed = false;
  let lineage:
    | {
        mutationValues: Record<string, unknown>;
        previousValues: Record<string, unknown>;
      }
    | undefined;
  const writeRepair = async (tx: DbClient) => {
    const locked = await tx.$queryRaw<
      Array<Record<string, unknown> & { name: string }>
    >`
      SELECT "name", "category", "defaultPrice", "warrantyDays", "isActive",
             "updatedAt"
      FROM "repair_catalog"
      WHERE "id" = ${existing.id}
      FOR UPDATE
    `;
    const lockedRow = locked[0];
    if (
      !lockedRow ||
      normalizedCatalogName(lockedRow.name) !==
        normalizedCatalogName(existing.name)
    ) {
      throw new AppError("CONFLICT");
    }
    const patch = changedPatch(lockedRow, repairCatalogPatch(row));
    if (Object.keys(patch).length > 0) {
      const updated = await tx.repairCatalog.update({
        data: patch,
        where: { id: existing.id },
      });
      const previousValues = lineagePick(lockedRow, Object.keys(patch));
      previousValues[IMPORT_UNDO_PROVENANCE_KEY] = importUndoProvenance(
        lockedRow.updatedAt,
        updated.updatedAt
      );
      changed = true;
      lineage = {
        mutationValues: { ...patch },
        previousValues,
      };
    }
  };
  if (inOuterTransaction) {
    await withImportRowSavepoint(prisma, rowNo, () => writeRepair(prisma));
  } else {
    await prisma.$transaction(async (tx) => {
      await writeRepair(tx as unknown as DbClient);
    });
  }
  if (changed && lineage) {
    collector?.repairUpdated({
      mutationValues: lineage.mutationValues,
      previousValues: lineage.previousValues,
      recordId: existing.id,
      rowNo,
    });
  }
  return changed;
}

async function importRepairRow(
  prisma: DbClient,
  names: CatalogNameMap,
  row: RepairImportRow,
  rowNo: number,
  inOuterTransaction: boolean,
  collector?: ImportLineageCollector
): Promise<"created" | "duplicate" | "skipped" | "updated"> {
  const matches = catalogNameMatches(names, row.name);
  if (matches.length > 1) {
    return "duplicate";
  }
  const existing = matches[0];
  if (existing) {
    return (await updateRepairFromRow(
      prisma,
      existing,
      row,
      rowNo,
      inOuterTransaction,
      collector
    ))
      ? "updated"
      : "skipped";
  }
  const createRepairOnce = async () => {
    const createRepair = async () =>
      prisma.repairCatalog.create({
        data: {
          code: await generateUniqueServiceCode(prisma),
          name: row.name.trim(),
          category: (row.category ?? "OTHER") as RepairCategoryType,
          defaultPrice: row.price ?? 0,
          warrantyDays: row.warrantyDays ?? 0,
          isActive: row.active ?? true,
        },
      });
    if (inOuterTransaction) {
      return await withImportRowSavepoint(prisma, rowNo, createRepair);
    }
    return await createRepair();
  };
  const createdRepair = await retryGeneratedCodeCollision(createRepairOnce);
  if (createdRepair?.id) {
    collector?.repairCreated({
      recordId: createdRepair.id,
      rowNo,
      snapshot: lineagePick(
        createdRepair as unknown as Record<string, unknown>,
        ["code", "name", "category", "defaultPrice", "warrantyDays", "isActive"]
      ),
    });
    addCatalogName(names, {
      id: createdRepair.id,
      name: row.name.trim(),
      category: row.category ?? "OTHER",
      defaultPrice: row.price ?? 0,
      warrantyDays: row.warrantyDays ?? 0,
      isActive: row.active ?? true,
    });
  }
  return "created";
}

export async function importRepairs(
  prisma: DbClient,
  rows: unknown[],
  locale: string,
  inOuterTransaction = false,
  collector?: ImportLineageCollector,
  abortOnWriteFailure = inOuterTransaction
): Promise<ImportSummary> {
  const summary = emptySummary();
  const existingCatalog = await prisma.repairCatalog.findMany({
    select: {
      id: true,
      name: true,
      category: true,
      defaultPrice: true,
      warrantyDays: true,
      isActive: true,
    },
  });
  const names = catalogNameIndex(
    existingCatalog.map(
      (row) =>
        row as unknown as Record<string, unknown> & { id: string; name: string }
    )
  );
  for (const [index, raw] of rows.entries()) {
    const rowNo = index + 2;
    const parsed = repairImportRowSchema.safeParse(raw);
    if (!parsed.success) {
      pushIssues(parsed.error, rowNo, summary.errors, locale);
      continue;
    }
    try {
      const outcome = await importRepairRow(
        prisma,
        names,
        parsed.data,
        rowNo,
        inOuterTransaction,
        collector
      );
      if (outcome === "duplicate") {
        pushRowError(
          rowNo,
          "name",
          "validations.import_duplicate",
          summary.errors,
          locale
        );
      } else {
        summary[outcome] += 1;
      }
    } catch (error) {
      rethrowImportWriteFailure(error, abortOnWriteFailure, rowNo);
      pushRowError(
        rowNo,
        "",
        "validations.import_error",
        summary.errors,
        locale
      );
    }
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Two-phase preview/confirm orchestration
// ---------------------------------------------------------------------------

export function previewImport(
  prisma: DbClient,
  entity: ImportEntity,
  rows: unknown[],
  options: ImportOptions,
  userId: string,
  locale: string
): Promise<ImportPreviewResult> {
  if (entity === "customers") {
    return processCustomerRows(prisma, rows, locale, options, false);
  }
  if (entity === "parts") {
    return previewParts(prisma, rows, locale);
  }
  if (entity === "repairs") {
    return previewRepairs(prisma, rows, locale);
  }
  return processJobRows(prisma, rows, entity, locale, options, false, userId);
}

export function runImport(
  prisma: DbClient,
  entity: ImportEntity,
  rows: unknown[],
  options: ImportOptions,
  userId: string,
  locale: string,
  inOuterTransaction = false,
  collector?: ImportLineageCollector,
  abortOnWriteFailure = inOuterTransaction
): Promise<ImportSummary> {
  if (entity === "customers") {
    return processCustomerRows(
      prisma,
      rows,
      locale,
      options,
      true,
      inOuterTransaction,
      collector,
      abortOnWriteFailure
    );
  }
  if (entity === "parts") {
    return importParts(
      prisma,
      rows,
      userId,
      locale,
      inOuterTransaction,
      collector,
      abortOnWriteFailure
    );
  }
  if (entity === "repairs") {
    return importRepairs(
      prisma,
      rows,
      locale,
      inOuterTransaction,
      collector,
      abortOnWriteFailure
    );
  }
  return processJobRows(
    prisma,
    rows,
    entity,
    locale,
    options,
    true,
    userId,
    inOuterTransaction,
    collector,
    abortOnWriteFailure
  );
}
