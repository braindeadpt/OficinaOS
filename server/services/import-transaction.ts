import { AppError } from "@shared/errors/app-error.js";
import type { DbClient } from "../repositories/types.js";

export function isImportTransactionConflict(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const err = error as { code?: unknown; meta?: { code?: unknown } };
  return (
    err.code === "P2002" ||
    err.code === "P2034" ||
    err.meta?.code === "23505" ||
    err.meta?.code === "40001" ||
    err.meta?.code === "40P01"
  );
}

export function rethrowImportWriteFailure(
  error: unknown,
  inOuterTransaction: boolean,
  rowNo: number
): void {
  if (inOuterTransaction) {
    // A failed row can change how later rows resolve duplicates. Inside a
    // reviewed batch there is no safe way to continue from the same snapshot,
    // so abort the transaction instead of writing decisions the owner did not
    // review. Transaction conflicts are retryable as-is; other write failures
    // need the row number so the shop can correct the cause before a new preview.
    if (isImportTransactionConflict(error)) {
      throw new AppError("IMPORT_PREVIEW_STALE");
    }
    throw new AppError("IMPORT_WRITE_FAILED", { row: rowNo });
  }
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
