import type { DbClient } from "../repositories/types.js";

export function isImportTransactionConflict(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const err = error as { code?: unknown; meta?: { code?: unknown } };
  return (
    err.code === "P2034" ||
    err.meta?.code === "40001" ||
    err.meta?.code === "40P01"
  );
}

/**
 * PostgreSQL aborts the whole transaction after any row error. A savepoint
 * before the row lets an outer batch transaction roll back only that row.
 */
export async function withImportRowSavepoint<T>(
  db: DbClient,
  rowNo: number,
  write: () => Promise<T>
): Promise<T> {
  if (!Number.isInteger(rowNo) || rowNo < 0) {
    throw new Error("invalid_import_savepoint_row");
  }
  const savepoint = `import_row_${rowNo}`;
  await db.$executeRawUnsafe(`SAVEPOINT ${savepoint}`);
  try {
    const result = await write();
    await db.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepoint}`);
    return result;
  } catch (error) {
    await db.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    await db.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepoint}`);
    throw error;
  }
}
