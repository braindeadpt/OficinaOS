import { AuditAction, Prisma } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import type { DbClient } from "../repositories/types.js";
import { createAuditLog } from "./audit.service.js";
import { normalizedExternalRef } from "./import-catalog.service.js";
import {
  CUSTOMER_IMPORT_LINEAGE_FIELDS,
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
  mutationValues: unknown;
  previousValues: unknown;
  recordId: string;
  rowNo: number;
  sequence: number;
  snapshot: unknown;
  stockMutation?: boolean;
  undoState: string | null;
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

interface LaterImportedPartMutation {
  batchCreatedAt: Date;
  batchId: string;
  batchStatus: string;
  mutationFields: string[];
  stockMutation: boolean;
  undoState: string | null;
}

function ownerMutationFields(owner: LaterImportedPartMutation): string[] {
  return owner.mutationFields;
}

function ownerHasUnreversedOwnership(
  owner: LaterImportedPartMutation
): boolean {
  return (
    ownerTouchesField(owner, "stockQuantity") ||
    ownerMutationFields(owner).some((field) => field !== "stockQuantity")
  );
}

function ownerTouchesField(
  owner: LaterImportedPartMutation,
  field: string
): boolean {
  if (field === "stockQuantity") {
    return owner.stockMutation && owner.undoState !== "stock-restored";
  }
  return ownerMutationFields(owner).includes(field);
}

async function laterImportedPartMutations(
  db: DbClient,
  record: BatchRecordRow
): Promise<LaterImportedPartMutation[]> {
  const candidates = await db.importBatchRecord.findMany({
    select: {
      batch: { select: { createdAt: true, status: true } },
      batchId: true,
      id: true,
      mutationFields: true,
      sequence: true,
      stockMutation: true,
      undoState: true,
      writtenAt: true,
    },
    where: {
      action: "update",
      entity: "part",
      id: { not: record.id },
      recordId: record.recordId,
      AND: [
        {
          OR: [{ undoState: null }, { undoState: { notIn: ["undone"] } }],
        },
        {
          OR: [
            { writtenAt: { gt: record.writtenAt } },
            {
              writtenAt: record.writtenAt,
              OR: [
                { batchId: { not: record.batchId } },
                {
                  batchId: record.batchId,
                  sequence: { gt: record.sequence },
                },
              ],
            },
          ],
        },
      ],
    },
  });
  return (
    candidates as Array<
      Pick<
        BatchRecordRow,
        | "batchId"
        | "id"
        | "sequence"
        | "stockMutation"
        | "undoState"
        | "writtenAt"
      > & {
        batch: { createdAt: Date; status: string };
        mutationFields: string[] | null;
      }
    >
  ).map((candidate) => ({
    batchCreatedAt: candidate.batch.createdAt,
    batchId: candidate.batchId,
    batchStatus: candidate.batch.status,
    mutationFields: candidate.mutationFields ?? [],
    stockMutation: candidate.stockMutation ?? false,
    undoState: candidate.undoState ?? null,
  }));
}

function isUndoableLaterOwner(
  owner: LaterImportedPartMutation,
  record: BatchRecordRow
): boolean {
  return (
    owner.batchId !== record.batchId &&
    owner.batchStatus !== "PARTIALLY_UNDONE" &&
    owner.batchStatus !== "UNDONE" &&
    !importUndoExpired(owner.batchCreatedAt)
  );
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
  record: BatchRecordRow
): Promise<RestoreOutcome> {
  await lockUndoRow(db, "customers", record.recordId);
  await refreshCustomerLineageStates(db, [record]);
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
    const currentValue = (current as Record<string, unknown>)[field];
    if (sameFieldScalar(field, currentValue, mutation[field])) {
      const result = await db.customer.updateMany({
        data: { [field]: previous[field] },
        where: { id: record.recordId, [field]: mutation[field] },
      });
      outcome.restored ||= result.count > 0;
      outcome.blocked ||= result.count === 0;
    } else if (!sameFieldScalar(field, currentValue, previous[field])) {
      outcome.blocked = true;
    }
  }
  return outcome;
}

async function restoreUpdatedRepair(
  db: DbClient,
  record: BatchRecordRow
): Promise<RestoreOutcome> {
  const current = await db.repairCatalog.findUnique({
    select: {
      category: true,
      defaultPrice: true,
      isActive: true,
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
  for (const field of Object.keys(previous)) {
    if (!(field in mutation)) {
      continue;
    }
    const currentValue = (current as Record<string, unknown>)[field];
    if (sameFieldScalar(field, currentValue, mutation[field])) {
      const result = await db.repairCatalog.updateMany({
        data: { [field]: previous[field] },
        where: { id: record.recordId, [field]: mutation[field] },
      });
      outcome.restored ||= result.count > 0;
      outcome.blocked ||= result.count === 0;
    } else if (!sameFieldScalar(field, currentValue, previous[field])) {
      outcome.blocked = true;
    }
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
  laterMutations: LaterImportedPartMutation[],
  field: string,
  context?: SameBatchUndoContext
): Promise<void> {
  const fieldOwners = laterMutations.filter((owner) =>
    ownerTouchesField(owner, field)
  );
  if (fieldOwners.some((owner) => isUndoableLaterOwner(owner, record))) {
    throw new AppError("IMPORT_UNDO_NEWER_FIRST");
  }
  if (fieldOwners.length > 0) {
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
    data: { [field]: previous[field] },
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
  laterMutations: LaterImportedPartMutation[],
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
      laterMutations,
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
  laterImports: LaterImportedPartMutation[],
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
  if (laterImports.some((owner) => isUndoableLaterOwner(owner, record))) {
    throw new AppError("IMPORT_UNDO_NEWER_FIRST");
  }
  if (unexpectedNonImportMovement || laterImports.length > 0) {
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
  const typedCurrent = current as CurrentPartForUndo;
  // Ownership is field-scoped: a later batch that only changed the name does
  // not block a price reversal, but any later owner of the price does. Terminal
  // or expired owners keep protecting only this row instead of aborting the
  // rest of the batch.
  const laterMutations = await laterImportedPartMutations(db, record);
  const touchedFields = Object.keys(mutation);
  const hasUndoableRelevantOwner = laterMutations.some(
    (owner) =>
      isUndoableLaterOwner(owner, record) &&
      touchedFields.some((field) => ownerTouchesField(owner, field))
  );
  if (hasUndoableRelevantOwner) {
    throw new AppError("IMPORT_UNDO_NEWER_FIRST");
  }
  const laterStockImports = laterMutations.filter((owner) =>
    ownerTouchesField(owner, "stockQuantity")
  );
  await restorePartStock(
    db,
    record,
    typedCurrent,
    previous,
    mutation,
    userId,
    outcome,
    laterStockImports,
    context
  );
  await restorePartScalarFields(
    db,
    record,
    typedCurrent,
    previous,
    mutation,
    outcome,
    laterMutations,
    context
  );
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
    return await restoreUpdatedCustomer(db, record);
  }
  if (entity === "part") {
    return await restoreUpdatedPart(db, record, userId, context);
  }
  if (entity === "repair") {
    return await restoreUpdatedRepair(db, record);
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
  customerCreateExternallyChanged: Map<string, boolean>;
  externalRefJournal?: ExternalRefOwnershipJournalEntry[];
  externalRefOwners?: Map<string, Set<string>>;
  nonImportMovementCounts: Map<string, number>;
  pricesDirty?: boolean;
  reversedUpdates: Map<string, number>;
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
  table: "customers",
  ids: string[]
): Promise<void> {
  for (const chunk of chunkValues([...ids].sort(), UNDO_BATCH_CHUNK_SIZE)) {
    await db.$queryRawUnsafe(
      `SELECT "id" FROM "${table}" WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR UPDATE`,
      chunk
    );
  }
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
  await refreshCustomerLineageStates(db, records);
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
  await refreshCustomerLineageStates(db, [record]);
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
  const laterImports = (await laterImportedPartMutations(db, record)).filter(
    ownerHasUnreversedOwnership
  );
  if (laterImports.some((owner) => isUndoableLaterOwner(owner, record))) {
    throw new AppError("IMPORT_UNDO_NEWER_FIRST");
  }
  if (
    laterImports.length > 0 ||
    changedSinceImport(current, record, context) ||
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
  if (
    !current ||
    changedSinceImport(current, record, context) ||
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

async function persistReleasedMutationFields(
  db: DbClient,
  record: BatchRecordRow,
  releasedFields: Set<string> | undefined
): Promise<void> {
  if (
    record.entity !== "part" ||
    !releasedFields ||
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

async function undoBatchRecords(
  db: DbClient,
  records: BatchRecordRow[],
  result: ImportUndoResult,
  userId: string
): Promise<void> {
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
  const context: SameBatchUndoContext = {
    customerCreateExternallyChanged: new Map<string, boolean>(),
    nonImportMovementCounts: new Map<string, number>(),
    reversedUpdates: new Map<string, number>(),
    totalUpdates: countUpdatesByRecord(records),
  };
  if (touchesExternalRefs) {
    await externalRefOwners(db, context);
  }
  await prevalidateCreatedCustomers(db, records, context);
  for (const record of [...records].reverse()) {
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
        include: {
          records: { orderBy: { sequence: "asc" } },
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
      if (importUndoExpired(batch.createdAt)) {
        throw new AppError("IMPORT_UNDO_EXPIRED");
      }
      const claimed = await txDb.importBatch.updateMany({
        data: { status: "RUNNING" },
        where: { id: batchId, status: { in: ["COMPLETED", "FAILED"] } },
      });
      if (claimed.count === 0) {
        throw new AppError("CONFLICT");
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
        batch.records as BatchRecordRow[],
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
