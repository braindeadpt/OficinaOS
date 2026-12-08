import type {
  ImportPreviewResult,
  ImportRowError,
} from "@shared/schemas/data-io.schema";
import {
  partImportRowSchema,
  repairImportRowSchema,
} from "@shared/schemas/data-io.schema";
import type { DbClient } from "../repositories/types.js";
import {
  emptyPreviewResult,
  pushIssues,
  pushRowError,
  recordRow,
} from "./import-utils.js";

export function normalizedCatalogName(name: string): string {
  return name.trim().toLowerCase();
}

export interface CatalogNameRecord {
  id: string;
  name: string;
}

export function catalogNameIndex<T extends CatalogNameRecord>(
  rows: T[]
): Map<string, T[]> {
  const index = new Map<string, T[]>();
  for (const row of rows) {
    addCatalogName(index, row);
  }
  return index;
}

export function catalogNameMatches<T extends CatalogNameRecord>(
  index: Map<string, T[]>,
  name: string
): T[] {
  return index.get(normalizedCatalogName(name)) ?? [];
}

export function addCatalogName<T extends CatalogNameRecord>(
  index: Map<string, T[]>,
  row: T
) {
  const key = normalizedCatalogName(row.name);
  const rows = index.get(key) ?? [];
  rows.push(row);
  index.set(key, rows);
}

function countNames(rows: { name: string }[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const key = normalizedCatalogName(row.name);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export async function previewParts(
  db: DbClient,
  rows: unknown[],
  locale: string
): Promise<ImportPreviewResult> {
  const result = emptyPreviewResult();
  result.totalRows = rows.length;
  const existing = await db.partsCatalog.findMany({ select: { name: true } });
  const names = countNames(existing);

  for (const [index, raw] of rows.entries()) {
    const rowNo = index + 2;
    const parsed = partImportRowSchema.safeParse(raw);
    if (!parsed.success) {
      const errors: ImportRowError[] = [];
      pushIssues(parsed.error, rowNo, errors, locale);
      recordRow(result, rowNo, "error", errors);
      continue;
    }
    const key = normalizedCatalogName(parsed.data.name);
    const count = names.get(key) ?? 0;
    if (count > 1) {
      const errors: ImportRowError[] = [];
      pushRowError(
        rowNo,
        "name",
        "validations.import_duplicate",
        errors,
        locale
      );
      recordRow(result, rowNo, "error", errors);
    } else if (count === 1) {
      recordRow(result, rowNo, "update");
    } else {
      names.set(key, 1);
      recordRow(result, rowNo, "create");
    }
  }
  return result;
}

export async function previewRepairs(
  db: DbClient,
  rows: unknown[],
  locale: string
): Promise<ImportPreviewResult> {
  const result = emptyPreviewResult();
  result.totalRows = rows.length;
  const existing = await db.repairCatalog.findMany({ select: { name: true } });
  const names = countNames(existing);

  for (const [index, raw] of rows.entries()) {
    const rowNo = index + 2;
    const parsed = repairImportRowSchema.safeParse(raw);
    if (!parsed.success) {
      const errors: ImportRowError[] = [];
      pushIssues(parsed.error, rowNo, errors, locale);
      recordRow(result, rowNo, "error", errors);
      continue;
    }
    const key = normalizedCatalogName(parsed.data.name);
    const count = names.get(key) ?? 0;
    if (count > 1) {
      const errors: ImportRowError[] = [];
      pushRowError(
        rowNo,
        "name",
        "validations.import_duplicate",
        errors,
        locale
      );
      recordRow(result, rowNo, "error", errors);
    } else if (count === 1) {
      recordRow(result, rowNo, "update");
    } else {
      names.set(key, 1);
      recordRow(result, rowNo, "create");
    }
  }
  return result;
}
