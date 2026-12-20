import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@generated/client";
import { logger } from "../utils/logger.js";

/**
 * Multi-instance scheduler mutual exclusion via a `scheduler_leases` row
 * with TTL — not PostgreSQL session/xact advisory locks.
 *
 * Acquire is a single atomic `INSERT … ON CONFLICT … WHERE expired`
 * (no open transaction while `fn` runs). Release deletes only our
 * `owner_id`. A heartbeat renews `expires_at` for long ticks.
 *
 * Fail-open only when `$queryRaw` is missing (unit-test mocks). Real
 * database errors fail closed so duplicate scheduler runs never proceed.
 */

export interface LockClient {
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

/** How long a lease stays valid without heartbeat renewal. */
export const LEASE_TTL_MS = 60_000;
/** Renew before expiry so long ticks keep ownership. */
export const LEASE_HEARTBEAT_MS = 20_000;

type AcquireState =
  | { status: "acquired"; ownerId: string }
  | { status: "busy" }
  | { status: "error" };

async function tryAcquireLease(
  prisma: LockClient,
  key: number,
  ownerId: string,
  ttlMs: number
): Promise<AcquireState> {
  if (typeof prisma.$queryRaw !== "function") {
    return { status: "error" };
  }
  const expiresAt = new Date(Date.now() + ttlMs);
  try {
    const rows = await prisma.$queryRaw<Array<{ owner_id: string }>>`
      INSERT INTO "scheduler_leases" ("key", "owner_id", "acquired_at", "expires_at")
      VALUES (${key}, ${ownerId}, NOW(), ${expiresAt})
      ON CONFLICT ("key") DO UPDATE SET
        "owner_id" = EXCLUDED."owner_id",
        "acquired_at" = EXCLUDED."acquired_at",
        "expires_at" = EXCLUDED."expires_at"
      WHERE "scheduler_leases"."expires_at" <= NOW()
      RETURNING "owner_id"
    `;
    const returned = rows[0]?.owner_id;
    if (returned === ownerId) {
      return { status: "acquired", ownerId };
    }
    // Empty RETURNING → row held by another owner and not yet expired.
    return { status: "busy" };
  } catch (err) {
    logger.error(
      { err, key, reason: "error" },
      "scheduler lease acquire failed"
    );
    return { status: "error" };
  }
}

async function renewLease(
  prisma: LockClient,
  key: number,
  ownerId: string,
  ttlMs: number
): Promise<void> {
  if (typeof prisma.$executeRaw !== "function") {
    return;
  }
  const expiresAt = new Date(Date.now() + ttlMs);
  try {
    await prisma.$executeRaw`
      UPDATE "scheduler_leases"
      SET "expires_at" = ${expiresAt}
      WHERE "key" = ${key} AND "owner_id" = ${ownerId}
    `;
  } catch (err) {
    logger.warn(
      { err, key, ownerId, reason: "error" },
      "scheduler lease heartbeat failed"
    );
  }
}

async function releaseLease(
  prisma: LockClient,
  key: number,
  ownerId: string
): Promise<void> {
  if (typeof prisma.$executeRaw !== "function") {
    return;
  }
  try {
    await prisma.$executeRaw`
      DELETE FROM "scheduler_leases"
      WHERE "key" = ${key} AND "owner_id" = ${ownerId}
    `;
  } catch (err) {
    logger.warn(
      { err, key, ownerId, reason: "error" },
      "scheduler lease release failed"
    );
  }
}

/**
 * Run `fn` only if this process acquires the named scheduler lease.
 * Returns `{ acquired: false }` when another instance holds it, or when
 * the lease query fails (fail-closed).
 */
export async function withAdvisoryLock<T>(
  prisma: LockClient,
  key: number,
  fn: () => Promise<T>,
  options?: { ttlMs?: number; heartbeatMs?: number }
): Promise<AdvisoryLockResult<T>> {
  if (typeof prisma.$queryRaw !== "function") {
    // Unit-test mocks without raw SQL — single-process mode is fine.
    return { acquired: true, result: await fn() };
  }

  const ttlMs = options?.ttlMs ?? LEASE_TTL_MS;
  const heartbeatMs = options?.heartbeatMs ?? LEASE_HEARTBEAT_MS;
  const ownerId = randomUUID();
  const state = await tryAcquireLease(prisma, key, ownerId, ttlMs);

  if (state.status === "busy") {
    logger.debug(
      { key, reason: "busy" },
      "scheduler lease busy — another instance holds it"
    );
    return { acquired: false };
  }
  if (state.status === "error") {
    // tryAcquireLease already logged the error (or unexpected path).
    return { acquired: false };
  }

  let heartbeat: ReturnType<typeof setInterval> | undefined;
  if (heartbeatMs > 0 && typeof prisma.$executeRaw === "function") {
    heartbeat = setInterval(() => {
      renewLease(prisma, key, ownerId, ttlMs).catch(() => undefined);
    }, heartbeatMs);
    heartbeat.unref?.();
  }

  try {
    return { acquired: true, result: await fn() };
  } finally {
    if (heartbeat !== undefined) {
      clearInterval(heartbeat);
    }
    await releaseLease(prisma, key, ownerId);
  }
}
