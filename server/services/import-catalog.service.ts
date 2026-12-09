import type {
  ImportPreviewResult,
  ImportRowError,
  PartImportRow,
  RepairImportRow,
} from "@shared/schemas/data-io.schema";
import {
  partImportRowSchema,
  repairImportRowSchema,
} from "@shared/schemas/data-io.schema";
import type { DbClient } from "../repositories/types.js";
import {
  emptyPreviewResult,
  previewTargetKey,
  pushIssues,
  pushRowError,
  recordRow,
} from "./import-utils.js";

export function normalizedCatalogName(name: string): string {
  return name.trim().toLowerCase();
}

export function normalizedExternalRef(ref: string): string {
  return ref.trim().toLowerCase();
}

export function externalRefIndex<T extends { externalRef?: string | null }>(
  rows: T[]
): Map<string, T[]> {
  const index = new Map<string, T[]>();
  for (const row of rows) {
    if (!row.externalRef?.trim()) {
      continue;
    }
    const key = normalizedExternalRef(row.externalRef);
    const matches = index.get(key) ?? [];
    matches.push(row);
    index.set(key, matches);
  }
  return index;
}

export function refreshExternalRefIndex<
  T extends { externalRef?: string | null },
>(
  index: Map<string, T[]>,
  row: T,
  previousRef: string | null | undefined
): void {
  const previousKey = previousRef?.trim()
    ? normalizedExternalRef(previousRef)
    : undefined;
  const nextKey = row.externalRef?.trim()
    ? normalizedExternalRef(row.externalRef)
    : undefined;
  if (previousKey === nextKey) {
    return;
  }
  if (previousKey) {
    const rows = (index.get(previousKey) ?? []).filter((item) => item !== row);
    if (rows.length > 0) {
      index.set(previousKey, rows);
    } else {
      index.delete(previousKey);
    }
  }
  if (nextKey) {
    const rows = index.get(nextKey) ?? [];
    if (!rows.includes(row)) {
      rows.push(row);
    }
    index.set(nextKey, rows);
  }
}

export function externalRefMatches<T extends { externalRef?: string | null }>(
  index: Map<string, T[]>,
  ref: string | undefined
): T[] {
  if (!ref?.trim()) {
    return [];
  }
  return index.get(normalizedExternalRef(ref)) ?? [];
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

export function makeSupplierResolver(db: DbClient) {
  const cache = new Map<string, string | null>();
  return async (name: string | undefined): Promise<string | null> => {
    if (name === undefined) {
      return null;
    }
    const key = name.trim().toLowerCase();
    if (!key) {
      return null;
    }
    const hit = cache.get(key);
    if (hit !== undefined) {
      return hit;
    }
    const matches = await db.supplier.findMany({
      where: { name: { equals: name.trim(), mode: "insensitive" } },
      select: { id: true },
    });
    const id = matches.length === 1 ? (matches[0]?.id ?? null) : null;
    cache.set(key, id);
    return id;
  };
}

function sameCatalogScalar(current: unknown, next: unknown): boolean {
  if (typeof next === "number") {
    return (
      current !== null && current !== undefined && Number(current) === next
    );
  }
  return (current ?? null) === (next ?? null);
}

export function changedPatch<T extends Record<string, unknown>>(
  current: Record<string, unknown>,
  patch: T
): Partial<T> {
  const changed: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(patch)) {
    if (
      field === "externalRef" &&
      typeof current[field] === "string" &&
      typeof value === "string" &&
      normalizedExternalRef(current[field]) === normalizedExternalRef(value)
    ) {
      continue;
    }
    if (!sameCatalogScalar(current[field], value)) {
      changed[field] = value;
    }
  }
  return changed as Partial<T>;
}

export function partCatalogPatch(
  row: PartImportRow,
  supplierId: string | null
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (row.externalRef !== undefined) {
    patch.externalRef = row.externalRef;
  }
  if (row.category !== undefined) {
    patch.category = row.category;
  }
  if (row.price !== undefined) {
    patch.defaultPrice = row.price;
  }
  if (row.reorderLevel !== undefined) {
    patch.reorderLevel = row.reorderLevel;
  }
  if (row.supplier !== undefined) {
    patch.supplier = row.supplier;
    patch.supplierId = supplierId;
  }
  if (row.active !== undefined) {
    patch.isActive = row.active;
  }
  return patch;
}

export function partHasChanges(
  existing: Record<string, unknown>,
  row: PartImportRow,
  supplierId: string | null
): boolean {
  const changed = changedPatch(existing, partCatalogPatch(row, supplierId));
  if (Object.keys(changed).length > 0) {
    return true;
  }
  return (
    row.stock !== undefined && Number(existing.stockQuantity) !== row.stock
  );
}

export function repairCatalogPatch(
  row: RepairImportRow
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (row.category !== undefined) {
    patch.category = row.category;
  }
  if (row.price !== undefined) {
    patch.defaultPrice = row.price;
  }
  if (row.warrantyDays !== undefined) {
    patch.warrantyDays = row.warrantyDays;
  }
  if (row.active !== undefined) {
    patch.isActive = row.active;
  }
  return patch;
}

export function repairHasChanges(
  existing: Record<string, unknown>,
  row: RepairImportRow
): boolean {
  return (
    Object.keys(changedPatch(existing, repairCatalogPatch(row))).length > 0
  );
}

function applyPartPreviewUpdate(
  existing: Record<string, unknown>,
  row: PartImportRow,
  supplierId: string | null
) {
  Object.assign(existing, partCatalogPatch(row, supplierId));
  if (row.stock !== undefined) {
    existing.stockQuantity = row.stock;
  }
}

function applyRepairPreviewUpdate(
  existing: Record<string, unknown>,
  row: RepairImportRow
) {
  Object.assign(existing, repairCatalogPatch(row));
}

function partSnapshotForCreate(
  row: PartImportRow,
  supplierId: string | null
): Record<string, unknown> & CatalogNameRecord {
  return {
    id: `preview-part:${normalizedCatalogName(row.name)}`,
    name: row.name.trim(),
    category: row.category ?? "OTHER",
    defaultPrice: row.price ?? 0,
    stockQuantity: row.stock ?? 0,
    reorderLevel: row.reorderLevel ?? 0,
    supplier: row.supplier ?? null,
    supplierId,
    externalRef: row.externalRef ?? null,
    isActive: row.active ?? true,
  };
}

export function partDecisionTargetKey(
  partId: string,
  row: PartImportRow,
  supplierId: string | null
): string {
  const base = previewTargetKey("part", partId);
  if (row.supplier === undefined) {
    return base;
  }
  const supplier = supplierId
    ? previewTargetKey("supplier", supplierId)
    : "supplier:none";
  return `${base}:${supplier}`;
}

function repairSnapshotForCreate(
  row: RepairImportRow
): Record<string, unknown> & CatalogNameRecord {
  return {
    id: `preview-repair:${normalizedCatalogName(row.name)}`,
    name: row.name.trim(),
    category: row.category ?? "OTHER",
    defaultPrice: row.price ?? 0,
    warrantyDays: row.warrantyDays ?? 0,
    isActive: row.active ?? true,
  };
}

interface CatalogRefRecord {
  externalRef?: string | null;
  id?: unknown;
}

type PreviewCatalogRow = Record<string, unknown> &
  CatalogNameRecord & { externalRef?: string | null };

function catalogIdentityConflict(
  nameMatches: unknown[],
  refMatch: CatalogRefRecord | undefined
): boolean {
  return Boolean(
    refMatch &&
      nameMatches.length === 1 &&
      String((nameMatches[0] as { id?: unknown }).id) !== String(refMatch.id)
  );
}

async function previewExistingPartRow(
  result: ImportPreviewResult,
  refs: Map<string, PreviewCatalogRow[]>,
  existingRow: Record<string, unknown>,
  row: PartImportRow,
  rowNo: number,
  resolveSupplierId: (name: string | undefined) => Promise<string | null>
): Promise<void> {
  const supplierId = await resolveSupplierId(row.supplier);
  const targetId = partDecisionTargetKey(
    String(existingRow.id ?? ""),
    row,
    supplierId
  );
  if (partHasChanges(existingRow, row, supplierId)) {
    recordRow(result, rowNo, "update", [], undefined, targetId);
    const previousRef = existingRow.externalRef as string | null | undefined;
    applyPartPreviewUpdate(existingRow, row, supplierId);
    refreshExternalRefIndex(
      refs,
      existingRow as PreviewCatalogRow,
      previousRef
    );
    return;
  }
  recordRow(result, rowNo, "skip", [], "import_skip_no_changes", targetId);
}

async function previewCreatedPartRow(
  result: ImportPreviewResult,
  names: Map<string, PreviewCatalogRow[]>,
  refs: Map<string, PreviewCatalogRow[]>,
  row: PartImportRow,
  rowNo: number,
  resolveSupplierId: (name: string | undefined) => Promise<string | null>
): Promise<void> {
  const supplierId = await resolveSupplierId(row.supplier);
  const created = partSnapshotForCreate(row, supplierId);
  addCatalogName(names, created);
  if (row.externalRef) {
    const key = normalizedExternalRef(row.externalRef);
    refs.set(key, [...(refs.get(key) ?? []), created]);
  }
  recordRow(
    result,
    rowNo,
    "create",
    [],
    undefined,
    partDecisionTargetKey(created.id, row, supplierId)
  );
}

async function previewPartRow(
  result: ImportPreviewResult,
  names: Map<string, PreviewCatalogRow[]>,
  refs: Map<string, PreviewCatalogRow[]>,
  raw: unknown,
  rowNo: number,
  locale: string,
  resolveSupplierId: (name: string | undefined) => Promise<string | null>
): Promise<void> {
  const parsed = partImportRowSchema.safeParse(raw);
  if (!parsed.success) {
    const errors: ImportRowError[] = [];
    pushIssues(parsed.error, rowNo, errors, locale);
    recordRow(result, rowNo, "error", errors);
    return;
  }
  const nameMatches = catalogNameMatches(names, parsed.data.name);
  const refMatches = externalRefMatches(refs, parsed.data.externalRef);
  const refMatch = refMatches.length === 1 ? refMatches[0] : undefined;
  const conflictingRef = catalogIdentityConflict(nameMatches, refMatch);
  if (nameMatches.length > 1 || refMatches.length > 1 || conflictingRef) {
    const errors: ImportRowError[] = [];
    pushRowError(
      rowNo,
      refMatches.length > 1 || conflictingRef ? "externalRef" : "name",
      "validations.import_duplicate",
      errors,
      locale
    );
    recordRow(result, rowNo, "error", errors);
    return;
  }
  const existingRow = (refMatch ?? nameMatches[0]) as
    | Record<string, unknown>
    | undefined;
  if (existingRow) {
    await previewExistingPartRow(
      result,
      refs,
      existingRow,
      parsed.data,
      rowNo,
      resolveSupplierId
    );
    return;
  }
  await previewCreatedPartRow(
    result,
    names,
    refs,
    parsed.data,
    rowNo,
    resolveSupplierId
  );
}

export async function previewParts(
  db: DbClient,
  rows: unknown[],
  locale: string
): Promise<ImportPreviewResult> {
  const result = emptyPreviewResult();
  result.totalRows = rows.length;
  const existing = await db.partsCatalog.findMany({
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
  const existingRows = existing as unknown as PreviewCatalogRow[];
  const refs = externalRefIndex(existingRows);
  const names = catalogNameIndex(existingRows);
  const resolveSupplierId = makeSupplierResolver(db);

  for (const [index, raw] of rows.entries()) {
    await previewPartRow(
      result,
      names,
      refs,
      raw,
      index + 2,
      locale,
      resolveSupplierId
    );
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
  const existing = await db.repairCatalog.findMany({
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
    existing.map(
      (row) => row as unknown as Record<string, unknown> & CatalogNameRecord
    )
  );

  for (const [index, raw] of rows.entries()) {
    const rowNo = index + 2;
    const parsed = repairImportRowSchema.safeParse(raw);
    if (!parsed.success) {
      const errors: ImportRowError[] = [];
      pushIssues(parsed.error, rowNo, errors, locale);
      recordRow(result, rowNo, "error", errors);
      continue;
    }
    const matches = catalogNameMatches(names, parsed.data.name);
    if (matches.length > 1) {
      const errors: ImportRowError[] = [];
      pushRowError(
        rowNo,
        "name",
        "validations.import_duplicate",
        errors,
        locale
      );
      recordRow(result, rowNo, "error", errors);
    } else if (matches.length === 1) {
      const existingRow = matches[0] as unknown as Record<string, unknown>;
      const targetId = previewTargetKey("repair", String(existingRow.id ?? ""));
      if (repairHasChanges(existingRow, parsed.data)) {
        recordRow(result, rowNo, "update", [], undefined, targetId);
        applyRepairPreviewUpdate(existingRow, parsed.data);
      } else {
        recordRow(
          result,
          rowNo,
          "skip",
          [],
          "import_skip_no_changes",
          targetId
        );
      }
    } else {
      const created = repairSnapshotForCreate(parsed.data);
      addCatalogName(names, created);
      recordRow(
        result,
        rowNo,
        "create",
        [],
        undefined,
        previewTargetKey("repair", created.id)
      );
    }
  }
  return result;
}
