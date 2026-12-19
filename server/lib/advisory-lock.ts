import type { PrismaClient } from "@generated/client";
import { logger } from "../utils/logger.js";

/**
 * PostgreSQL session-level advisory locks for multi-instance schedulers.
 *
 * Uses `pg_try_advisory_lock` so a second instance skips cleanly instead of
 * blocking. The only fail-open path is when `$queryRaw` is missing (unit-test
 * mocks). Real PostgreSQL errors fail closed so duplicate scheduler runs
 * never proceed without a lock.
 */

interface LockClient {
  $executeRaw?: PrismaClient["$executeRaw"];
  $queryRaw?: PrismaClient["$queryRaw"];
}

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
): Promise<"acquired" | "busy" | "unsupported" | "error"> {
  if (typeof prisma.$queryRaw !== "function") {
    // Unit-test mocks without raw SQL — single-process mode is fine.
    return "unsupported";
  }
  try {
    const rows = await prisma.$queryRaw<Array<{ locked: boolean }>>`
      SELECT pg_try_advisory_lock(${key}) AS locked
    `;
    const locked = rows[0]?.locked;
    if (typeof locked !== "boolean") {
      // Unexpected shape from a live client — treat as lock failure.
      logger.error(
        { key, row: rows[0] },
        "advisory lock: unexpected pg_try_advisory_lock result"
      );
      return "error";
    }
    return locked ? "acquired" : "busy";
  } catch (err) {
    // Real connection/query failures must fail closed (no duplicate work).
    logger.error({ err, key }, "advisory lock acquire failed");
    return "error";
  }
}

async function release(prisma: LockClient, key: number): Promise<void> {
  if (typeof prisma.$executeRaw !== "function") {
    return;
  }
  try {
    await prisma.$executeRaw`SELECT pg_advisory_unlock(${key})`;
  } catch {
    // Best-effort; session end also drops session locks.
  }
}

/**
 * Run `fn` only if this process acquires the named advisory lock.
 * Returns `{ acquired: false }` when another instance holds it, or when
 * the lock query fails (fail-closed).
 */
export async function withAdvisoryLock<T>(
  prisma: LockClient,
  key: number,
  fn: () => Promise<T>
): Promise<AdvisoryLockResult<T>> {
  const state = await tryAcquire(prisma, key);
  if (state === "busy" || state === "error") {
    return { acquired: false };
  }
  if (state === "unsupported") {
    return { acquired: true, result: await fn() };
  }
  try {
    return { acquired: true, result: await fn() };
  } finally {
    await release(prisma, key);
  }
}
