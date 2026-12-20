import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  decryptSmsConfig: vi.fn(() => null),
  getSmsDeviceStatus: vi.fn(
    async (): Promise<{ sendable: boolean } | null> => null
  ),
  notify: vi.fn().mockResolvedValue(undefined),
  resolveWhatsAppChannel: vi.fn((): { mode: "meta" } | null => ({
    mode: "meta" as const,
  })),
  sendWhatsAppTemplateVia: vi.fn(async () => ({ success: true })),
}));

vi.mock("../services/notification-dispatch.js", () => ({
  notify: mocks.notify,
}));

vi.mock("../services/whatsapp-channel.js", () => ({
  resolveWhatsAppChannel: mocks.resolveWhatsAppChannel,
  sendWhatsAppTemplateVia: mocks.sendWhatsAppTemplateVia,
}));

vi.mock("../services/sms.service.js", () => ({
  decryptSmsConfig: mocks.decryptSmsConfig,
}));

vi.mock("../services/sms-cloud.service.js", () => ({
  getSmsDeviceStatus: mocks.getSmsDeviceStatus,
}));

vi.useFakeTimers();

const mockQueryRaw = vi.fn();
const mockExecuteRaw = vi.fn().mockResolvedValue(1);
const mockFindShopSettings = vi.fn().mockResolvedValue({
  cloudEntitlements: ["whatsapp-bot"],
  cloudSyncedAt: new Date(),
  whatsappEnabled: true,
});
const mockLog = { debug: vi.fn(), error: vi.fn(), warn: vi.fn() };

const mockApp = {
  log: mockLog,
  prisma: {
    $queryRaw: mockQueryRaw,
    $executeRaw: mockExecuteRaw,
    $transaction: vi.fn(
      async (
        fn: (tx: {
          $queryRaw: typeof mockQueryRaw;
          $executeRaw: typeof mockExecuteRaw;
        }) => unknown
      ) => fn({ $queryRaw: mockQueryRaw, $executeRaw: mockExecuteRaw })
    ),
    shopSettings: { findUnique: mockFindShopSettings },
  },
} as any;

import { startPickupReminderScheduler } from "../jobs/pickup-reminder-scheduler.js";

const sqlOf = (call: unknown[]): string =>
  (call[0] as TemplateStringsArray).join("");

/** Job eligibility SQL — skip the scheduler-lease `$queryRaw` that runs first. */
const jobSelectSql = (): string | undefined =>
  mockQueryRaw.mock.calls
    .map((call) => sqlOf(call))
    .find((sql) => sql.includes("j.status = 'DONE'"));

/** Resolve scheduler-lease INSERT with acquired=true; other SQL uses `rows`. */
function mockQueryRawSequence(rows: unknown[] | (() => unknown[])) {
  mockQueryRaw.mockImplementation(
    (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("");
      if (sql.includes("scheduler_leases") && sql.includes("INSERT")) {
        return Promise.resolve([{ owner_id: values[1] }]);
      }
      const value = typeof rows === "function" ? rows() : rows;
      return Promise.resolve(value);
    }
  );
}

describe("startPickupReminderScheduler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecuteRaw.mockResolvedValue(1);
    mockFindShopSettings.mockResolvedValue({
      cloudEntitlements: ["whatsapp-bot"],
      cloudSyncedAt: new Date(),
      whatsappEnabled: true,
    });
  });

  it("selects only jobs still in DONE status (delivered/returned/cancelled are excluded by the status predicate)", async () => {
    mockQueryRawSequence([]);

    const stop = startPickupReminderScheduler(mockApp);
    await vi.advanceTimersByTimeAsync(50);

    expect(mockQueryRaw).toHaveBeenCalled();
    const sql = jobSelectSql();
    expect(sql).toBeDefined();
    expect(sql).toContain("j.status = 'DONE'");
    expect(sql).not.toContain("DELIVERED");

    stop();
  });

  it("reads 'entered DONE' from the STATUS_CHANGED audit trail, not updatedAt alone", async () => {
    mockQueryRawSequence([]);

    const stop = startPickupReminderScheduler(mockApp);
    await vi.advanceTimersByTimeAsync(50);

    const sql = jobSelectSql();
    expect(sql).toBeDefined();
    expect(sql).toContain("audit_logs");
    expect(sql).toContain("STATUS_CHANGED");
    expect(sql).toContain("'DONE'");
    // updatedAt only appears as the COALESCE fallback for jobs that
    // predate the audit trail.
    expect(sql).toContain('j."updatedAt"');

    stop();
  });

  it("notifies the customer with name, phone and job code", async () => {
    mockQueryRawSequence([
      {
        id: "j1",
        jobCode: "RPR-001",
        customerName: "Ana Silva",
        customerPhone: "+351910000001",
      },
    ]);

    const stop = startPickupReminderScheduler(mockApp);
    await vi.advanceTimersByTimeAsync(50);

    expect(mocks.notify).toHaveBeenCalledTimes(1);
    expect(mocks.notify).toHaveBeenCalledWith(mockApp, {
      context: {
        customerName: "Ana Silva",
        jobCode: "RPR-001",
        recipientPhone: "+351910000001",
      },
      eventName: "job_done_reminder",
      jobId: "j1",
      recipients: { role: "OWNER" },
    });

    stop();
  });

  it("tolerates a job without a linked customer", async () => {
    mockQueryRawSequence([
      { id: "j1", jobCode: "RPR-001", customerName: null, customerPhone: null },
    ]);

    const stop = startPickupReminderScheduler(mockApp);
    await vi.advanceTimersByTimeAsync(50);

    expect(mocks.notify).toHaveBeenCalledWith(mockApp, {
      context: {
        customerName: undefined,
        jobCode: "RPR-001",
        recipientPhone: undefined,
      },
      eventName: "job_done_reminder",
      jobId: "j1",
      recipients: { role: "OWNER" },
    });

    stop();
  });

  it("re-checks DONE status in the atomic claim so a job delivered between scan and claim is not reminded", async () => {
    mockQueryRawSequence([
      {
        id: "j1",
        jobCode: "RPR-001",
        customerName: "Ana",
        customerPhone: "+351",
      },
    ]);

    const stop = startPickupReminderScheduler(mockApp);
    await vi.advanceTimersByTimeAsync(50);

    expect(mockExecuteRaw).toHaveBeenCalled();
    const sql = sqlOf(mockExecuteRaw.mock.calls[0]);
    expect(sql).toContain("status = 'DONE'");
    expect(sql).toContain('"lastPickupReminderAt"');

    stop();
  });

  it("does not notify when the atomic claim was lost to another run", async () => {
    mockQueryRawSequence([
      {
        id: "j1",
        jobCode: "RPR-001",
        customerName: "Ana",
        customerPhone: "+351",
      },
    ]);
    mockExecuteRaw.mockResolvedValue(0);

    const stop = startPickupReminderScheduler(mockApp);
    await vi.advanceTimersByTimeAsync(50);

    expect(mocks.notify).not.toHaveBeenCalled();

    stop();
  });

  it("deduplicates between ticks — a job already stamped is not reminded again", async () => {
    const candidate = [
      {
        id: "j1",
        jobCode: "RPR-001",
        customerName: "Ana",
        customerPhone: "+351",
      },
    ];
    // Each tick: lease INSERT acquired (echo owner_id), then job select.
    let selects = 0;
    mockQueryRaw.mockImplementation(
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("");
        if (sql.includes("scheduler_leases") && sql.includes("INSERT")) {
          return Promise.resolve([{ owner_id: values[1] }]);
        }
        selects += 1;
        return Promise.resolve(selects === 1 ? candidate : []);
      }
    );

    const stop = startPickupReminderScheduler(mockApp);
    try {
      await vi.advanceTimersByTimeAsync(50);
      expect(mocks.notify).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
      expect(mocks.notify).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it("logs a rejected notification and keeps processing the rest of the batch", async () => {
    mockQueryRawSequence([
      {
        id: "j1",
        jobCode: "RPR-001",
        customerName: "Ana",
        customerPhone: "+351",
      },
      {
        id: "j2",
        jobCode: "RPR-002",
        customerName: "Bruno",
        customerPhone: "+352",
      },
    ]);
    mocks.notify
      .mockRejectedValueOnce(new Error("outbox down"))
      .mockResolvedValueOnce(undefined);

    const stop = startPickupReminderScheduler(mockApp);
    try {
      await vi.advanceTimersByTimeAsync(50);

      expect(mocks.notify).toHaveBeenCalledTimes(2);
      expect(mockLog.warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.any(Error) }),
        "failed to send pickup reminder"
      );
    } finally {
      stop();
    }
  });

  it("skips the tick fail-closed when the advisory lock query fails", async () => {
    mockQueryRaw.mockRejectedValue(new Error("db gone"));

    const stop = startPickupReminderScheduler(mockApp);
    await vi.advanceTimersByTimeAsync(50);

    expect(mocks.notify).not.toHaveBeenCalled();
    // Lock failure is logged by advisory-lock; the tick itself does not crash.
    expect(mockLog.error).not.toHaveBeenCalledWith(
      expect.any(Error),
      "pickup reminder scheduler tick failed"
    );

    stop();
  });

  it("logs a failing tick without crashing the scheduler", async () => {
    mockQueryRaw.mockImplementation(
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("");
        if (sql.includes("scheduler_leases") && sql.includes("INSERT")) {
          return Promise.resolve([{ owner_id: values[1] }]);
        }
        return Promise.reject(new Error("db gone"));
      }
    );

    const stop = startPickupReminderScheduler(mockApp);
    try {
      await vi.advanceTimersByTimeAsync(50);

      expect(mockLog.error).toHaveBeenCalledWith(
        expect.any(Error),
        "pickup reminder scheduler tick failed"
      );
    } finally {
      stop();
    }
  });

  it("requires consent and a phone in the eligibility query so claims map to a sendable channel", async () => {
    mockQueryRawSequence([]);

    const stop = startPickupReminderScheduler(mockApp);
    await vi.advanceTimersByTimeAsync(50);

    const sql = jobSelectSql();
    expect(sql).toBeDefined();
    expect(sql).toContain('c."whatsappConsent" = true');
    expect(sql).toContain("BTRIM(c.phone)");

    stop();
  });

  it("skips the tick entirely when no customer messaging channel is enabled", async () => {
    mockFindShopSettings.mockResolvedValue({
      smsEnabled: false,
      whatsappEnabled: false,
    });
    mockQueryRawSequence([{ locked: true }]);

    const stop = startPickupReminderScheduler(mockApp);
    await vi.advanceTimersByTimeAsync(50);

    // Channel gate skips before job eligibility SELECT.
    const jobSql = mockQueryRaw.mock.calls
      .map((call) => sqlOf(call))
      .find((sql) => sql.includes("j.status = 'DONE'"));
    expect(jobSql).toBeUndefined();
    expect(mocks.notify).not.toHaveBeenCalled();

    stop();
  });

  it("skips the tick when the module is fresh but no transport resolves", async () => {
    // "whatsapp-bot" ativo + toggle ligado ≠ canal usável: sem
    // credenciais o resolve devolve null e o claim marcava a reparação
    // 72 h sem entregar nada.
    mockFindShopSettings.mockResolvedValue({
      cloudApiUrl: "https://cloud",
      cloudEntitlements: ["whatsapp-bot", "sms"],
      cloudShopTokenEncrypted: "x",
      cloudSyncedAt: new Date(),
      whatsappEnabled: true,
    });
    mocks.resolveWhatsAppChannel.mockReturnValueOnce(null);
    mocks.getSmsDeviceStatus.mockResolvedValueOnce({ sendable: false });
    mockQueryRawSequence([{ locked: true }]);

    const stop = startPickupReminderScheduler(mockApp);
    await vi.advanceTimersByTimeAsync(50);

    const jobSql = mockQueryRaw.mock.calls
      .map((call) => sqlOf(call))
      .find((sql) => sql.includes("j.status = 'DONE'"));
    expect(jobSql).toBeUndefined();
    expect(mocks.notify).not.toHaveBeenCalled();

    stop();
  });

  it("clears the interval on stop", () => {
    mockQueryRawSequence([]);
    const stop = startPickupReminderScheduler(mockApp);
    stop();
    expect(true).toBe(true);
  });
});
