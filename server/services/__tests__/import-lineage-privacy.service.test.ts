import { Prisma } from "@generated/client";
import { describe, expect, it, vi } from "vitest";
import {
  CUSTOMER_IMPORT_LINEAGE_PURGED_STATE,
  cleanupExpiredImportLineage,
  IMPORT_LINEAGE_EXPIRED_STATE,
  purgeCustomerImportLineage,
} from "../import-lineage-privacy.service.js";

function dbMock() {
  return {
    importBatchRecord: {
      updateMany: vi.fn(async (_args: Record<string, unknown>) => ({
        count: 2,
      })),
    },
  };
}

describe("import lineage privacy", () => {
  it("purges only the pending lineage of the merged-away customer", async () => {
    const db = dbMock();
    await expect(
      purgeCustomerImportLineage(db as never, "customer-1")
    ).resolves.toBe(2);
    expect(db.importBatchRecord.updateMany).toHaveBeenCalledWith({
      data: {
        mutationValues: Prisma.DbNull,
        previousValues: Prisma.DbNull,
        snapshot: Prisma.DbNull,
        undoState: CUSTOMER_IMPORT_LINEAGE_PURGED_STATE,
      },
      where: {
        entity: "customer",
        recordId: "customer-1",
        undoState: null,
      },
    });
  });

  it("clears copied values after the 30-day undo window and keeps ids", async () => {
    const db = dbMock();
    const now = new Date("2026-12-09T12:00:00Z");
    await expect(cleanupExpiredImportLineage(db as never, now)).resolves.toBe(
      2
    );
    const args = db.importBatchRecord.updateMany.mock
      .calls[0]?.[0] as unknown as {
      data: Record<string, unknown>;
      where: {
        batch: { createdAt: { lt: Date }; status: { in: string[] } };
        undoState: null;
      };
    };
    expect(args.data).toEqual({
      mutationValues: Prisma.DbNull,
      previousValues: Prisma.DbNull,
      snapshot: Prisma.DbNull,
      undoState: IMPORT_LINEAGE_EXPIRED_STATE,
    });
    expect(args.where.undoState).toBeNull();
    expect(args.where.batch.status.in).toEqual(["COMPLETED", "FAILED"]);
    expect(args.where.batch.createdAt.lt.toISOString()).toBe(
      "2026-11-09T12:00:00.000Z"
    );
  });
});
