import { Prisma } from "@generated/client";
import type { DbClient } from "../repositories/types.js";

export const IMPORT_UNDO_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export const CUSTOMER_IMPORT_LINEAGE_PURGED_STATE = "customer-lineage-purged";
export const IMPORT_LINEAGE_EXPIRED_STATE = "import-lineage-expired";

export function importUndoExpired(createdAt: Date, now = new Date()): boolean {
  return (
    now.getTime() - createdAt.getTime() >= IMPORT_UNDO_RETENTION_DAYS * DAY_MS
  );
}

function clearLineagePayloads() {
  return {
    mutationValues: Prisma.DbNull,
    previousValues: Prisma.DbNull,
    snapshot: Prisma.DbNull,
  };
}

/** Single privacy hook for customer lifecycle operations. Any future delete or
 * anonymization path must call this before/with the customer write so the
 * importer never keeps a second copy of that customer's personal data. */
export async function purgeCustomerImportLineage(
  db: Pick<DbClient, "importBatchRecord">,
  customerId: string
): Promise<number> {
  const result = await db.importBatchRecord.updateMany({
    data: {
      ...clearLineagePayloads(),
      undoState: CUSTOMER_IMPORT_LINEAGE_PURGED_STATE,
    },
    where: {
      entity: "customer",
      recordId: customerId,
      undoState: null,
    },
  });
  return result.count;
}

/** Periodic retention sweep. Once the undo window has closed, lineage rows keep
 * only ids/row outcomes and batch counts; copied field values are erased. */
export async function cleanupExpiredImportLineage(
  db: Pick<DbClient, "importBatchRecord">,
  now = new Date()
): Promise<number> {
  const cutoff = new Date(now.getTime() - IMPORT_UNDO_RETENTION_DAYS * DAY_MS);
  const result = await db.importBatchRecord.updateMany({
    data: {
      ...clearLineagePayloads(),
      undoState: IMPORT_LINEAGE_EXPIRED_STATE,
    },
    where: {
      batch: {
        createdAt: { lt: cutoff },
        status: { in: ["COMPLETED", "FAILED"] },
      },
      undoState: null,
    },
  });
  return result.count;
}
