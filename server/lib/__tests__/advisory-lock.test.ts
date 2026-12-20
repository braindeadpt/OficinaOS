import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AdvisoryLockKey,
  type LockClient,
  withAdvisoryLock,
} from "../advisory-lock";

const loggerMocks = vi.hoisted(() => ({
  debug: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock("../../utils/logger.js", () => ({
  logger: loggerMocks,
}));

describe("withAdvisoryLock (lease table)", () => {
  const queryRaw = vi.fn();
  const executeRaw = vi.fn();
  const prisma: LockClient = {
    $queryRaw: queryRaw,
    $executeRaw: executeRaw,
  };

  beforeEach(() => {
    queryRaw.mockReset();
    executeRaw.mockReset();
    loggerMocks.debug.mockReset();
    loggerMocks.error.mockReset();
    loggerMocks.warn.mockReset();
  });

  /** Lease INSERT…RETURNING — echo the ownerId arg so acquire succeeds. */
  function mockAcquireSuccess() {
    queryRaw.mockImplementation(
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("");
        if (sql.includes("INSERT") && sql.includes("scheduler_leases")) {
          return Promise.resolve([{ owner_id: values[1] }]);
        }
        return Promise.resolve([]);
      }
    );
    executeRaw.mockResolvedValue(1);
  }

  it("runs work and releases the lease when acquired", async () => {
    mockAcquireSuccess();
    const work = vi.fn().mockResolvedValue("ok");

    const result = await withAdvisoryLock(
      prisma,
      AdvisoryLockKey.TASK_RECONCILE,
      work,
      { heartbeatMs: 0 }
    );

    expect(result).toEqual({ acquired: true, result: "ok" });
    expect(work).toHaveBeenCalledOnce();
    expect(executeRaw).toHaveBeenCalledOnce();
    const releaseSql = (
      executeRaw.mock.calls[0]?.[0] as TemplateStringsArray
    ).join("");
    expect(releaseSql).toContain('DELETE FROM "scheduler_leases"');
    expect(loggerMocks.error).not.toHaveBeenCalled();
  });

  it("skips work when another instance holds the lease (busy, not error)", async () => {
    queryRaw.mockResolvedValueOnce([]); // empty RETURNING → busy
    const work = vi.fn();

    const result = await withAdvisoryLock(
      prisma,
      AdvisoryLockKey.NOTIFICATION_OUTBOX,
      work,
      { heartbeatMs: 0 }
    );

    expect(result).toEqual({ acquired: false });
    expect(work).not.toHaveBeenCalled();
    expect(executeRaw).not.toHaveBeenCalled();
    expect(loggerMocks.debug).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "busy" }),
      expect.stringContaining("busy")
    );
    expect(loggerMocks.error).not.toHaveBeenCalled();
  });

  it("fails closed on real DB errors and logs reason error (not busy)", async () => {
    queryRaw.mockRejectedValueOnce(new Error("connection refused"));
    const work = vi.fn().mockResolvedValue(42);

    const result = await withAdvisoryLock(
      prisma,
      AdvisoryLockKey.CLEANUP,
      work,
      { heartbeatMs: 0 }
    );

    expect(result).toEqual({ acquired: false });
    expect(work).not.toHaveBeenCalled();
    expect(loggerMocks.error).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "error", err: expect.any(Error) }),
      expect.stringContaining("acquire failed")
    );
    expect(loggerMocks.debug).not.toHaveBeenCalledWith(
      expect.objectContaining({ reason: "busy" }),
      expect.anything()
    );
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

  it("releases the lease even when work throws", async () => {
    mockAcquireSuccess();
    const work = vi.fn().mockRejectedValue(new Error("boom"));

    await expect(
      withAdvisoryLock(prisma, AdvisoryLockKey.OVERDUE_ALERTS, work, {
        heartbeatMs: 0,
      })
    ).rejects.toThrow("boom");
    expect(executeRaw).toHaveBeenCalledOnce();
  });

  it("clears the heartbeat interval in finally", async () => {
    mockAcquireSuccess();
    vi.useFakeTimers();
    try {
      let resolveWork!: () => void;
      const workDone = new Promise<void>((resolve) => {
        resolveWork = resolve;
      });
      const work = vi.fn().mockImplementation(async () => {
        await workDone;
        return "done";
      });

      const pending = withAdvisoryLock(
        prisma,
        AdvisoryLockKey.PICKUP_REMINDERS,
        work,
        { heartbeatMs: 20, ttlMs: 1000 }
      );

      await vi.advanceTimersByTimeAsync(25);
      // Heartbeat fired at least once (UPDATE).
      expect(executeRaw.mock.calls.length).toBeGreaterThanOrEqual(1);

      resolveWork();
      await expect(pending).resolves.toEqual({
        acquired: true,
        result: "done",
      });
      // After finally: further ticks must not renew.
      const callsAfter = executeRaw.mock.calls.length;
      await vi.advanceTimersByTimeAsync(100);
      expect(executeRaw.mock.calls.length).toBe(callsAfter);
    } finally {
      vi.useRealTimers();
    }
  });

  it("two sequential acquires both succeed after release", async () => {
    mockAcquireSuccess();
    const first = await withAdvisoryLock(
      prisma,
      AdvisoryLockKey.CLEANUP,
      async () => "a",
      { heartbeatMs: 0 }
    );
    const second = await withAdvisoryLock(
      prisma,
      AdvisoryLockKey.CLEANUP,
      async () => "b",
      { heartbeatMs: 0 }
    );
    expect(first).toEqual({ acquired: true, result: "a" });
    expect(second).toEqual({ acquired: true, result: "b" });
  });
});
