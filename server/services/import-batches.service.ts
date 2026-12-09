import { AuditAction, Prisma } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import type { DbClient } from "../repositories/types.js";
import { createAuditLog } from "./audit.service.js";
import { normalizedExternalRef } from "./import-catalog.service.js";
import {
  CUSTOMER_IMPORT_LINEAGE_FIELDS,
  IMPORT_UNDO_PROVENANCE_KEY,
  lineageScalar,
} from "./import-lineage.js";
import {
  CUSTOMER_IMPORT_LINEAGE_PURGED_STATE,
  importUndoExpired,
} from "./import-lineage-privacy.service.js";
import {
  IMPORT_STOCK_SOURCE,
  IMPORT_UNDO_STOCK_SOURCE,
  NON_IMPORT_MOVEMENT_COUNT_KEY,
  stockMovementIdentity,
} from "./import-stock-source.js";
import { withImportRowSavepoint } from "./import-transaction.js";

const BRAND_FIELDS = ["name"] as const;
const CUSTOMER_FIELDS = CUSTOMER_IMPORT_LINEAGE_FIELDS;
const DEVICE_FIELDS = ["brandId", "category", "model"] as const;
const JOB_FIELDS = [
  "customerId",
  "deviceId",
  "externalRef",
  "jobCode",
  "reportedProblem",
  "status",
] as const;
const PART_FIELDS = [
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
] as const;
const REPAIR_FIELDS = [
  "code",
  "name",
  "category",
  "defaultPrice",
  "warrantyDays",
  "isActive",
] as const;

type UndoEntity = "brand" | "customer" | "device" | "job" | "part" | "repair";

interface BatchRecordRow {
  action: string;
  batchId: string;
  createdAt: Date;
  entity: string;
  id: string;
  mutationFields?: string[];
  mutationUpdatedAt?: Date | null;
  mutationValues: unknown;
  previousUpdatedAt?: Date | null;
  previousValues: unknown;
  recordId: string;
  rowNo: number;
  sequence: number;
  snapshot: unknown;
  stockMutation?: boolean;
  undoState: string | null;
  writeOrder?: bigint | number;
  writtenAt: Date;
}

export interface ImportUndoResult {
  batchId: string;
  changed: Array<{
    entity: string;
    recordId: string;
    rowNo: number;
    reason?: string;
  }>;
  deleted: number;
  partiallyRestored: number;
  restored: number;
  status: "UNDONE" | "PARTIALLY_UNDONE";
}

function asObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function sameScalar(a: unknown, b: unknown, numeric = false): boolean {
  const left = lineageScalar(a);
  const right = lineageScalar(b);
  if (left === right) {
    return true;
  }
  if (
    numeric &&
    (typeof left === "number" || typeof left === "string") &&
    (typeof right === "number" || typeof right === "string") &&
    left !== "" &&
    right !== "" &&
    Number.isFinite(Number(left)) &&
    Number.isFinite(Number(right))
  ) {
    return Number(left) === Number(right);
  }
  return false;
}

const NUMERIC_UNDO_FIELDS = new Set([
  "costPrice",
  "defaultPrice",
  "reorderLevel",
  "stockQuantity",
  "warrantyDays",
]);

function sameFieldScalar(field: string, a: unknown, b: unknown): boolean {
  return sameScalar(a, b, NUMERIC_UNDO_FIELDS.has(field));
}

interface UndoProvenance {
  mutationUpdatedAt?: Date;
  previousUpdatedAt?: Date;
}

function provenanceDate(value: unknown): Date | undefined {
  if (value instanceof Date) {
    return value;
  }
  if (typeof value !== "string") {
    return;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function readUndoProvenance(
  record: BatchRecordRow,
  previous: Record<string, unknown>
): UndoProvenance {
  const provenance = asObject(previous[IMPORT_UNDO_PROVENANCE_KEY]);
  return {
    mutationUpdatedAt:
      provenanceDate(record.mutationUpdatedAt) ??
      provenanceDate(provenance.mutationUpdatedAt),
    previousUpdatedAt:
      provenanceDate(record.previousUpdatedAt) ??
      provenanceDate(provenance.previousUpdatedAt),
  };
}

function canRestoreUpdatedAt(
  current: { updatedAt?: Date },
  provenance: UndoProvenance
): boolean {
  return Boolean(
    current.updatedAt &&
      provenance.mutationUpdatedAt &&
      provenance.previousUpdatedAt &&
      current.updatedAt.getTime() === provenance.mutationUpdatedAt.getTime()
  );
}

function unchangedSnapshot(
  current: Record<string, unknown>,
  snapshot: unknown,
  fields: readonly string[]
): boolean {
  const expected = asObject(snapshot);
  return fields.every((field) =>
    sameFieldScalar(field, current[field], expected[field])
  );
}

interface CatalogOwnershipCandidate {
  batchCreatedAt: Date;
  batchStatus: string;
  entity: string;
  mutationFields: string[];
  recordId: string;
  stockMutation: boolean;
  undoState: string | null;
  writeOrder: bigint;
}

interface OwnershipBucket {
  terminalOrders: bigint[];
  undoableOrders: bigint[];
}

interface CatalogOwnershipIndex {
  buckets: Map<string, OwnershipBucket>;
}

const ANY_OWNERSHIP_FIELD = "*";
const CATALOG_UNDO_ENTITIES = ["part", "repair"] as const;

type CatalogUndoEntity = (typeof CATALOG_UNDO_ENTITIES)[number];

function catalogUndoEntity(entity: string): entity is CatalogUndoEntity {
  return entity === "part" || entity === "repair";
}

function sameBatchOwnershipEntity(entity: string): boolean {
  return catalogUndoEntity(entity) || entity === "customer";
}

function ownershipKey(entity: string, recordId: string, field: string): string {
  return `${entity}:${recordId}:${field}`;
}

function emptyOwnershipIndex(): CatalogOwnershipIndex {
  return { buckets: new Map<string, OwnershipBucket>() };
}

function recordWriteOrder(record: {
  sequence: number;
  writeOrder?: bigint | number;
  writtenAt: Date;
}): bigint {
  if (typeof record.writeOrder === "bigint") {
    return record.writeOrder;
  }
  if (typeof record.writeOrder === "number") {
    return BigInt(record.writeOrder);
  }
  // Compatibility for rows/fixtures from before the persisted ordering column.
  return BigInt(record.writtenAt.getTime() * 1000 + record.sequence);
}

function lineageOwnershipFields(record: {
  mutationFields?: string[];
  stockMutation?: boolean;
  undoState?: string | null;
}): string[] {
  const fields = (record.mutationFields ?? []).filter(
    (field) =>
      field !== "stockQuantity" ||
      (record.stockMutation && record.undoState !== "stock-restored")
  );
  // Rows terminal-cleaned before mutationFields existed still carry the
  // non-sensitive stock marker; keep that ownership without needing values.
  if (
    record.stockMutation &&
    record.undoState !== "stock-restored" &&
    !fields.includes("stockQuantity")
  ) {
    fields.push("stockQuantity");
  }
  return fields;
}

function ownershipCandidateFields(owner: CatalogOwnershipCandidate): string[] {
  return lineageOwnershipFields(owner);
}

function undoableOwnershipCandidate(owner: CatalogOwnershipCandidate): boolean {
  return (
    owner.batchStatus !== "PARTIALLY_UNDONE" &&
    owner.batchStatus !== "UNDONE" &&
    !importUndoExpired(owner.batchCreatedAt)
  );
}

function addOwnershipOrder(
  index: CatalogOwnershipIndex,
  key: string,
  writeOrder: bigint,
  undoable: boolean
): void {
  const bucket = index.buckets.get(key) ?? {
    terminalOrders: [],
    undoableOrders: [],
  };
  (undoable ? bucket.undoableOrders : bucket.terminalOrders).push(writeOrder);
  index.buckets.set(key, bucket);
}

function compareBigints(a: bigint, b: bigint): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

function sortOwnershipIndex(index: CatalogOwnershipIndex): void {
  for (const bucket of index.buckets.values()) {
    bucket.terminalOrders.sort(compareBigints);
    bucket.undoableOrders.sort(compareBigints);
  }
}

function ownershipIndexFromCandidates(
  candidates: CatalogOwnershipCandidate[]
): CatalogOwnershipIndex {
  const index = emptyOwnershipIndex();
  for (const owner of candidates) {
    const undoable = undoableOwnershipCandidate(owner);
    const fields = ownershipCandidateFields(owner);
    if (fields.length === 0) {
      continue;
    }
    for (const field of new Set(fields)) {
      addOwnershipOrder(
        index,
        ownershipKey(owner.entity, owner.recordId, field),
        owner.writeOrder,
        undoable
      );
    }
    addOwnershipOrder(
      index,
      ownershipKey(owner.entity, owner.recordId, ANY_OWNERSHIP_FIELD),
      owner.writeOrder,
      undoable
    );
  }
  sortOwnershipIndex(index);
  return index;
}

function orderAfter(orders: bigint[], writeOrder: bigint): boolean {
  let low = 0;
  let high = orders.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (orders[middle] <= writeOrder) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low < orders.length;
}

type OwnershipAfter = "none" | "terminal" | "undoable";

function ownershipAfter(
  index: CatalogOwnershipIndex | undefined,
  entity: string,
  recordId: string,
  field: string,
  writeOrder: bigint
): OwnershipAfter {
  const bucket = index?.buckets.get(ownershipKey(entity, recordId, field));
  if (!bucket) {
    return "none";
  }
  if (orderAfter(bucket.undoableOrders, writeOrder)) {
    return "undoable";
  }
  return orderAfter(bucket.terminalOrders, writeOrder) ? "terminal" : "none";
}

function recordOwnershipAfter(
  record: BatchRecordRow,
  field: string,
  context?: SameBatchUndoContext
): OwnershipAfter {
  const crossBatch = ownershipAfter(
    context?.catalogOwnership,
    record.entity,
    record.recordId,
    field,
    recordWriteOrder(record)
  );
  if (crossBatch === "undoable") {
    return crossBatch;
  }
  const sameBatchBlocked =
    (context?.sameBatchOwnership?.get(
      ownershipKey(record.entity, record.recordId, field)
    ) ?? 0) > 0;
  if (sameBatchBlocked) {
    return "terminal";
  }
  return crossBatch;
}

async function loadCatalogOwnershipIndex(
  db: DbClient,
  records: BatchRecordRow[]
): Promise<CatalogOwnershipIndex> {
  const catalogRecords = records.filter((record) =>
    catalogUndoEntity(record.entity)
  );
  if (catalogRecords.length === 0) {
    return emptyOwnershipIndex();
  }
  const batchId = catalogRecords[0]?.batchId;
  const minWriteOrder = catalogRecords.reduce(
    (minimum, record) => {
      const order = recordWriteOrder(record);
      return order < minimum ? order : minimum;
    },
    recordWriteOrder(catalogRecords[0] as BatchRecordRow)
  );
  const recordIds = [
    ...new Set(catalogRecords.map((record) => record.recordId)),
  ];
  const candidates: CatalogOwnershipCandidate[] = [];
  for (const chunk of chunkValues(recordIds, UNDO_BATCH_CHUNK_SIZE)) {
    const rows = await db.importBatchRecord.findMany({
      select: {
        batch: { select: { createdAt: true, status: true } },
        entity: true,
        mutationFields: true,
        recordId: true,
        sequence: true,
        stockMutation: true,
        undoState: true,
        writeOrder: true,
        writtenAt: true,
      },
      where: {
        action: "update",
        batchId: { not: batchId },
        entity: { in: [...CATALOG_UNDO_ENTITIES] },
        recordId: { in: chunk },
        writeOrder: { gt: minWriteOrder },
        OR: [{ undoState: null }, { undoState: { notIn: ["undone"] } }],
      },
    });
    candidates.push(
      ...(
        rows as Array<{
          batch?: { createdAt: Date; status: string };
          batchCreatedAt?: Date;
          batchStatus?: string;
          entity: string;
          mutationFields: string[] | null;
          recordId: string;
          sequence: number;
          stockMutation: boolean | null;
          undoState: string | null;
          writeOrder?: bigint | number;
          writtenAt: Date;
        }>
      ).map((row) => ({
        batchCreatedAt:
          row.batch?.createdAt ?? row.batchCreatedAt ?? new Date(0),
        batchStatus: row.batch?.status ?? row.batchStatus ?? "COMPLETED",
        entity: row.entity,
        mutationFields: row.mutationFields ?? [],
        recordId: row.recordId,
        stockMutation: row.stockMutation ?? false,
        undoState: row.undoState ?? null,
        writeOrder: recordWriteOrder(row),
      }))
    );
  }
  return ownershipIndexFromCandidates(candidates);
}

async function markRecord(
  db: DbClient,
  id: string,
  undoState: string
): Promise<void> {
  await db.importBatchRecord.update({
    data: { undoState },
    where: { id },
  });
}

interface RestoreOutcome {
  blocked: boolean;
  releasedFields?: Set<string>;
  restored: boolean;
  stockReleased: boolean;
}

function releaseRestoredField(outcome: RestoreOutcome, field: string): void {
  outcome.releasedFields ??= new Set<string>();
  outcome.releasedFields.add(field);
}

async function restoreUpdatedCustomer(
  db: DbClient,
  record: BatchRecordRow,
  context?: SameBatchUndoContext
): Promise<RestoreOutcome> {
  await lockUndoRow(db, "customers", record.recordId);
  const current = await db.customer.findUnique({
    select: {
      address: true,
      email: true,
      name: true,
      notes: true,
      phone: true,
      taxId: true,
    },
    where: { id: record.recordId },
  });
  const outcome = {
    blocked:
      !current || record.undoState === CUSTOMER_IMPORT_LINEAGE_PURGED_STATE,
    restored: false,
    stockReleased: false,
  };
  if (!current || record.undoState === CUSTOMER_IMPORT_LINEAGE_PURGED_STATE) {
    return outcome;
  }
  const previous = asObject(record.previousValues);
  const mutation = asObject(record.mutationValues);
  for (const field of Object.keys(previous)) {
    if (!(field in mutation)) {
      continue;
    }
    const ownership = recordOwnershipAfter(record, field, context);
    if (ownership === "undoable") {
      throw new AppError("IMPORT_UNDO_NEWER_FIRST");
    }
    if (ownership === "terminal") {
      outcome.blocked = true;
      continue;
    }
    const currentValue = (current as Record<string, unknown>)[field];
    if (sameFieldScalar(field, currentValue, mutation[field])) {
      const result = await db.customer.updateMany({
        data: { [field]: previous[field] },
        where: { id: record.recordId, [field]: mutation[field] },
      });
      outcome.restored ||= result.count > 0;
      outcome.blocked ||= result.count === 0;
      if (result.count > 0) {
        releaseRestoredField(outcome, field);
      }
    } else if (sameFieldScalar(field, currentValue, previous[field])) {
      releaseRestoredField(outcome, field);
    } else {
      outcome.blocked = true;
    }
  }
  return outcome;
}

async function restoreUpdatedRepair(
  db: DbClient,
  record: BatchRecordRow,
  context?: SameBatchUndoContext
): Promise<RestoreOutcome> {
  await lockUndoRow(db, "repair_catalog", record.recordId);
  const current = await db.repairCatalog.findUnique({
    select: {
      category: true,
      defaultPrice: true,
      isActive: true,
      updatedAt: true,
      warrantyDays: true,
    },
    where: { id: record.recordId },
  });
  const outcome = {
    blocked: !current,
    restored: false,
    stockReleased: false,
  };
  if (!current) {
    return outcome;
  }
  const previous = asObject(record.previousValues);
  const mutation = asObject(record.mutationValues);
  const provenance = readUndoProvenance(record, previous);
  const restoreUpdatedAt = canRestoreUpdatedAt(current, provenance);
  for (const field of Object.keys(previous)) {
    if (!(field in mutation)) {
      continue;
    }
    const ownership = recordOwnershipAfter(record, field, context);
    if (ownership === "undoable") {
      throw new AppError("IMPORT_UNDO_NEWER_FIRST");
    }
    if (ownership === "terminal") {
      outcome.blocked = true;
      continue;
    }
    const currentValue = (current as Record<string, unknown>)[field];
    if (sameFieldScalar(field, currentValue, mutation[field])) {
      const result = await db.repairCatalog.updateMany({
        data: { [field]: previous[field], updatedAt: current.updatedAt },
        where: { id: record.recordId, [field]: mutation[field] },
      });
      outcome.restored ||= result.count > 0;
      outcome.blocked ||= result.count === 0;
      if (result.count > 0) {
        releaseRestoredField(outcome, field);
      }
    } else if (sameFieldScalar(field, currentValue, previous[field])) {
      releaseRestoredField(outcome, field);
    } else {
      outcome.blocked = true;
    }
  }
  if (!outcome.blocked && restoreUpdatedAt) {
    await restoreCatalogUpdatedAt(
      db,
      "repair",
      record.recordId,
      provenance,
      context
    );
  }
  return outcome;
}

interface CurrentPartForUndo {
  name: string;
  stockQuantity: number;
  updatedAt: Date;
  [key: string]: unknown;
}

async function externalRefOwners(
  db: DbClient,
  context?: SameBatchUndoContext
): Promise<Map<string, Set<string>>> {
  if (context?.externalRefOwners) {
    return context.externalRefOwners;
  }
  const refs = await db.partsCatalog.findMany({
    select: { externalRef: true, id: true },
    where: { externalRef: { not: null } },
  });
  const owners = new Map<string, Set<string>>();
  for (const part of refs) {
    if (!part.externalRef?.trim()) {
      continue;
    }
    const key = normalizedExternalRef(part.externalRef);
    const ids = owners.get(key) ?? new Set<string>();
    ids.add(part.id);
    owners.set(key, ids);
  }
  if (context) {
    context.externalRefOwners = owners;
  }
  return owners;
}

async function anotherPartOwnsExternalRef(
  db: DbClient,
  partId: string,
  externalRef: string,
  context?: SameBatchUndoContext
): Promise<boolean> {
  const normalized = normalizedExternalRef(externalRef);
  const owners = await externalRefOwners(db, context);
  return [...(owners.get(normalized) ?? [])].some((id) => id !== partId);
}

function rollbackExternalRefOwnership(
  owners: Map<string, Set<string>> | undefined,
  journal: ExternalRefOwnershipJournalEntry[] | undefined
): void {
  if (!(owners && journal)) {
    return;
  }
  for (const entry of [...journal].reverse()) {
    if (entry.previous === null) {
      owners.delete(entry.key);
    } else {
      owners.set(entry.key, new Set(entry.previous));
    }
  }
}

function normalizedOwnedRef(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }
  return normalizedExternalRef(value);
}

async function updateExternalRefOwnership(
  db: DbClient,
  context: SameBatchUndoContext | undefined,
  partId: string,
  fromRef: unknown,
  toRef: unknown
): Promise<void> {
  if (!context) {
    return;
  }
  const fromKey = normalizedOwnedRef(fromRef);
  const toKey = normalizedOwnedRef(toRef);
  if (!(fromKey || toKey) || fromKey === toKey) {
    return;
  }
  const owners = await externalRefOwners(db, context);
  const remember = (key: string): void => {
    context.externalRefJournal?.push({
      key,
      previous: owners.has(key) ? new Set(owners.get(key)) : null,
    });
  };
  if (fromKey) {
    remember(fromKey);
    const ids = owners.get(fromKey);
    ids?.delete(partId);
    if (ids?.size === 0) {
      owners.delete(fromKey);
    }
  }
  if (toKey) {
    remember(toKey);
    const ids = owners.get(toKey) ?? new Set<string>();
    ids.add(partId);
    owners.set(toKey, ids);
  }
}

interface NonImportMovementCheck {
  baseline: unknown;
  count: number;
  usesBaseline: boolean;
}

async function countNonImportMovements(
  db: DbClient,
  record: BatchRecordRow,
  previous: Record<string, unknown>,
  context?: SameBatchUndoContext
): Promise<NonImportMovementCheck> {
  const baseline = previous[NON_IMPORT_MOVEMENT_COUNT_KEY];
  const usesBaseline =
    (typeof baseline === "number" || typeof baseline === "string") &&
    Number.isFinite(Number(baseline));
  const cached = usesBaseline
    ? (context?.stagedNonImportMovementCounts?.get(record.recordId) ??
      context?.nonImportMovementCounts.get(record.recordId))
    : undefined;
  const count =
    cached ??
    (await db.stockMovement.count({
      where: {
        ...(usesBaseline ? {} : { createdAt: { gt: record.writtenAt } }),
        OR: [
          { source: null },
          {
            source: { notIn: [IMPORT_STOCK_SOURCE, IMPORT_UNDO_STOCK_SOURCE] },
          },
        ],
        partId: record.recordId,
      },
    }));
  if (usesBaseline && cached === undefined) {
    const target =
      context?.stagedNonImportMovementCounts ??
      context?.nonImportMovementCounts;
    target?.set(record.recordId, count);
  }
  return { baseline, count, usesBaseline };
}

async function restorePartScalarField(
  db: DbClient,
  record: BatchRecordRow,
  current: CurrentPartForUndo,
  previous: Record<string, unknown>,
  mutation: Record<string, unknown>,
  outcome: RestoreOutcome,
  field: string,
  context?: SameBatchUndoContext
): Promise<void> {
  const ownership = recordOwnershipAfter(record, field, context);
  if (ownership === "undoable") {
    throw new AppError("IMPORT_UNDO_NEWER_FIRST");
  }
  if (ownership === "terminal") {
    outcome.blocked = true;
    return;
  }
  const currentValue = current[field];
  if (!sameFieldScalar(field, currentValue, mutation[field])) {
    if (sameFieldScalar(field, currentValue, previous[field])) {
      releaseRestoredField(outcome, field);
    } else {
      outcome.blocked = true;
    }
    return;
  }
  const oldValue = previous[field];
  if (
    field === "externalRef" &&
    typeof oldValue === "string" &&
    (await anotherPartOwnsExternalRef(db, record.recordId, oldValue, context))
  ) {
    outcome.blocked = true;
    return;
  }
  const result = await db.partsCatalog.updateMany({
    data: { [field]: previous[field], updatedAt: current.updatedAt },
    where: { id: record.recordId, [field]: mutation[field] },
  });
  if (field === "externalRef" && result.count > 0) {
    await updateExternalRefOwnership(
      db,
      context,
      record.recordId,
      mutation[field],
      previous[field]
    );
  }
  outcome.restored ||= result.count > 0;
  outcome.blocked ||= result.count === 0;
  if (result.count > 0) {
    releaseRestoredField(outcome, field);
  }
}

async function restorePartScalarFields(
  db: DbClient,
  record: BatchRecordRow,
  current: CurrentPartForUndo,
  previous: Record<string, unknown>,
  mutation: Record<string, unknown>,
  outcome: RestoreOutcome,
  context?: SameBatchUndoContext
): Promise<void> {
  for (const field of Object.keys(previous)) {
    if (field === "stockQuantity" || !(field in mutation)) {
      continue;
    }
    await restorePartScalarField(
      db,
      record,
      current,
      previous,
      mutation,
      outcome,
      field,
      context
    );
  }
}

async function restorePartStock(
  db: DbClient,
  record: BatchRecordRow,
  current: CurrentPartForUndo,
  previous: Record<string, unknown>,
  mutation: Record<string, unknown>,
  userId: string,
  outcome: RestoreOutcome,
  context?: SameBatchUndoContext
): Promise<void> {
  if (!("stockQuantity" in previous && "stockQuantity" in mutation)) {
    return;
  }
  const movementCheck = await countNonImportMovements(
    db,
    record,
    previous,
    context
  );
  const unexpectedNonImportMovement = movementCheck.usesBaseline
    ? !sameScalar(movementCheck.count, movementCheck.baseline, true)
    : movementCheck.count > 0;
  // Undoing batches out of reverse order can make a coincidental balance look
  // like a reversal and later resurrect stock. Refuse the whole undo so the
  // owner can undo the newer batch first without this batch becoming terminal.
  // A batch that can still be undone must be reversed first. Once it is
  // terminally blocked, preserve this stock row as changed but let the rest
  // of the older batch undo instead of rejecting unrelated records forever.
  const ownership = recordOwnershipAfter(record, "stockQuantity", context);
  if (ownership === "undoable") {
    throw new AppError("IMPORT_UNDO_NEWER_FIRST");
  }
  if (unexpectedNonImportMovement || ownership === "terminal") {
    outcome.blocked = true;
    return;
  }
  if (!sameScalar(current.stockQuantity, mutation.stockQuantity, true)) {
    if (sameScalar(current.stockQuantity, previous.stockQuantity, true)) {
      outcome.stockReleased = true;
      releaseRestoredField(outcome, "stockQuantity");
    } else {
      outcome.blocked = true;
    }
    return;
  }
  const target = Number(previous.stockQuantity ?? 0);
  const quantity = target - current.stockQuantity;
  const updated = await db.partsCatalog.updateMany({
    data: { stockQuantity: target, updatedAt: current.updatedAt },
    where: {
      id: record.recordId,
      stockQuantity: Number(mutation.stockQuantity ?? 0),
    },
  });
  outcome.restored ||= updated.count > 0;
  outcome.blocked ||= updated.count === 0;
  outcome.stockReleased ||= updated.count > 0;
  if (updated.count > 0) {
    releaseRestoredField(outcome, "stockQuantity");
  }
  if (updated.count > 0 && quantity !== 0) {
    await db.stockMovement.create({
      data: {
        balanceAfter: target,
        createdById: userId,
        note: "import undo",
        source: IMPORT_UNDO_STOCK_SOURCE,
        partId: record.recordId,
        ...stockMovementIdentity({ ...current, id: record.recordId }),
        quantity,
        type: "ADJUSTMENT",
      },
    });
  }
}

interface CatalogProvenanceRow {
  id: string;
  mutationUpdatedAt?: Date | null;
  previousUpdatedAt?: Date | null;
  sequence: number;
  undoState: string | null;
  writeOrder?: bigint | number;
  writtenAt: Date;
}

interface CatalogProvenanceIndex {
  byId: Map<string, CatalogProvenanceRow>;
  byTimestamp: Map<string, CatalogProvenanceRow[]>;
}

function provenanceChainKey(
  entity: CatalogUndoEntity,
  recordId: string,
  timestamp: Date
): string {
  return `${entity}:${recordId}:${timestamp.getTime()}`;
}

async function loadCatalogProvenanceIndex(
  db: DbClient,
  records: BatchRecordRow[]
): Promise<CatalogProvenanceIndex> {
  const index: CatalogProvenanceIndex = {
    byId: new Map<string, CatalogProvenanceRow>(),
    byTimestamp: new Map<string, CatalogProvenanceRow[]>(),
  };
  const catalogRecords = records.filter((record) =>
    catalogUndoEntity(record.entity)
  );
  const recordIds = [
    ...new Set(catalogRecords.map((record) => record.recordId)),
  ];
  for (const chunk of chunkValues(recordIds, UNDO_BATCH_CHUNK_SIZE)) {
    const rows = (await db.importBatchRecord.findMany({
      select: {
        entity: true,
        id: true,
        mutationUpdatedAt: true,
        previousUpdatedAt: true,
        recordId: true,
        sequence: true,
        undoState: true,
        writeOrder: true,
        writtenAt: true,
      },
      where: {
        action: "update",
        entity: { in: [...CATALOG_UNDO_ENTITIES] },
        mutationUpdatedAt: { not: null },
        recordId: { in: chunk },
      },
    })) as Array<
      CatalogProvenanceRow & {
        entity: CatalogUndoEntity;
        recordId: string;
      }
    >;
    for (const row of rows) {
      if (!row.mutationUpdatedAt) {
        continue;
      }
      const key = provenanceChainKey(
        row.entity,
        row.recordId,
        row.mutationUpdatedAt
      );
      index.byId.set(row.id, row);
      if (
        row.previousUpdatedAt &&
        row.previousUpdatedAt.getTime() === row.mutationUpdatedAt.getTime()
      ) {
        continue;
      }
      const chain = index.byTimestamp.get(key) ?? [];
      chain.push(row);
      index.byTimestamp.set(key, chain);
    }
  }
  for (const chain of index.byTimestamp.values()) {
    chain.sort((a, b) =>
      compareBigints(recordWriteOrder(b), recordWriteOrder(a))
    );
  }
  return index;
}

function collapseReversedImportTimestamp(
  index: CatalogProvenanceIndex | undefined,
  entity: CatalogUndoEntity,
  recordId: string,
  timestamp: Date
): Date {
  let target = timestamp;
  const seen = new Set<number>();
  // The timestamp set prevents malformed legacy chains from looping; valid
  // import chains can be arbitrarily long and must be followed to the end.
  for (;;) {
    if (seen.has(target.getTime())) {
      return target;
    }
    seen.add(target.getTime());
    const chain = index?.byTimestamp.get(
      provenanceChainKey(entity, recordId, target)
    );
    const latest = chain?.[0];
    if (!latest || latest.undoState !== "undone" || !latest.previousUpdatedAt) {
      return target;
    }
    target = latest.previousUpdatedAt;
  }
}

async function restoreCatalogUpdatedAt(
  db: DbClient,
  entity: CatalogUndoEntity,
  recordId: string,
  provenance: UndoProvenance,
  context?: SameBatchUndoContext
): Promise<void> {
  if (!provenance.previousUpdatedAt) {
    return;
  }
  const restoredTimestamp = collapseReversedImportTimestamp(
    context?.catalogProvenance,
    entity,
    recordId,
    provenance.previousUpdatedAt
  );
  const data = { updatedAt: restoredTimestamp };
  if (entity === "part") {
    await db.partsCatalog.updateMany({ data, where: { id: recordId } });
    return;
  }
  await db.repairCatalog.updateMany({ data, where: { id: recordId } });
}

async function restoreUpdatedPart(
  db: DbClient,
  record: BatchRecordRow,
  userId: string,
  context?: SameBatchUndoContext
): Promise<RestoreOutcome> {
  await lockUndoRow(db, "parts_catalog", record.recordId);
  const current = await db.partsCatalog.findUnique({
    select: {
      category: true,
      code: true,
      defaultPrice: true,
      externalRef: true,
      isActive: true,
      name: true,
      reorderLevel: true,
      stockQuantity: true,
      supplier: true,
      supplierId: true,
      updatedAt: true,
    },
    where: { id: record.recordId },
  });
  const outcome = {
    blocked: !current,
    restored: false,
    stockReleased: false,
  };
  if (!current) {
    return outcome;
  }
  const previous = asObject(record.previousValues);
  const mutation = asObject(record.mutationValues);
  const provenance = readUndoProvenance(record, previous);
  const restoreUpdatedAt = canRestoreUpdatedAt(current, provenance);
  const typedCurrent = current as CurrentPartForUndo;
  // Ownership is field-scoped: a later batch that only changed the name does
  // not block a price reversal, but any later owner of the price does. Terminal
  // or expired owners keep protecting only this row instead of aborting the
  // rest of the batch.
  const touchedFields = Object.keys(mutation);
  const hasUndoableRelevantOwner = touchedFields.some(
    (field) => recordOwnershipAfter(record, field, context) === "undoable"
  );
  if (hasUndoableRelevantOwner) {
    throw new AppError("IMPORT_UNDO_NEWER_FIRST");
  }
  await restorePartStock(
    db,
    record,
    typedCurrent,
    previous,
    mutation,
    userId,
    outcome,
    context
  );
  await restorePartScalarFields(
    db,
    record,
    typedCurrent,
    previous,
    mutation,
    outcome,
    context
  );
  if (!outcome.blocked && restoreUpdatedAt) {
    await restoreCatalogUpdatedAt(
      db,
      "part",
      record.recordId,
      provenance,
      context
    );
  }
  return outcome;
}

async function restoreUpdated(
  db: DbClient,
  entity: UndoEntity,
  record: BatchRecordRow,
  userId: string,
  context?: SameBatchUndoContext
): Promise<RestoreOutcome> {
  if (entity === "customer") {
    return await restoreUpdatedCustomer(db, record, context);
  }
  if (entity === "part") {
    return await restoreUpdatedPart(db, record, userId, context);
  }
  if (entity === "repair") {
    return await restoreUpdatedRepair(db, record, context);
  }
  return { blocked: true, restored: false, stockReleased: false };
}

function changedAfterImport(
  current: { updatedAt?: Date },
  record: BatchRecordRow
): boolean {
  return Boolean(current.updatedAt && current.updatedAt > record.writtenAt);
}

interface ExternalRefOwnershipJournalEntry {
  key: string;
  previous: Set<string> | null;
}

interface SameBatchUndoContext {
  catalogOwnership?: CatalogOwnershipIndex;
  catalogProvenance?: CatalogProvenanceIndex;
  customerCreateExternallyChanged: Map<string, boolean>;
  externalRefJournal?: ExternalRefOwnershipJournalEntry[];
  externalRefOwners?: Map<string, Set<string>>;
  nonImportMovementCounts: Map<string, number>;
  pricesDirty?: boolean;
  reversedUpdates: Map<string, number>;
  sameBatchOwnership?: Map<string, number>;
  stagedNonImportMovementCounts?: Map<string, number>;
  storeDirty?: boolean;
  totalUpdates: Map<string, number>;
}

function lineageKey(entity: string, recordId: string): string {
  return `${entity}:${recordId}`;
}

function sameBatchUpdatesReversed(
  record: BatchRecordRow,
  context: SameBatchUndoContext | undefined
): boolean {
  if (!context) {
    return false;
  }
  const key = lineageKey(record.entity, record.recordId);
  const total = context.totalUpdates.get(key) ?? 0;
  return total > 0 && (context.reversedUpdates.get(key) ?? 0) >= total;
}

function changedSinceImport(
  current: { updatedAt?: Date },
  record: BatchRecordRow,
  context: SameBatchUndoContext | undefined
): boolean {
  return (
    changedAfterImport(current, record) &&
    !sameBatchUpdatesReversed(record, context)
  );
}

async function lockUndoRow(
  db: DbClient,
  table:
    | "brands"
    | "customers"
    | "devices"
    | "jobs"
    | "parts_catalog"
    | "repair_catalog",
  id: string
): Promise<void> {
  await db.$queryRawUnsafe(
    `SELECT "id" FROM "${table}" WHERE "id" = $1 FOR UPDATE`,
    id
  );
}

async function deleteCreatedBrand(
  db: DbClient,
  record: BatchRecordRow,
  context?: SameBatchUndoContext
) {
  await lockUndoRow(db, "brands", record.recordId);
  const current = await db.brand.findUnique({
    select: { name: true, updatedAt: true },
    where: { id: record.recordId },
  });
  if (
    !current ||
    changedSinceImport(current, record, context) ||
    !unchangedSnapshot(current, record.snapshot, BRAND_FIELDS)
  ) {
    return false;
  }
  const deleted = await db.brand.deleteMany({
    where: { id: record.recordId, updatedAt: current.updatedAt },
  });
  return deleted.count > 0;
}

async function deleteCreatedDevice(
  db: DbClient,
  record: BatchRecordRow,
  context?: SameBatchUndoContext
) {
  await lockUndoRow(db, "devices", record.recordId);
  const current = await db.device.findUnique({
    select: {
      brandId: true,
      category: true,
      model: true,
      updatedAt: true,
    },
    where: { id: record.recordId },
  });
  if (
    !current ||
    changedSinceImport(current, record, context) ||
    !unchangedSnapshot(current, record.snapshot, DEVICE_FIELDS)
  ) {
    return false;
  }
  const deleted = await db.device.deleteMany({
    where: { id: record.recordId, updatedAt: current.updatedAt },
  });
  return deleted.count > 0;
}

async function hasCustomerActivity(db: DbClient, customerId: string) {
  const [
    jobs,
    sales,
    tradeIns,
    supplierLinks,
    purchaseOrders,
    supportTickets,
    businessMessages,
    inboxConversations,
    commercialAgreements,
  ] = await Promise.all([
    db.job.count({ where: { customerId } }),
    db.sale.count({ where: { customerId } }),
    db.tradeIn.count({ where: { customerId } }),
    db.supplier.count({ where: { customerId } }),
    db.purchaseOrder.count({ where: { customerId } }),
    db.supportTicket.count({ where: { customerId } }),
    db.businessMessage.count({ where: { customerId } }),
    db.inboxConversation.count({ where: { customerId } }),
    db.commercialAgreement.count({ where: { customerId } }),
  ]);
  return [
    jobs,
    sales,
    tradeIns,
    supplierLinks,
    purchaseOrders,
    supportTickets,
    businessMessages,
    inboxConversations,
    commercialAgreements,
  ].some((count) => count > 0);
}

async function hasPartActivity(db: DbClient, partId: string) {
  const [
    jobParts,
    saleItems,
    supplierRmas,
    supplierInvoiceLines,
    supplierReferences,
    purchaseOrders,
  ] = await Promise.all([
    db.jobPart.count({ where: { partId } }),
    db.saleItem.count({ where: { partId } }),
    db.supplierRma.count({ where: { partId } }),
    db.supplierInvoiceLine.count({ where: { partId } }),
    db.supplierPartReference.count({ where: { partId } }),
    db.purchaseOrder.count({ where: { partId } }),
  ]);
  return [
    jobParts,
    saleItems,
    supplierRmas,
    supplierInvoiceLines,
    supplierReferences,
    purchaseOrders,
  ].some((count) => count > 0);
}

const CUSTOMER_UNDO_SELECT = {
  id: true,
  address: true,
  email: true,
  name: true,
  notes: true,
  phone: true,
  taxId: true,
  updatedAt: true,
} as const;
const UNDO_BATCH_CHUNK_SIZE = 5000;

function chunkValues<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

async function lockUndoRows(
  db: DbClient,
  table: "customers" | "jobs" | "parts_catalog" | "repair_catalog",
  ids: string[]
): Promise<void> {
  for (const chunk of chunkValues([...ids].sort(), UNDO_BATCH_CHUNK_SIZE)) {
    await db.$queryRawUnsafe(
      `SELECT "id" FROM "${table}" WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR UPDATE`,
      chunk
    );
  }
}

async function lockCatalogUndoRows(
  db: DbClient,
  records: BatchRecordRow[]
): Promise<void> {
  const partIds = [
    ...new Set(
      records
        .filter((record) => record.entity === "part")
        .map((record) => record.recordId)
    ),
  ];
  const repairIds = [
    ...new Set(
      records
        .filter((record) => record.entity === "repair")
        .map((record) => record.recordId)
    ),
  ];
  // Fixed table order plus sorted ids gives concurrent undos one global lock
  // order. Row locks are reacquired later per row; that is harmless in the
  // same transaction and keeps the reversal order unchanged.
  await lockUndoRows(db, "parts_catalog", partIds);
  await lockUndoRows(db, "repair_catalog", repairIds);
}

/** Customer lifecycle operations purge lineage while holding customer locks.
 * Refresh the lineage row only after those customer locks so undo and merge
 * use the same lock order; a merge that committed first is then visible here
 * instead of being overwritten as a generic conflict. */
async function refreshCustomerLineageStates(
  db: DbClient,
  records: BatchRecordRow[]
): Promise<void> {
  const customers = records.filter((record) => record.entity === "customer");
  const ids = [...new Set(customers.map((record) => record.id))];
  const byId = new Map(customers.map((record) => [record.id, record]));
  for (const chunk of chunkValues(ids.sort(), UNDO_BATCH_CHUNK_SIZE)) {
    const rows = (await db.$queryRawUnsafe(
      `SELECT "id", "undoState" FROM "import_batch_records" WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR UPDATE`,
      chunk
    )) as Array<{ id: string; undoState: string | null }>;
    for (const row of rows) {
      const record = byId.get(row.id);
      if (record) {
        record.undoState = row.undoState;
      }
    }
  }
}

interface CustomerActivityModel {
  groupBy: (args: {
    by: ["customerId"];
    where: { customerId: { in: string[] } };
  }) => Promise<Array<{ customerId: string | null }>>;
}

async function customerActivityIds(
  db: DbClient,
  ids: string[]
): Promise<Set<string>> {
  const models = [
    db.job,
    db.sale,
    db.tradeIn,
    db.supplier,
    db.purchaseOrder,
    db.supportTicket,
    db.businessMessage,
    db.inboxConversation,
    db.commercialAgreement,
  ] as unknown as CustomerActivityModel[];
  const active = new Set<string>();
  for (const chunk of chunkValues(ids, UNDO_BATCH_CHUNK_SIZE)) {
    const groups = await Promise.all(
      models.map((model) =>
        model.groupBy({
          by: ["customerId"],
          where: { customerId: { in: chunk } },
        })
      )
    );
    for (const rows of groups) {
      for (const row of rows) {
        if (row.customerId) {
          active.add(row.customerId);
        }
      }
    }
  }
  return active;
}

async function prevalidateCreatedCustomers(
  db: DbClient,
  records: BatchRecordRow[],
  context: SameBatchUndoContext
): Promise<void> {
  const creates = records.filter(
    (record) => record.entity === "customer" && record.action === "create"
  );
  if (creates.length === 0) {
    return;
  }
  const latestWriteByCustomer = new Map<string, Date>();
  for (const record of records) {
    if (record.entity === "customer") {
      const current = latestWriteByCustomer.get(record.recordId);
      if (!current || record.writtenAt > current) {
        latestWriteByCustomer.set(record.recordId, record.writtenAt);
      }
    }
  }
  const ids = [...new Set(creates.map((record) => record.recordId))];
  await lockUndoRows(db, "customers", ids);
  const currentById = new Map<string, { id: string; updatedAt: Date }>();
  for (const chunk of chunkValues(ids, UNDO_BATCH_CHUNK_SIZE)) {
    const rows = await db.customer.findMany({
      select: { id: true, updatedAt: true },
      where: { id: { in: chunk } },
    });
    for (const row of rows) {
      currentById.set(row.id, row);
    }
  }
  for (const record of creates) {
    const current = currentById.get(record.recordId);
    const latestImportWrite =
      latestWriteByCustomer.get(record.recordId) ?? record.writtenAt;
    context.customerCreateExternallyChanged.set(
      record.id,
      !current || current.updatedAt > latestImportWrite
    );
  }
}

function customerCreateUndoBlocked(
  current: Record<string, unknown> | undefined,
  record: BatchRecordRow,
  activeIds: Set<string>
): boolean {
  return (
    !current ||
    record.undoState === CUSTOMER_IMPORT_LINEAGE_PURGED_STATE ||
    changedAfterImport(current, record) ||
    !unchangedSnapshot(current, record.snapshot, CUSTOMER_FIELDS) ||
    activeIds.has(record.recordId)
  );
}

function changedUndoEntry(record: BatchRecordRow) {
  const reason =
    record.undoState === CUSTOMER_IMPORT_LINEAGE_PURGED_STATE
      ? CUSTOMER_IMPORT_LINEAGE_PURGED_STATE
      : undefined;
  return {
    entity: record.entity,
    recordId: record.recordId,
    rowNo: record.rowNo,
    ...(reason ? { reason } : {}),
  };
}

async function undoCreatedCustomersBatch(
  db: DbClient,
  records: BatchRecordRow[],
  result: ImportUndoResult
): Promise<void> {
  const ordered = [...records].reverse();
  const ids = [...new Set(records.map((record) => record.recordId))];
  await lockUndoRows(db, "customers", ids);
  const currentById = new Map<string, Record<string, unknown>>();
  for (const chunk of chunkValues(ids, UNDO_BATCH_CHUNK_SIZE)) {
    const rows = await db.customer.findMany({
      select: CUSTOMER_UNDO_SELECT,
      where: { id: { in: chunk } },
    });
    for (const row of rows as Array<Record<string, unknown> & { id: string }>) {
      currentById.set(row.id, row);
    }
  }
  const activeIds = await customerActivityIds(db, ids);
  const eligibleIds: string[] = [];
  const blocked: BatchRecordRow[] = [];
  for (const record of ordered) {
    const current = currentById.get(record.recordId);
    if (customerCreateUndoBlocked(current, record, activeIds)) {
      blocked.push(record);
    } else {
      eligibleIds.push(record.recordId);
    }
  }
  let deleted = 0;
  for (const chunk of chunkValues(eligibleIds, UNDO_BATCH_CHUNK_SIZE)) {
    const outcome = await db.customer.deleteMany({
      where: { id: { in: chunk } },
    });
    deleted += outcome.count;
  }
  if (deleted !== eligibleIds.length) {
    throw new AppError("CONFLICT");
  }
  result.deleted += deleted;
  for (const record of blocked) {
    result.changed.push(changedUndoEntry(record));
    await markRecord(
      db,
      record.id,
      record.undoState === CUSTOMER_IMPORT_LINEAGE_PURGED_STATE
        ? CUSTOMER_IMPORT_LINEAGE_PURGED_STATE
        : "changed-after-import"
    );
  }
}

async function deleteCreatedCustomer(
  db: DbClient,
  record: BatchRecordRow,
  context?: SameBatchUndoContext
) {
  await lockUndoRow(db, "customers", record.recordId);
  const current = await db.customer.findUnique({
    select: CUSTOMER_UNDO_SELECT,
    where: { id: record.recordId },
  });
  const externallyChanged =
    context?.customerCreateExternallyChanged.get(record.id) ??
    (current ? changedSinceImport(current, record, context) : true);
  if (
    !current ||
    record.undoState === CUSTOMER_IMPORT_LINEAGE_PURGED_STATE ||
    externallyChanged ||
    !unchangedSnapshot(current, record.snapshot, CUSTOMER_FIELDS)
  ) {
    return false;
  }
  if (await hasCustomerActivity(db, record.recordId)) {
    return false;
  }
  const deleted = await db.customer.deleteMany({
    where: { id: record.recordId, updatedAt: current.updatedAt },
  });
  return deleted.count > 0;
}

async function hasPostImportJobActivity(
  db: DbClient,
  jobId: string
): Promise<boolean> {
  const [
    notes,
    photos,
    quotes,
    partsUsed,
    partsWaiting,
    repairs,
    payments,
    referrals,
    returnClaims,
    externalRepairs,
    supplierRmas,
    workshopTasks,
    purchaseOrders,
    intakeRequests,
    inboundReceipts,
    warrantyReturns,
    businessMessageLinks,
  ] = await Promise.all([
    db.jobNote.count({ where: { jobId } }),
    db.jobPhoto.count({ where: { jobId } }),
    db.jobQuote.count({ where: { jobId } }),
    db.jobPart.count({ where: { jobId } }),
    db.jobPartsWaiting.count({ where: { jobId } }),
    db.jobRepair.count({ where: { jobId } }),
    db.payment.count({ where: { jobId } }),
    db.jobReferral.count({ where: { jobId } }),
    db.returnClaim.count({ where: { originalJobId: jobId } }),
    // These links can only exist after the imported job exists; unlike the
    // rows above, none of them is written by the importer itself.
    db.externalRepair.count({ where: { jobId } }),
    db.supplierRma.count({ where: { jobId } }),
    db.workshopTask.count({ where: { jobId } }),
    db.purchaseOrder.count({ where: { jobId } }),
    db.intakeRequest.count({ where: { jobId } }),
    db.botInboundReceipt.count({ where: { jobId } }),
    db.job.count({ where: { warrantyForJobId: jobId } }),
    db.businessMessageLink.count({
      where: { entityId: jobId, entityType: "JOB" },
    }),
  ]);
  return [
    notes,
    photos,
    quotes,
    partsUsed,
    partsWaiting,
    repairs,
    payments,
    referrals,
    returnClaims,
    externalRepairs,
    supplierRmas,
    workshopTasks,
    purchaseOrders,
    intakeRequests,
    inboundReceipts,
    warrantyReturns,
    businessMessageLinks,
  ].some((count) => count > 0);
}

async function deleteCreatedJob(
  db: DbClient,
  record: BatchRecordRow,
  context?: SameBatchUndoContext
) {
  await lockUndoRow(db, "jobs", record.recordId);
  const current = await db.job.findUnique({
    select: {
      customerId: true,
      deviceId: true,
      externalRef: true,
      jobCode: true,
      reportedProblem: true,
      status: true,
      updatedAt: true,
    },
    where: { id: record.recordId },
  });
  if (
    !current ||
    changedSinceImport(current, record, context) ||
    !unchangedSnapshot(current, record.snapshot, JOB_FIELDS)
  ) {
    return false;
  }
  if (await hasPostImportJobActivity(db, record.recordId)) {
    return false;
  }
  const auditRows = await db.auditLog.findMany({
    select: { id: true },
    where: { jobId: record.recordId },
  });
  await db.auditLog.updateMany({
    data: { jobId: null },
    where: { jobId: record.recordId },
  });
  const deleted = await db.job.deleteMany({
    where: { id: record.recordId, updatedAt: current.updatedAt },
  });
  if (deleted.count === 0) {
    if (auditRows.length > 0) {
      await db.auditLog.updateMany({
        data: { jobId: record.recordId },
        where: { id: { in: auditRows.map((row) => row.id) } },
      });
    }
    return false;
  }
  // Audit entries are evidence and stay behind; only their FK is detached,
  // and entries are reattached if the conditional job delete does not win.
  return true;
}

async function deleteCreatedPart(
  db: DbClient,
  record: BatchRecordRow,
  userId: string,
  context?: SameBatchUndoContext
) {
  await lockUndoRow(db, "parts_catalog", record.recordId);
  const current = await db.partsCatalog.findUnique({
    select: {
      category: true,
      code: true,
      costPrice: true,
      defaultPrice: true,
      externalRef: true,
      isActive: true,
      lastLowStockAlertAt: true,
      listedOnline: true,
      name: true,
      reorderLevel: true,
      stockQuantity: true,
      supplier: true,
      supplierId: true,
      updatedAt: true,
    },
    where: { id: record.recordId },
  });
  if (!current) {
    return false;
  }
  // Deleting the part erases every field a later batch may still need to
  // restore, so ownership here is not limited to stock mutations.
  const ownership = recordOwnershipAfter(record, ANY_OWNERSHIP_FIELD, context);
  if (ownership === "undoable") {
    throw new AppError("IMPORT_UNDO_NEWER_FIRST");
  }
  if (
    ownership === "terminal" ||
    changedAfterImport(current, record) ||
    !unchangedSnapshot(current, record.snapshot, PART_FIELDS)
  ) {
    return false;
  }
  if (await hasPartActivity(db, record.recordId)) {
    return false;
  }
  // A part created by this batch did not exist before it: every non-import
  // ledger row on it is necessarily later use, regardless of transaction
  // start timestamps.
  const laterMovement = await db.stockMovement.count({
    where: {
      OR: [
        { source: null },
        { source: { notIn: [IMPORT_STOCK_SOURCE, IMPORT_UNDO_STOCK_SOURCE] } },
      ],
      partId: record.recordId,
    },
  });
  if (laterMovement > 0) {
    return false;
  }
  const deleted = await db.partsCatalog.deleteMany({
    where: { id: record.recordId, updatedAt: current.updatedAt },
  });
  if (deleted.count === 0) {
    return false;
  }
  await updateExternalRefOwnership(
    db,
    context,
    record.recordId,
    current.externalRef,
    null
  );
  if (current.stockQuantity !== 0) {
    // The part row is gone, so the inverse ledger entry intentionally keeps
    // the immutable name snapshot instead of a partId that SetNull would clear.
    await db.stockMovement.create({
      data: {
        balanceAfter: 0,
        createdById: userId,
        note: "import undo",
        source: IMPORT_UNDO_STOCK_SOURCE,
        partId: null,
        ...stockMovementIdentity({ ...current, id: record.recordId }),
        quantity: -current.stockQuantity,
        type: "ADJUSTMENT",
      },
    });
  }
  return true;
}

async function deleteCreatedRepair(
  db: DbClient,
  record: BatchRecordRow,
  context?: SameBatchUndoContext
) {
  await lockUndoRow(db, "repair_catalog", record.recordId);
  const current = await db.repairCatalog.findUnique({
    select: {
      category: true,
      code: true,
      defaultPrice: true,
      isActive: true,
      name: true,
      warrantyDays: true,
      updatedAt: true,
    },
    where: { id: record.recordId },
  });
  if (!current) {
    return false;
  }
  const ownership = recordOwnershipAfter(record, ANY_OWNERSHIP_FIELD, context);
  if (ownership === "undoable") {
    throw new AppError("IMPORT_UNDO_NEWER_FIRST");
  }
  if (
    ownership === "terminal" ||
    changedAfterImport(current, record) ||
    !unchangedSnapshot(current, record.snapshot, REPAIR_FIELDS)
  ) {
    return false;
  }
  const usedInJobs = await db.jobRepair.count({
    where: { repairId: record.recordId },
  });
  if (usedInJobs > 0) {
    return false;
  }
  const deleted = await db.repairCatalog.deleteMany({
    where: { id: record.recordId, updatedAt: current.updatedAt },
  });
  return deleted.count > 0;
}

async function deleteCreated(
  db: DbClient,
  entity: UndoEntity,
  record: BatchRecordRow,
  userId: string,
  context?: SameBatchUndoContext
): Promise<boolean> {
  if (entity === "brand") {
    return await deleteCreatedBrand(db, record, context);
  }
  if (entity === "customer") {
    return await deleteCreatedCustomer(db, record, context);
  }
  if (entity === "device") {
    return await deleteCreatedDevice(db, record, context);
  }
  if (entity === "job") {
    return await deleteCreatedJob(db, record, context);
  }
  if (entity === "part") {
    return await deleteCreatedPart(db, record, userId, context);
  }
  if (entity === "repair") {
    return await deleteCreatedRepair(db, record, context);
  }
  return false;
}

function isUndoEntity(entity: string): entity is UndoEntity {
  return ["brand", "customer", "device", "job", "part", "repair"].includes(
    entity
  );
}

type UndoRecordOutcome =
  | "changed"
  | "changed-partial"
  | "changed-stock-restored"
  | "deleted"
  | "restored"
  | "skipped";

function retainSameBatchOwnership(
  context: SameBatchUndoContext | undefined,
  record: BatchRecordRow,
  releasedFields: Set<string> | undefined
): void {
  if (
    !context?.sameBatchOwnership ||
    record.action !== "update" ||
    !sameBatchOwnershipEntity(record.entity)
  ) {
    return;
  }
  const retained = lineageOwnershipFields(record).filter(
    (field) => !releasedFields?.has(field)
  );
  if (retained.length === 0) {
    return;
  }
  for (const field of new Set(retained)) {
    const key = ownershipKey(record.entity, record.recordId, field);
    context.sameBatchOwnership.set(
      key,
      (context.sameBatchOwnership.get(key) ?? 0) + 1
    );
  }
  const anyKey = ownershipKey(
    record.entity,
    record.recordId,
    ANY_OWNERSHIP_FIELD
  );
  context.sameBatchOwnership.set(
    anyKey,
    (context.sameBatchOwnership.get(anyKey) ?? 0) + 1
  );
}

async function persistReleasedMutationFields(
  db: DbClient,
  record: BatchRecordRow,
  releasedFields: Set<string> | undefined
): Promise<void> {
  if (
    !(catalogUndoEntity(record.entity) && releasedFields) ||
    releasedFields.size === 0
  ) {
    return;
  }
  const original = record.mutationFields ?? [];
  await db.importBatchRecord.update({
    data: {
      mutationFields: original.filter((field) => !releasedFields.has(field)),
    },
    where: { id: record.id },
  });
}

async function undoOneRecord(
  db: DbClient,
  record: BatchRecordRow,
  userId: string,
  context?: SameBatchUndoContext
): Promise<UndoRecordOutcome> {
  if (!isUndoEntity(record.entity)) {
    return "skipped";
  }
  if (record.undoState === CUSTOMER_IMPORT_LINEAGE_PURGED_STATE) {
    return "changed";
  }
  if (record.action === "create") {
    const deleted = await deleteCreated(
      db,
      record.entity,
      record,
      userId,
      context
    );
    if (!deleted) {
      return "changed";
    }
    await markRecord(db, record.id, "undone");
    return "deleted";
  }
  const restoration = await restoreUpdated(
    db,
    record.entity,
    record,
    userId,
    context
  );
  await persistReleasedMutationFields(db, record, restoration.releasedFields);
  if (restoration.blocked) {
    retainSameBatchOwnership(context, record, restoration.releasedFields);
    if (restoration.stockReleased) {
      return "changed-stock-restored";
    }
    return restoration.restored ? "changed-partial" : "changed";
  }
  await markRecord(db, record.id, "undone");
  return "restored";
}

async function finalizeUndoBatch(
  db: DbClient,
  batch: { entity: string; id: string },
  result: ImportUndoResult,
  userId: string
): Promise<void> {
  // Terminal undo results no longer need reversible payloads. Keep the audit
  // counts and row outcome, but clear copied customer/catalog free-text data.
  await db.importBatchRecord.updateMany({
    data: {
      mutationValues: Prisma.DbNull,
      previousValues: Prisma.DbNull,
      snapshot: Prisma.DbNull,
    },
    where: { batchId: batch.id },
  });
  await db.importBatch.update({
    data: {
      status: result.status,
      undoneAt: new Date(),
      undoneById: userId,
      undoResult: {
        changed: result.changed,
        deleted: result.deleted,
        partiallyRestored: result.partiallyRestored,
        restored: result.restored,
        status: result.status,
      } as Prisma.InputJsonValue,
    },
    where: { id: batch.id },
  });
  await createAuditLog(db, {
    action: AuditAction.DATA_IMPORT_UNDONE,
    jobId: null,
    metadata: {
      batchId: batch.id,
      changed: result.changed.length,
      deleted: result.deleted,
      entity: batch.entity,
      partiallyRestored: result.partiallyRestored,
      restored: result.restored,
    },
    userId,
  });
}

function storedUndoResult(
  value: unknown,
  batchId: string,
  status: "UNDONE" | "PARTIALLY_UNDONE"
): ImportUndoResult {
  const stored = asObject(value);
  const changed = Array.isArray(stored.changed)
    ? stored.changed.flatMap((row) => {
        const item = asObject(row);
        return typeof item.entity === "string" &&
          typeof item.recordId === "string" &&
          typeof item.rowNo === "number"
          ? [
              {
                entity: item.entity,
                recordId: item.recordId,
                rowNo: item.rowNo,
                ...(typeof item.reason === "string"
                  ? { reason: item.reason }
                  : {}),
              },
            ]
          : [];
      })
    : [];
  return {
    batchId,
    changed,
    deleted: Number(stored.deleted ?? 0),
    partiallyRestored: Number(stored.partiallyRestored ?? 0),
    restored: Number(stored.restored ?? 0),
    status,
  };
}

function countUpdatesByRecord(records: BatchRecordRow[]): Map<string, number> {
  const totalUpdates = new Map<string, number>();
  for (const record of records) {
    if (record.action === "update") {
      const key = lineageKey(record.entity, record.recordId);
      totalUpdates.set(key, (totalUpdates.get(key) ?? 0) + 1);
    }
  }
  return totalUpdates;
}

function markProvenanceRowUndone(
  record: BatchRecordRow,
  context: SameBatchUndoContext
): void {
  if (!catalogUndoEntity(record.entity)) {
    return;
  }
  const row = context.catalogProvenance?.byId.get(record.id);
  if (row) {
    row.undoState = "undone";
  }
}

function countSuccessfulReversal(
  record: BatchRecordRow,
  outcome: UndoRecordOutcome,
  context: SameBatchUndoContext
): void {
  if (
    (outcome === "deleted" || outcome === "restored") &&
    record.action === "update"
  ) {
    const key = lineageKey(record.entity, record.recordId);
    context.reversedUpdates.set(
      key,
      (context.reversedUpdates.get(key) ?? 0) + 1
    );
    if (outcome === "restored") {
      markProvenanceRowUndone(record, context);
    }
  }
}

function undoStateForOutcome(outcome: UndoRecordOutcome): string {
  if (outcome === "changed-stock-restored") {
    return "stock-restored";
  }
  if (outcome === "changed-partial") {
    return "partially-restored";
  }
  return "changed-after-import";
}

async function applyUndoOutcome(
  db: DbClient,
  result: ImportUndoResult,
  record: BatchRecordRow,
  outcome: UndoRecordOutcome,
  context: SameBatchUndoContext
): Promise<void> {
  if (outcome === "deleted") {
    result.deleted += 1;
  } else if (outcome === "restored") {
    result.restored += 1;
  }
  countSuccessfulReversal(record, outcome, context);
  if (
    outcome !== "changed" &&
    outcome !== "changed-partial" &&
    outcome !== "changed-stock-restored"
  ) {
    return;
  }
  result.changed.push(changedUndoEntry(record));
  if (outcome === "changed-partial" || outcome === "changed-stock-restored") {
    result.partiallyRestored += 1;
  }
  await markRecord(
    db,
    record.id,
    record.undoState === CUSTOMER_IMPORT_LINEAGE_PURGED_STATE
      ? CUSTOMER_IMPORT_LINEAGE_PURGED_STATE
      : undoStateForOutcome(outcome)
  );
}

function isUndoPolicyError(error: unknown): boolean {
  const candidate = error as { code?: unknown; meta?: { code?: unknown } };
  return (
    candidate.code === "P2003" ||
    candidate.code === "P2014" ||
    candidate.code === "P2025" ||
    candidate.meta?.code === "23503"
  );
}

function partRecordTouchesExternalRef(record: BatchRecordRow): boolean {
  if (record.entity !== "part") {
    return false;
  }
  const mutation = asObject(record.mutationValues);
  const previous = asObject(record.previousValues);
  const snapshot = asObject(record.snapshot);
  return (
    typeof mutation.externalRef === "string" ||
    typeof previous.externalRef === "string" ||
    (record.action === "create" && typeof snapshot.externalRef === "string")
  );
}

async function markCatalogSyncDirty(
  db: DbClient,
  context: SameBatchUndoContext
): Promise<void> {
  if (!(context.storeDirty || context.pricesDirty)) {
    return;
  }
  try {
    await db.shopSettings.update({
      data: {
        ...(context.pricesDirty ? { pricesDirty: true } : {}),
        ...(context.storeDirty ? { storeDirty: true } : {}),
      },
      where: { id: "default" },
    });
  } catch {
    // Catalog sync is best-effort here, as in the ordinary catalog services.
  }
}

async function prepareCustomerUndoLineage(
  db: DbClient,
  records: BatchRecordRow[]
): Promise<void> {
  const customerIds = [
    ...new Set(
      records
        .filter((record) => record.entity === "customer")
        .map((record) => record.recordId)
    ),
  ];
  if (customerIds.length === 0) {
    return;
  }
  await lockUndoRows(db, "customers", customerIds);
  await refreshCustomerLineageStates(db, records);
}

function assertImportUndoNotExpired(createdAt: Date): void {
  if (importUndoExpired(createdAt)) {
    throw new AppError("IMPORT_UNDO_EXPIRED");
  }
}

async function lockImportBatchLineageRows(
  db: DbClient,
  batchId: string
): Promise<void> {
  await db.$queryRawUnsafe(
    `SELECT "id" FROM "import_batch_records" WHERE "batchId" = $1 ORDER BY "id" FOR UPDATE`,
    batchId
  );
}

async function undoBatchRecords(
  db: DbClient,
  records: BatchRecordRow[],
  result: ImportUndoResult,
  userId: string
): Promise<void> {
  await prepareCustomerUndoLineage(db, records);
  if (
    records.length > 0 &&
    records.every(
      (record) => record.entity === "customer" && record.action === "create"
    )
  ) {
    await undoCreatedCustomersBatch(db, records, result);
    return;
  }
  const touchesExternalRefs = records.some(partRecordTouchesExternalRef);
  if (touchesExternalRefs) {
    // A row lock cannot protect an unclaimed reference (or its normalized
    // variants). Take the table lock before locking any individual parts.
    await db.$executeRaw`LOCK TABLE "parts_catalog" IN EXCLUSIVE MODE`;
  }
  await lockCatalogUndoRows(db, records);
  const catalogOwnership = await loadCatalogOwnershipIndex(db, records);
  const catalogProvenance = await loadCatalogProvenanceIndex(db, records);
  const context: SameBatchUndoContext = {
    catalogOwnership,
    catalogProvenance,
    customerCreateExternallyChanged: new Map<string, boolean>(),
    sameBatchOwnership: new Map<string, number>(),
    nonImportMovementCounts: new Map<string, number>(),
    reversedUpdates: new Map<string, number>(),
    totalUpdates: countUpdatesByRecord(records),
  };
  if (touchesExternalRefs) {
    await externalRefOwners(db, context);
  }
  await prevalidateCreatedCustomers(db, records, context);
  const undoOrderedRecords = [...records].sort((a, b) =>
    compareBigints(recordWriteOrder(b), recordWriteOrder(a))
  );
  for (const record of undoOrderedRecords) {
    let outcome: UndoRecordOutcome;
    let externalRefJournal: ExternalRefOwnershipJournalEntry[] | undefined;
    try {
      const rowContext: SameBatchUndoContext = {
        ...context,
        externalRefJournal: [],
        stagedNonImportMovementCounts: new Map<string, number>(),
      };
      externalRefJournal = rowContext.externalRefJournal;
      outcome = await withImportRowSavepoint(db, record.sequence, () =>
        undoOneRecord(db, record, userId, rowContext)
      );
      for (const [partId, count] of rowContext.stagedNonImportMovementCounts ??
        []) {
        context.nonImportMovementCounts.set(partId, count);
      }
    } catch (error) {
      rollbackExternalRefOwnership(
        context.externalRefOwners,
        externalRefJournal
      );
      if (!isUndoPolicyError(error)) {
        throw error;
      }
      retainSameBatchOwnership(context, record, undefined);
      outcome = "changed";
    }
    if (
      outcome !== "changed" &&
      outcome !== "skipped" &&
      (record.entity === "part" || record.entity === "repair")
    ) {
      context.pricesDirty = true;
      context.storeDirty ||= record.entity === "part";
    }
    await applyUndoOutcome(db, result, record, outcome, context);
  }
  await markCatalogSyncDirty(db, context);
}

/** Reverses one completed batch in reverse write order. Rows changed after
 * the import are listed and left untouched; stock corrections are inverse
 * ADJUSTMENT movements, never ledger deletion. */
export async function undoImportBatch(
  db: DbClient,
  batchId: string,
  userId: string
): Promise<ImportUndoResult> {
  return await db.$transaction(
    async (tx) => {
      const txDb = tx as unknown as DbClient;
      const batch = await txDb.importBatch.findUnique({
        select: {
          createdAt: true,
          entity: true,
          id: true,
          records: {
            select: {
              entity: true,
              recordId: true,
            },
          },
          status: true,
          undoResult: true,
        },
        where: { id: batchId },
      });
      if (!batch) {
        throw new AppError("NOT_FOUND");
      }
      if (batch.status === "RUNNING") {
        throw new AppError("CONFLICT");
      }
      if (batch.status === "UNDONE" || batch.status === "PARTIALLY_UNDONE") {
        return storedUndoResult(batch.undoResult, batchId, batch.status);
      }
      assertImportUndoNotExpired(batch.createdAt);
      const claimed = await txDb.importBatch.updateMany({
        data: { status: "RUNNING" },
        where: { id: batchId, status: { in: ["COMPLETED", "FAILED"] } },
      });
      if (claimed.count === 0) {
        const current = await txDb.importBatch.findUnique({
          select: { status: true, undoResult: true },
          where: { id: batchId },
        });
        if (
          current?.status === "UNDONE" ||
          current?.status === "PARTIALLY_UNDONE"
        ) {
          return storedUndoResult(current.undoResult, batchId, current.status);
        }
        throw new AppError("CONFLICT");
      }
      // Customer lifecycle operations lock the customer row before purging
      // lineage. Read only non-personal ids above, then use the same order
      // here; locking the batch lineage first would invert it and could
      // deadlock with a merge of one of these customers.
      const jobIds = [
        ...new Set(
          batch.records
            .filter((record) => record.entity === "job")
            .map((record) => record.recordId)
        ),
      ];
      const customerIds = [
        ...new Set(
          batch.records
            .filter((record) => record.entity === "customer")
            .map((record) => record.recordId)
        ),
      ];
      // Merges re-link jobs before locking the customer; keep that table
      // order here too, or an undo touching both rows can invert it.
      await lockUndoRows(txDb, "jobs", jobIds);
      await lockUndoRows(txDb, "customers", customerIds);
      await lockImportBatchLineageRows(txDb, batchId);
      assertImportUndoNotExpired(batch.createdAt);
      const lineageBatch = await txDb.importBatch.findUnique({
        include: {
          records: { orderBy: { sequence: "asc" } },
        },
        where: { id: batchId },
      });
      if (!lineageBatch) {
        throw new AppError("NOT_FOUND");
      }
      const result: ImportUndoResult = {
        batchId,
        changed: [],
        deleted: 0,
        partiallyRestored: 0,
        restored: 0,
        status: "UNDONE",
      };
      await undoBatchRecords(
        txDb,
        lineageBatch.records as BatchRecordRow[],
        result,
        userId
      );
      result.status = result.changed.length > 0 ? "PARTIALLY_UNDONE" : "UNDONE";
      await finalizeUndoBatch(txDb, batch, result, userId);
      return result;
    },
    { isolationLevel: "ReadCommitted", timeout: 120_000 }
  );
}
