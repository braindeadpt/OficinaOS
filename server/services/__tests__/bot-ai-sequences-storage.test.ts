import { describe, expect, it, vi } from "vitest";
import {
  BOT_AI_SEQUENCE_MAX_WAIT_MS,
  cancelBotAiSequence,
  claimDueBotAiSequences,
  completeUncertainBotAiSequence,
  enqueueBotAiSequenceMessage,
} from "../bot-ai-sequences.js";

const NOW = new Date("2026-01-01T10:00:00.000Z");

function txForNewSequence() {
  const createdSequence = vi.fn(
    async ({ data }: { data: Record<string, unknown> }) => ({
      id: "seq-1",
      ...data,
    })
  );
  const createdMessage = vi.fn(async () => ({ id: "row-1" }));
  const tx = {
    botInboundReceipt: { findUnique: vi.fn(), upsert: vi.fn() },
    $executeRaw: vi.fn(async () => 1),
    botAiReplySequence: {
      create: createdSequence,
      findUnique: vi.fn(async () => null),
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
    },
    botAiReplySequenceMessage: {
      create: createdMessage,
      findUnique: vi.fn(async (): Promise<{ id: string } | null> => null),
    },
  };
  return { createdMessage, createdSequence, tx };
}

function prismaFor<T>(tx: T) {
  return {
    $transaction: vi.fn(async (fn: (tx: T) => unknown) => fn(tx)),
  } as never;
}

describe("bot-ai-sequences — estado persistente", () => {
  it("mensagem sozinha fica devida ao fim de N segundos e com teto de 60 s", async () => {
    const { createdSequence, tx } = txForNewSequence();
    const result = await enqueueBotAiSequenceMessage(prismaFor(tx), {
      channel: "whatsapp",
      cancelVersion: 0,
      debounceSeconds: 8,
      externalId: "m1",
      messageCreatedAt: NOW,
      now: NOW,
      phone: "900000000",
      replyRoute: { account: "account-1", transport: "whatsapp_meta" },
      text: "texto de teste",
    });
    expect(result).toBe("enqueued");
    const data = createdSequence.mock.calls[0][0].data as {
      dueAt: Date;
      maxWaitUntil: Date;
      replyAccount?: string;
      replyTransport?: string;
    };
    expect(data.replyAccount).toBe("account-1");
    expect(data.replyTransport).toBe("whatsapp_meta");
    expect(data.dueAt.getTime() - NOW.getTime()).toBe(8000);
    expect(data.maxWaitUntil.getTime() - NOW.getTime()).toBe(
      BOT_AI_SEQUENCE_MAX_WAIT_MS
    );
  });

  it("reentrega da mesma mensagem é inócua", async () => {
    const { createdSequence, tx } = txForNewSequence();
    tx.botAiReplySequenceMessage.findUnique.mockResolvedValueOnce({
      id: "row-1",
    });
    const result = await enqueueBotAiSequenceMessage(prismaFor(tx), {
      channel: "whatsapp",
      cancelVersion: 0,
      debounceSeconds: 8,
      externalId: "m1",
      messageCreatedAt: NOW,
      now: NOW,
      phone: "900000000",
      text: "texto de teste",
    });
    expect(result).toBe("duplicate");
    expect(createdSequence).not.toHaveBeenCalled();
  });

  it("mensagem nova numa sequência ativa reinicia a espera sem ultrapassar o teto", async () => {
    const existing = {
      cancelVersion: 0,
      attemptCount: 0,
      dueAt: new Date("2026-01-01T10:00:08.000Z"),
      firstMessageAt: new Date("2026-01-01T09:59:30.000Z"),
      generation: 1,
      id: "seq-1",
      maxWaitUntil: new Date("2026-01-01T10:00:30.000Z"),
      processingStartedAt: null,
      status: "PENDING",
    };
    const update = vi.fn(
      async ({ data }: { data: Record<string, unknown> }) => ({
        ...existing,
        ...data,
      })
    );
    const tx = {
      botInboundReceipt: { findUnique: vi.fn(), upsert: vi.fn() },
      $executeRaw: vi.fn(async () => 1),
      botAiReplySequence: {
        create: vi.fn(),
        findUnique: vi.fn(async () => existing),
        findUniqueOrThrow: vi.fn(async () => existing),
        update,
      },
      botAiReplySequenceMessage: {
        create: vi.fn(async () => ({ id: "row-2" })),
        findUnique: vi.fn(async () => null),
      },
    };
    const now = new Date("2026-01-01T10:00:25.000Z");
    await enqueueBotAiSequenceMessage(prismaFor(tx), {
      channel: "whatsapp",
      cancelVersion: 0,
      debounceSeconds: 8,
      externalId: "m2",
      messageCreatedAt: now,
      now,
      phone: "900000000",
      text: "texto de teste",
    });
    const data = update.mock.calls[0][0].data as {
      dueAt: Date;
      generation: unknown;
    };
    expect(data.generation).toEqual({ increment: 1 });
    expect(data.dueAt).toEqual(existing.maxWaitUntil);
  });

  it("transfere a reserva AT2 quando a geração substituída não chegou ao transporte", async () => {
    const existing = {
      aiReplySlotClaimedAt: new Date("2026-01-01T10:00:07.000Z"),
      cancelVersion: 0,
      attemptCount: 0,
      firstMessageAt: new Date("2026-01-01T10:00:00.000Z"),
      generation: 4,
      id: "seq-1",
      maxWaitUntil: new Date("2026-01-01T10:01:00.000Z"),
      processingStartedAt: new Date("2026-01-01T10:00:07.000Z"),
      status: "PROCESSING",
    };
    const update = vi.fn(
      async (_args: { data: Record<string, unknown> }) => ({})
    );
    const tx = {
      botInboundReceipt: {
        findUnique: vi.fn(async () => null),
        upsert: vi.fn(),
      },
      $executeRaw: vi.fn(async () => 1),
      botAiReplySequence: {
        create: vi.fn(),
        findUnique: vi.fn(async () => existing),
        findUniqueOrThrow: vi.fn(async () => existing),
        update,
      },
      botAiReplySequenceMessage: {
        create: vi.fn(async () => ({ id: "row-2" })),
        findUnique: vi.fn(async () => null),
      },
    };
    await enqueueBotAiSequenceMessage(prismaFor(tx), {
      channel: "whatsapp",
      cancelVersion: 0,
      debounceSeconds: 8,
      externalId: "m2",
      messageCreatedAt: NOW,
      now: NOW,
      phone: "900000000",
      text: "texto de teste",
    });
    expect(update.mock.calls[0][0].data.aiReplySlotClaimedAt).toBe(
      existing.aiReplySlotClaimedAt
    );
  });

  it("consome a reserva AT2 quando a geração substituída já tinha começado o envio", async () => {
    const existing = {
      aiReplySlotClaimedAt: new Date("2026-01-01T10:00:07.000Z"),
      cancelVersion: 0,
      attemptCount: 0,
      firstMessageAt: new Date("2026-01-01T10:00:00.000Z"),
      generation: 4,
      id: "seq-1",
      maxWaitUntil: new Date("2026-01-01T10:01:00.000Z"),
      processingStartedAt: new Date("2026-01-01T10:00:07.000Z"),
      status: "PROCESSING",
    };
    const update = vi.fn(
      async (_args: { data: Record<string, unknown> }) => ({})
    );
    const tx = {
      botInboundReceipt: {
        findUnique: vi.fn(
          async ({
            where,
          }: {
            where: { channel_externalId: { externalId: string } };
          }) =>
            where.channel_externalId.externalId === "bot-ai-sequence:seq-1:4"
              ? { replySubmittedAt: new Date() }
              : null
        ),
        upsert: vi.fn(),
      },
      $executeRaw: vi.fn(async () => 1),
      botAiReplySequence: {
        create: vi.fn(),
        findUnique: vi.fn(async () => existing),
        findUniqueOrThrow: vi.fn(async () => existing),
        update,
      },
      botAiReplySequenceMessage: {
        create: vi.fn(async () => ({ id: "row-2" })),
        findUnique: vi.fn(async () => null),
      },
    };
    await enqueueBotAiSequenceMessage(prismaFor(tx), {
      channel: "whatsapp",
      cancelVersion: 0,
      debounceSeconds: 8,
      externalId: "m2",
      messageCreatedAt: NOW,
      now: NOW,
      phone: "900000000",
      text: "texto de teste",
    });
    expect(update.mock.calls[0][0].data.aiReplySlotClaimedAt).toBeNull();
  });

  it("entrega incerta fecha sem retry e conserva a resposta para reconciliação", async () => {
    const update = vi.fn(async () => ({}));
    const deleteMany = vi.fn(async () => ({}));
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      botAiReplySequence: {
        findUnique: vi.fn(async () => ({
          claimToken: "token",
          generation: 2,
          id: "seq-1",
          status: "PROCESSING",
        })),
        update,
      },
      botAiReplySequenceMessage: { deleteMany },
    };
    await completeUncertainBotAiSequence(prismaFor(tx), {
      claimToken: "token",
      generation: 2,
      now: NOW,
      processedMessageIds: ["row-1"],
      sequenceId: "seq-1",
      uncertainReply: "resposta incerta",
    });
    expect(deleteMany).toHaveBeenCalledWith({
      where: { sequenceId: "seq-1" },
    });
    expect(update).toHaveBeenCalledWith({
      data: expect.objectContaining({
        aiReplySlotClaimedAt: null,
        reservedReply: null,
        status: "UNCERTAIN",
        uncertainReply: "resposta incerta",
        uncertainReplyAt: NOW,
      }),
      where: { id: "seq-1" },
    });
  });

  it("cancelamento de STOP é aplicado uma única vez por mensagem", async () => {
    const receiptState: { sequenceCancelledAt: Date | null } = {
      sequenceCancelledAt: null,
    };
    const sequenceUpsert = vi.fn(async () => ({ id: "seq-1" }));
    const receiptUpsert = vi.fn(async () => ({}));
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      botAiReplySequence: { upsert: sequenceUpsert },
      botAiReplySequenceMessage: { deleteMany: vi.fn(async () => ({})) },
      botInboundReceipt: {
        findUnique: vi.fn(async () => receiptState),
        upsert: receiptUpsert,
      },
    };
    const input = {
      channel: "whatsapp",
      externalId: "stop-1",
      phone: "900000000",
    };
    await cancelBotAiSequence(prismaFor(tx), input);
    expect(sequenceUpsert).toHaveBeenCalledTimes(1);
    expect(receiptUpsert).toHaveBeenCalledTimes(1);
    receiptState.sequenceCancelledAt = new Date();
    await cancelBotAiSequence(prismaFor(tx), input);
    expect(sequenceUpsert).toHaveBeenCalledTimes(1);
    expect(receiptUpsert).toHaveBeenCalledTimes(1);
  });

  it("depois de um reinício, PROCESSING velho volta a PENDING e o claim é atómico", async () => {
    const row = {
      attemptCount: 0,
      dueAt: new Date("2026-01-01T10:00:08.000Z"),
      generation: 3,
      id: "seq-1",
      messages: [],
      status: "PENDING",
    };
    const updateMany = vi
      .fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 });
    const prisma = {
      botAiReplySequence: {
        findMany: vi.fn(async () => [row, { ...row, id: "seq-2" }]),
        updateMany,
      },
    } as never;
    const claimed = await claimDueBotAiSequences(
      prisma,
      new Date("2026-01-01T10:00:09.000Z")
    );
    expect(updateMany.mock.calls[0][0].where.status).toBe("PROCESSING");
    expect(claimed).toHaveLength(2);
    expect(claimed[0].claimToken).not.toBe(claimed[1].claimToken);
    expect(claimed[0].attemptCount).toBe(1);
    expect(updateMany.mock.calls[1][0].where).toEqual(
      expect.objectContaining({ generation: 3, id: "seq-1", status: "PENDING" })
    );
  });

  it("claim perdido por outro poller não processa a sequência", async () => {
    const row = {
      attemptCount: 0,
      dueAt: new Date("2026-01-01T10:00:08.000Z"),
      generation: 3,
      id: "seq-1",
      messages: [],
      status: "PENDING",
    };
    const prisma = {
      botAiReplySequence: {
        findMany: vi.fn(async () => [row]),
        updateMany: vi
          .fn()
          .mockResolvedValueOnce({ count: 0 })
          .mockResolvedValueOnce({ count: 0 }),
      },
    } as never;
    const claimed = await claimDueBotAiSequences(
      prisma,
      new Date("2026-01-01T10:00:09.000Z")
    );
    expect(claimed).toEqual([]);
  });
});
