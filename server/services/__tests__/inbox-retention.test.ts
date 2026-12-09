import { describe, expect, it, vi } from "vitest";
import { cleanupBotInboundReceipts } from "../inbox.service.js";

describe("cleanupBotInboundReceipts", () => {
  it("aplica a retenção da inbox às sequências DONE, FAILED e UNCERTAIN", async () => {
    const receiptDeleteMany = vi.fn(async () => ({ count: 0 }));
    const sequenceDeleteMany = vi.fn(async (_args: unknown) => ({ count: 0 }));
    const prisma = {
      botAiReplySequence: { deleteMany: sequenceDeleteMany },
      botInboundReceipt: { deleteMany: receiptDeleteMany },
      shopSettings: {
        findUnique: vi.fn(async () => ({ inboxRetentionDays: 30 })),
      },
    } as never;
    const log = { info: vi.fn() } as never;

    await cleanupBotInboundReceipts(prisma, log);

    expect(sequenceDeleteMany).toHaveBeenCalledTimes(1);
    const args = sequenceDeleteMany.mock.calls[0][0] as {
      where: {
        processedAt: { lt: Date };
        status: { in: string[] };
      };
    };
    expect(args.where.status).toEqual({ in: ["DONE", "FAILED", "UNCERTAIN"] });
    expect(args.where.processedAt.lt).toBeInstanceOf(Date);
  });
});
