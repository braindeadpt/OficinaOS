import type { PrismaClient } from "@generated/client";
import { logger } from "../utils/logger.js";

/**
 * PostgreSQL transaction-scoped advisory locks for multi-instance schedulers.
 *
 * Uses `pg_try_advisory_xact_lock` inside an interactive `$transaction` so
 * acquire + work share one pooled connection and the lock releases on
 * commit/rollback. Session-level `pg_try_advisory_lock` + a separate unlock
 * would race Prisma's pool (unlock on a different connection leaves the lock
 * stuck until that session drops).
 *
 * The only fail-open path is when `$queryRaw` is missing (unit-test mocks).
 * Real PostgreSQL errors fail closed so duplicate scheduler runs never
 * proceed without a lock.
 */

export interface LockClient {
  $executeRaw?: PrismaClient["$executeRaw"];
  $queryRaw?: PrismaClient["$queryRaw"];
  // Loose shape: Prisma's interactive `$transaction` overload is heavy; we
  // only need a callback that receives a client with `$queryRaw`.
  $transaction?: (
    fn: (tx: LockClient) => Promise<unknown>,
    options?: { maxWait?: number; timeout?: number }
  ) => Promise<unknown>;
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

/** Interactive tx must outlive the longest periodic job tick. */
const LOCK_TX_MAX_WAIT_MS = 5000;
const LOCK_TX_TIMEOUT_MS = 600_000;

async function tryAcquireXact(
  tx: LockClient,
  key: number
): Promise<"acquired" | "busy" | "error"> {
  if (typeof tx.$queryRaw !== "function") {
    return "error";
  }
  try {
    const rows = await tx.$queryRaw<Array<{ locked: boolean }>>`
      SELECT pg_try_advisory_xact_lock(${key}) AS locked
    `;
    const locked = rows[0]?.locked;
    if (typeof locked !== "boolean") {
      logger.error(
        { key, row: rows[0] },
        "advisory lock: unexpected pg_try_advisory_xact_lock result"
      );
      return "error";
    }
    return locked ? "acquired" : "busy";
  } catch (err) {
    logger.error({ err, key }, "advisory lock acquire failed");
    return "error";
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
  if (typeof prisma.$queryRaw !== "function") {
    // Unit-test mocks without raw SQL — single-process mode is fine.
    return { acquired: true, result: await fn() };
  }

  if (typeof prisma.$transaction !== "function") {
    // Cannot pin a pooled connection — refuse rather than risk a stuck
    // session-level lock across different pool checkouts.
    logger.error(
      { key },
      "advisory lock: $transaction unavailable — refusing to run without a pinned connection"
    );
    return { acquired: false };
  }

  return (await prisma.$transaction(
    async (tx) => {
      const state = await tryAcquireXact(tx, key);
      if (state !== "acquired") {
        return { acquired: false };
      }
      return { acquired: true, result: await fn() };
    },
    { maxWait: LOCK_TX_MAX_WAIT_MS, timeout: LOCK_TX_TIMEOUT_MS }
  )) as AdvisoryLockResult<T>;
}
