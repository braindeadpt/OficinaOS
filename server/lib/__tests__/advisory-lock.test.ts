import { beforeEach, describe, expect, it, vi } from "vitest";
import { AdvisoryLockKey, withAdvisoryLock } from "../advisory-lock";

vi.mock("../../utils/logger.js", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

describe("withAdvisoryLock", () => {
  const queryRaw = vi.fn();
  const executeRaw = vi.fn();
  const prisma = {
    $queryRaw: queryRaw,
    $executeRaw: executeRaw,
  };

  beforeEach(() => {
    queryRaw.mockReset();
    executeRaw.mockReset();
  });

  it("runs the work and unlocks when the lock is acquired", async () => {
    queryRaw.mockResolvedValueOnce([{ locked: true }]);
    executeRaw.mockResolvedValueOnce(1);
    const work = vi.fn().mockResolvedValue("ok");

    const result = await withAdvisoryLock(
      prisma,
      AdvisoryLockKey.TASK_RECONCILE,
      work
    );

    expect(result).toEqual({ acquired: true, result: "ok" });
    expect(work).toHaveBeenCalledOnce();
    expect(executeRaw).toHaveBeenCalledOnce();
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
    expect(executeRaw).not.toHaveBeenCalled();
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
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it("fails open only when $queryRaw is missing (unit-test mocks)", async () => {
    const work = vi.fn().mockResolvedValue("solo");
    const result = await withAdvisoryLock(
      { $executeRaw: executeRaw },
      AdvisoryLockKey.OVERDUE_ALERTS,
      work
    );

    expect(result).toEqual({ acquired: true, result: "solo" });
    expect(work).toHaveBeenCalledOnce();
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it("still unlocks when the work throws", async () => {
    queryRaw.mockResolvedValueOnce([{ locked: true }]);
    executeRaw.mockResolvedValueOnce(1);
    const work = vi.fn().mockRejectedValue(new Error("boom"));

    await expect(
      withAdvisoryLock(prisma, AdvisoryLockKey.OVERDUE_ALERTS, work)
    ).rejects.toThrow("boom");
    expect(executeRaw).toHaveBeenCalledOnce();
  });
});
