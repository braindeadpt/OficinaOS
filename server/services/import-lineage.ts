import type { Prisma } from "@generated/client";
import type {
  ImportReconciliation,
  ImportSummary,
} from "@shared/schemas/data-io.schema";
import type { DbClient } from "../repositories/types.js";

export const IMPORT_UNDO_PROVENANCE_KEY = "__undoProvenance";

/** Only the customer fields the importer writes and the undo can reverse or
 * verify. Operational consent/invoicing/remarketing state is never copied into
 * import lineage. */
export const CUSTOMER_IMPORT_LINEAGE_FIELDS = [
  "name",
  "phone",
  "email",
  "taxId",
  "address",
  "notes",
] as const;

function lineageTimestamp(value: unknown): string | null {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return typeof value === "string" ? value : null;
}

export function importUndoProvenance(
  previousUpdatedAt: unknown,
  mutationUpdatedAt: unknown
): { mutationUpdatedAt: string | null; previousUpdatedAt: string | null } {
  return {
    mutationUpdatedAt: lineageTimestamp(mutationUpdatedAt),
    previousUpdatedAt: lineageTimestamp(previousUpdatedAt),
  };
}

export function lineageScalar(value: unknown): unknown {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value !== null && typeof value === "object") {
    const maybeDecimal = value as { toString?: () => string };
    const text = maybeDecimal.toString?.();
    if (text && Number.isFinite(Number(text))) {
      return Number(text);
    }
  }
  return value ?? null;
}

export function lineagePick(
  source: Record<string, unknown>,
  keys: readonly string[]
): Record<string, unknown> {
  return Object.fromEntries(
    keys.map((key) => [key, lineageScalar(source[key])])
  );
}

export type ImportLineageEntity =
  | "brand"
  | "customer"
  | "device"
  | "job"
  | "part"
  | "repair";

export interface ImportLineageRecordInput {
  action: "create" | "update";
  entity: ImportLineageEntity;
  mutationValues?: Record<string, unknown>;
  previousValues?: Record<string, unknown>;
  recordId: string;
  rowNo: number;
  sequence?: number;
  snapshot?: Record<string, unknown>;
  writtenAt?: Date;
}

/** In-memory write lineage for one batch. The rows themselves never enter
 * the batch table; only scalar before/after values needed for undo are kept. */
export class ImportLineageCollector {
  readonly openJobsByStatus: Record<string, number> = {};
  readonly records: ImportLineageRecordInput[] = [];
  private readonly customersReusedIds = new Set<string>();
  private customersCreatedCount = 0;
  private nextSequence = 1;

  record(input: ImportLineageRecordInput) {
    this.records.push({
      ...input,
      sequence: input.sequence ?? this.nextSequence++,
      writtenAt: input.writtenAt ?? new Date(),
    });
  }

  customerCreated(input: Omit<ImportLineageRecordInput, "action" | "entity">) {
    this.customersCreatedCount += 1;
    this.record({ ...input, action: "create", entity: "customer" });
  }

  customerReused(customerId: string) {
    this.customersReusedIds.add(customerId);
  }

  customerUpdated(input: Omit<ImportLineageRecordInput, "action" | "entity">) {
    this.customersReusedIds.add(input.recordId);
    this.record({ ...input, action: "update", entity: "customer" });
  }

  jobCreated(
    input: Omit<ImportLineageRecordInput, "action" | "entity">,
    status: string
  ) {
    if (
      ["INTAKE", "WAITING_FOR_PARTS", "IN_REPAIR", "ON_HOLD", "DONE"].includes(
        status
      )
    ) {
      this.openJobsByStatus[status] = (this.openJobsByStatus[status] ?? 0) + 1;
    }
    this.record({ ...input, action: "create", entity: "job" });
  }

  partCreated(input: Omit<ImportLineageRecordInput, "action" | "entity">) {
    this.record({ ...input, action: "create", entity: "part" });
  }

  partUpdated(input: Omit<ImportLineageRecordInput, "action" | "entity">) {
    this.record({ ...input, action: "update", entity: "part" });
  }

  repairCreated(input: Omit<ImportLineageRecordInput, "action" | "entity">) {
    this.record({ ...input, action: "create", entity: "repair" });
  }

  repairUpdated(input: Omit<ImportLineageRecordInput, "action" | "entity">) {
    this.record({ ...input, action: "update", entity: "repair" });
  }

  get customersCreated() {
    return this.customersCreatedCount;
  }

  get customersReused() {
    return this.customersReusedIds.size;
  }
}

export function createImportBatch(
  db: DbClient,
  input: {
    entity: string;
    fileHash?: string;
    fileName?: string;
    userId: string;
  }
) {
  return db.importBatch.create({
    data: {
      entity: input.entity,
      fileHash: input.fileHash ?? null,
      fileName: input.fileName ?? null,
      createdById: input.userId,
    },
    select: { id: true },
  });
}

export async function failImportBatch(
  db: DbClient,
  batchId: string
): Promise<void> {
  await db.importBatch.updateMany({
    data: { status: "FAILED" },
    where: { id: batchId, status: "RUNNING" },
  });
}

/** Imports execute in this server process. After a restart, any RUNNING batch
 * is therefore interrupted rather than active and must not stay immutable. */
export async function failInterruptedImportBatches(
  db: DbClient
): Promise<void> {
  await db.importBatch.updateMany({
    data: { status: "FAILED" },
    where: { status: "RUNNING" },
  });
}

function sampleRowNumbers(
  rows: unknown[],
  physicalRowNumbers?: number[]
): number[] {
  const rowNumbers = rows.map(
    (_, index) => physicalRowNumbers?.[index] ?? index + 2
  );
  for (let i = rowNumbers.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rowNumbers[i], rowNumbers[j]] = [rowNumbers[j], rowNumbers[i]];
  }
  return rowNumbers.slice(0, 10).sort((a, b) => a - b);
}

function storedRowNo(rowNo: number, physicalRowNumbers?: number[]): number {
  return physicalRowNumbers?.[rowNo - 2] ?? rowNo;
}

function uniqueErrorRows(summary: ImportSummary): number {
  return new Set(summary.errors.map((error) => error.row)).size;
}

function provenanceColumnDate(value: unknown): Date | null {
  if (typeof value !== "string") {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function lineageProvenanceColumns(
  previousValues: Record<string, unknown> | undefined
): { mutationUpdatedAt: Date | null; previousUpdatedAt: Date | null } {
  const provenance = previousValues?.[IMPORT_UNDO_PROVENANCE_KEY];
  if (!provenance || typeof provenance !== "object") {
    return { mutationUpdatedAt: null, previousUpdatedAt: null };
  }
  const typed = provenance as Record<string, unknown>;
  return {
    mutationUpdatedAt: provenanceColumnDate(typed.mutationUpdatedAt),
    previousUpdatedAt: provenanceColumnDate(typed.previousUpdatedAt),
  };
}

/** Persists record lineage and the batch-level reconciliation after the row
 * writes. Sample rows are row numbers only: the file content itself is never
 * stored in the batch, while the client can still map those numbers back to
 * the rows it has just confirmed. */
export async function finalizeImportBatch(
  db: DbClient,
  batchId: string,
  collector: ImportLineageCollector,
  summary: ImportSummary,
  rows: unknown[],
  physicalRowNumbers?: number[]
): Promise<ImportSummary> {
  // PostgreSQL caps one statement at 65535 bind parameters; a 20k-row
  // customer batch would cross it in a single createMany.
  for (let start = 0; start < collector.records.length; start += 1000) {
    await db.importBatchRecord.createMany({
      data: collector.records.slice(start, start + 1000).map((record) => {
        const provenance = lineageProvenanceColumns(record.previousValues);
        return {
          action: record.action,
          batchId,
          entity: record.entity,
          mutationFields: Object.keys(record.mutationValues ?? {}),
          mutationUpdatedAt: provenance.mutationUpdatedAt,
          mutationValues: record.mutationValues as Prisma.InputJsonValue,
          previousUpdatedAt: provenance.previousUpdatedAt,
          previousValues: record.previousValues as Prisma.InputJsonValue,
          recordId: record.recordId,
          rowNo: storedRowNo(record.rowNo, physicalRowNumbers),
          sequence: record.sequence ?? 0,
          snapshot: record.snapshot as Prisma.InputJsonValue,
          stockMutation:
            record.action === "update" &&
            record.entity === "part" &&
            record.mutationValues !== undefined &&
            "stockQuantity" in record.mutationValues,
          writtenAt: record.writtenAt ?? new Date(),
        };
      }),
    });
  }
  const stock = await db.partsCatalog.aggregate({
    _sum: { stockQuantity: true },
  });
  const reconciliation: ImportReconciliation = {
    customersCreated: collector.customersCreated,
    customersReused: collector.customersReused,
    errorRows: uniqueErrorRows(summary),
    openJobsByStatus: collector.openJobsByStatus,
    rowsRead: rows.length,
    sampleRowNumbers: sampleRowNumbers(rows, physicalRowNumbers),
    skipped: summary.skipped,
    totalStockUnits: Number(stock._sum.stockQuantity ?? 0),
  };
  await db.importBatch.update({
    data: {
      createdCount: summary.created,
      errorCount: uniqueErrorRows(summary),
      reconciliation: reconciliation as unknown as Prisma.InputJsonValue,
      reviewCount: summary.review,
      skippedCount: summary.skipped,
      status: "COMPLETED",
      totalRows: rows.length,
      updatedCount: summary.updated,
    },
    where: { id: batchId },
  });
  return {
    ...summary,
    batchId,
    reconciliation,
  };
}
