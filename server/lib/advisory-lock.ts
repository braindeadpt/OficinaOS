import type { PrismaClient } from "@generated/client";

/**
 * PostgreSQL session-level advisory locks for multi-instance schedulers.
 *
 * Uses `pg_try_advisory_lock` so a second instance skips cleanly instead of
 * blocking. Falls back to "acquired" when the DB cannot run advisory locks
 * (unit-test mocks / non-Postgres), so single-process runs keep working.
 */

type LockClient = Pick<PrismaClient, "$queryRaw" | "$executeRaw">;

export type AdvisoryLockResult<T> =
  | { acquired: false; result?: undefined }
  | { acquired: true; result: T };

/** Stable int4 keys for periodic jobs — keep them unique across the app. */
export const AdvisoryLockKey = {
  TASK_RECONCILE: 74_260_101,
  NOTIFICATION_OUTBOX: 74_260_102,
  OVERDUE_ALERTS: 74_260_103,
  PICKUP_REMINDERS: 74_260_104,
  TRADE_IN_DOC_RECONCILE: 74_260_105,
  CLEANUP: 74_260_106,
} as const;

export type AdvisoryLockKeyId =
  (typeof AdvisoryLockKey)[keyof typeof AdvisoryLockKey];

async function tryAcquire(
  prisma: LockClient,
  key: number
): Promise<"acquired" | "busy" | "unavailable"> {
  try {
    const rows = await prisma.$queryRaw<Array<{ locked: boolean }>>`
      SELECT pg_try_advisory_lock(${key}) AS locked
    `;
    const locked = rows[0]?.locked;
    // Non-boolean rows (unit-test mocks that reuse $queryRaw for other SQL)
    // fall through to single-process mode instead of spuriously skipping work.
    if (typeof locked !== "boolean") {
      return "unavailable";
    }
    return locked ? "acquired" : "busy";
  } catch {
    // Mocks / SQLite / missing function — proceed without cross-instance mutex.
    return "unavailable";
  }
}

async function release(prisma: LockClient, key: number): Promise<void> {
  try {
    await prisma.$executeRaw`SELECT pg_advisory_unlock(${key})`;
  } catch {
    // Best-effort; session end also drops session locks.
  }
}

/**
 * Run `fn` only if this process acquires the named advisory lock.
 * Returns `{ acquired: false }` when another instance holds it.
 */
export async function withAdvisoryLock<T>(
  prisma: LockClient,
  key: number,
  fn: () => Promise<T>
): Promise<AdvisoryLockResult<T>> {
  const state = await tryAcquire(prisma, key);
  if (state === "busy") {
    return { acquired: false };
  }
  if (state === "unavailable") {
    return { acquired: true, result: await fn() };
  }
  try {
    return { acquired: true, result: await fn() };
  } finally {
    await release(prisma, key);
  }
}
