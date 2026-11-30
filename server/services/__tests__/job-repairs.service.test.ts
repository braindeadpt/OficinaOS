import type { PrismaClient } from "@generated/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { add, remove } from "../job-repairs.service";

vi.mock("../audit.service.js", () => ({
  createAuditLog: vi.fn().mockResolvedValue(undefined),
}));

function mockPrisma() {
  const mock = {
    job: {
      findUnique: vi.fn(),
    },
    jobRepair: {
      create: vi.fn(),
      findFirst: vi.fn(),
      delete: vi.fn(),
    },
    repairCatalog: {
      findUnique: vi.fn().mockResolvedValue({ code: "SRV-000001" }),
    },
    $transaction: vi.fn(async (callback) =>
      callback({ ...mock, $executeRaw: vi.fn(async () => 1) })
    ),
  };
  return mock as unknown as PrismaClient;
}

describe("add", () => {
  let prisma: ReturnType<typeof mockPrisma>;

  beforeEach(() => {
    prisma = mockPrisma();
  });

  it("returns null when job not found", async () => {
    (prisma.job.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    const result = await add(
      prisma,
      "job-1",
      {
        category: "SCREEN_REPAIR",
        price: 100,
        repairId: undefined,
        repairName: "Screen Replacement",
      },
      "user-1"
    );

    expect(result).toBeNull();
  });

  it("returns error when job is in terminal status", async () => {
    (prisma.job.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "job-1",
      status: "CANCELLED",
    });

    const result = await add(
      prisma,
      "job-1",
      {
        category: "SCREEN_REPAIR",
        price: 100,
        repairId: undefined,
        repairName: "Screen Replacement",
      },
      "user-1"
    );

    expect(result).toEqual({ error: "JOB_IN_TERMINAL_STATUS" });
  });

  it("returns error when duplicate repair exists", async () => {
    (prisma.job.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "job-1",
      status: "IN_REPAIR",
    });
    (prisma.jobRepair.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "existing-repair",
      repairId: "repair-catalog-1",
    });

    const result = await add(
      prisma,
      "job-1",
      {
        category: "SCREEN_REPAIR",
        price: 100,
        repairId: "repair-catalog-1",
        repairName: "Screen Replacement",
      },
      "user-1"
    );

    expect(result).toEqual({ error: "DUPLICATE_REPAIR" });
  });

  it("creates repair when no repairId specified", async () => {
    (prisma.job.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "job-1",
      status: "IN_REPAIR",
    });
    (prisma.jobRepair.create as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "repair-1",
      price: 100,
      repairName: "Screen Fix",
    });

    const result = await add(
      prisma,
      "job-1",
      {
        category: "SCREEN_REPAIR",
        price: 100,
        repairId: undefined,
        repairName: "Screen Fix",
      },
      "user-1"
    );

    if (result === null) {
      expect.fail("Expected result to be non-null");
    }
    if ("error" in result) {
      expect.fail("Expected result not to have error");
    }
    expect(result.id).toBe("repair-1");
    expect(prisma.jobRepair.create).toHaveBeenCalled();
  });

  it("creates repair with repairId when specified and not duplicate", async () => {
    (prisma.job.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "job-1",
      status: "IN_REPAIR",
    });
    (prisma.jobRepair.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      null
    );
    (prisma.jobRepair.create as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "repair-1",
      price: 150,
      repairId: "catalog-1",
      repairName: "Battery Replacement",
    });

    const result = await add(
      prisma,
      "job-1",
      {
        category: "BATTERY_REPLACEMENT",
        price: 150,
        repairId: "catalog-1",
        repairName: "Battery Replacement",
      },
      "user-1"
    );

    if (result === null) {
      expect.fail("Expected result to be non-null");
    }
    if ("error" in result) {
      expect.fail("Expected result not to have error");
    }
    expect(result.repairId).toBe("catalog-1");
  });
});

describe("remove", () => {
  let prisma: ReturnType<typeof mockPrisma>;

  beforeEach(() => {
    prisma = mockPrisma();
  });

  it("returns null when repair not found", async () => {
    (prisma.jobRepair.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      null
    );

    const result = await remove(prisma, "job-1", "repair-1", "user-1");

    expect(result).toBeNull();
  });

  it("returns error when job is in terminal status", async () => {
    (prisma.jobRepair.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "repair-1",
      job: { status: "RETURNED" },
      repairName: "Screen Fix",
    });

    const result = await remove(prisma, "job-1", "repair-1", "user-1");

    expect(result).toEqual({ error: "JOB_IN_TERMINAL_STATUS" });
  });

  it("deletes repair and returns true on success", async () => {
    (prisma.jobRepair.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "repair-1",
      job: { status: "IN_REPAIR" },
      repairName: "Screen Fix",
      price: 100,
    });
    (prisma.jobRepair.delete as ReturnType<typeof vi.fn>).mockResolvedValue({});

    const result = await remove(prisma, "job-1", "repair-1", "user-1");

    expect(result).toBe(true);
    expect(prisma.jobRepair.delete).toHaveBeenCalledWith({
      where: { id: "repair-1" },
    });
  });
});

describe("guarda dentro da transação — emissão reclamada a meio", () => {
  it("add: reparação faturada/reclamada depois da verificação → JOB_INVOICED, sem escrita", async () => {
    const { add: addRepairToJob } = await import("../job-repairs.service.js");
    const inner: any = {
      jobRepair: { create: vi.fn() },
      $executeRaw: vi.fn(async () => 0),
    };
    const prisma = {
      $transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb(inner)),
      job: {
        findUnique: vi.fn(async () => ({
          id: "j1",
          invoiceDocId: null,
          invoiceIssuingAt: null,
          status: "IN_REPAIR",
        })),
      },
    };
    const result = await addRepairToJob(
      prisma as never,
      "j1",
      { price: 10, repairName: "Ecrã" } as never,
      "u1"
    );
    expect(result).toMatchObject({ error: "JOB_INVOICED" });
    expect(inner.jobRepair.create).not.toHaveBeenCalled();
  });

  it("remove: mesma corrida → JOB_INVOICED, sem apagar", async () => {
    const { remove: removeRepairFromJob } = await import(
      "../job-repairs.service.js"
    );
    const inner: any = {
      jobRepair: { delete: vi.fn() },
      $executeRaw: vi.fn(async () => 0),
    };
    const prisma = {
      $transaction: vi.fn(async (cb: (tx: unknown) => unknown) => cb(inner)),
      job: {
        findUnique: vi.fn(async () => ({
          id: "j1",
          invoiceDocId: null,
          invoiceIssuingAt: null,
          status: "IN_REPAIR",
        })),
      },
      jobRepair: {
        findFirst: vi.fn(async () => ({
          id: "r1",
          job: {
            id: "j1",
            invoiceDocId: null,
            invoiceIssuingAt: null,
            status: "IN_REPAIR",
          },
          jobId: "j1",
          price: 10,
          repairName: "Ecrã",
        })),
      },
    };
    const result = await removeRepairFromJob(prisma as never, "j1", "r1", "u1");
    expect(result).toMatchObject({ error: "JOB_INVOICED" });
    expect(inner.jobRepair.delete).not.toHaveBeenCalled();
  });
});
