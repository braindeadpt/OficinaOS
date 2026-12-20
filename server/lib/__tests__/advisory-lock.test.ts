import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AdvisoryLockKey,
  type LockClient,
  withAdvisoryLock,
} from "../advisory-lock";

vi.mock("../../utils/logger.js", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

describe("withAdvisoryLock", () => {
  const queryRaw = vi.fn();
  const executeRaw = vi.fn();
  const transaction = vi.fn(
    async (
      fn: (tx: LockClient) => Promise<unknown>,
      _options?: { maxWait?: number; timeout?: number }
    ) => fn({ $queryRaw: queryRaw, $executeRaw: executeRaw })
  );
  const prisma: LockClient = {
    $queryRaw: queryRaw,
    $executeRaw: executeRaw,
    $transaction: transaction,
  };

  beforeEach(() => {
    queryRaw.mockReset();
    executeRaw.mockReset();
    transaction.mockClear();
  });

  it("runs the work inside a pinned transaction when the lock is acquired", async () => {
    queryRaw.mockResolvedValueOnce([{ locked: true }]);
    const work = vi.fn().mockResolvedValue("ok");

    const result = await withAdvisoryLock(
      prisma,
      AdvisoryLockKey.TASK_RECONCILE,
      work
    );

    expect(result).toEqual({ acquired: true, result: "ok" });
    expect(work).toHaveBeenCalledOnce();
    expect(transaction).toHaveBeenCalledOnce();
    expect(executeRaw).not.toHaveBeenCalled();
    const sql = (queryRaw.mock.calls[0]?.[0] as TemplateStringsArray).join("");
    expect(sql).toContain("pg_try_advisory_xact_lock");
  });

  it("skips work when another instance holds the lock", async () => {
    queryRaw.mockResolvedValueOnce([{ locked: false }]);
    const work = vi.fn();

    const result = await withAdvisoryLock(
      prisma,
      AdvisoryLockKey.NOTIFICATION_OUTBOX,
      work
    );

    expect(result).toEqual({ acquired: false });
    expect(work).not.toHaveBeenCalled();
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it("fails closed when PostgreSQL rejects the lock query", async () => {
    queryRaw.mockRejectedValueOnce(new Error("connection refused"));
    const work = vi.fn().mockResolvedValue(42);

    const result = await withAdvisoryLock(
      prisma,
      AdvisoryLockKey.CLEANUP,
      work
    );

    expect(result).toEqual({ acquired: false });
    expect(work).not.toHaveBeenCalled();
  });

  it("fails closed when $queryRaw returns an unexpected shape", async () => {
    queryRaw.mockResolvedValueOnce([{ id: "job-1" }]);
    const work = vi.fn().mockResolvedValue("ran");

    const result = await withAdvisoryLock(
      prisma,
      AdvisoryLockKey.PICKUP_REMINDERS,
      work
    );

    expect(result).toEqual({ acquired: false });
    expect(work).not.toHaveBeenCalled();
  });

  it("fails open only when $queryRaw is missing (unit-test mocks)", async () => {
    const work = vi.fn().mockResolvedValue("solo");
    const result = await withAdvisoryLock(
      { $executeRaw: executeRaw, $transaction: transaction },
      AdvisoryLockKey.OVERDUE_ALERTS,
      work
    );

    expect(result).toEqual({ acquired: true, result: "solo" });
    expect(work).toHaveBeenCalledOnce();
    expect(transaction).not.toHaveBeenCalled();
  });

  it("fails closed when $transaction is missing but $queryRaw exists", async () => {
    const work = vi.fn().mockResolvedValue("ran");
    const result = await withAdvisoryLock(
      { $queryRaw: queryRaw, $executeRaw: executeRaw },
      AdvisoryLockKey.CLEANUP,
      work
    );

    expect(result).toEqual({ acquired: false });
    expect(work).not.toHaveBeenCalled();
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it("propagates work failures (xact lock releases with the transaction)", async () => {
    queryRaw.mockResolvedValueOnce([{ locked: true }]);
    const work = vi.fn().mockRejectedValue(new Error("boom"));

    await expect(
      withAdvisoryLock(prisma, AdvisoryLockKey.OVERDUE_ALERTS, work)
    ).rejects.toThrow("boom");
    expect(executeRaw).not.toHaveBeenCalled();
  });
});
