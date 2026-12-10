import { describe, expect, it, vi } from "vitest";
import {
  BOT_AI_SEQUENCE_MAX_WAIT_MS,
  botAiSequenceConversationKey,
  cancelBotAiSequence,
  claimDueBotAiSequences,
  completeUncertainBotAiSequence,
  enqueueBotAiSequenceMessage,
  exhaustBotAiSequenceGeneration,
  finishBotAiSequenceSuccess,
  requeueBotAiSequenceAwaitingHandoff,
} from "../bot-ai-sequences.js";

const NOW = new Date("2026-01-01T10:00:00.000Z");

function txForNewSequence() {
  const createdSequence = vi.fn(
    async ({ data }: { data: Record<string, unknown> }) => ({
      generation: 1,
      id: "seq-1",
      ...data,
    })
  );
  const createdMessage = vi.fn(
    async (_args: { data: Record<string, unknown> }) => ({ id: "row-1" })
  );
  const tx = {
    botInboundReceipt: { findUnique: vi.fn(), upsert: vi.fn() },
    $executeRaw: vi.fn(async () => 1),
    botAiReplySequence: {
      create: createdSequence,
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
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
    const { createdMessage, createdSequence, tx } = txForNewSequence();
    const result = await enqueueBotAiSequenceMessage(prismaFor(tx), {
      aiCloudAccount: "cloud-a",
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
      aiCloudAccount?: string;
      dueAt: Date;
      maxWaitUntil: Date;
      replyAccount?: string;
      replyTransport?: string;
    };
    expect(data.aiCloudAccount).toBe("cloud-a");
    expect(data.replyAccount).toBe("account-1");
    expect(data.replyTransport).toBe("whatsapp_meta");
    expect(data.dueAt.getTime() - NOW.getTime()).toBe(8000);
    expect(data.maxWaitUntil.getTime() - NOW.getTime()).toBe(
      BOT_AI_SEQUENCE_MAX_WAIT_MS
    );
    expect(createdMessage.mock.calls[0]?.[0].data).toMatchObject({
      senderPhone: "900000000",
      sequenceGeneration: 1,
    });
  });

  it("separa sequências da mesma conversa quando a rota de receção é diferente", async () => {
    const first = txForNewSequence();
    const second = txForNewSequence();
    const base = {
      channel: "whatsapp",
      cancelVersion: 0,
      debounceSeconds: 8,
      messageCreatedAt: NOW,
      now: NOW,
      phone: "900000000",
      text: "texto de teste",
    };
    await enqueueBotAiSequenceMessage(prismaFor(first.tx), {
      ...base,
      externalId: "meta-1",
      replyRoute: { account: "meta-a", transport: "whatsapp_meta" },
    });
    await enqueueBotAiSequenceMessage(prismaFor(second.tx), {
      ...base,
      externalId: "evo-1",
      replyRoute: { account: "evo-a", transport: "evolution" },
    });
    const firstData = first.createdSequence.mock.calls[0][0].data as {
      conversationKey: string;
      inboxConversationKey: string;
    };
    const secondData = second.createdSequence.mock.calls[0][0].data as {
      conversationKey: string;
      inboxConversationKey: string;
    };
    expect(firstData.inboxConversationKey).toBe("whatsapp:351900000000");
    expect(secondData.inboxConversationKey).toBe("whatsapp:351900000000");
    expect(firstData.conversationKey).not.toBe(secondData.conversationKey);
    expect(firstData.conversationKey).toContain(
      "whatsapp:351900000000#bot-ai-route:"
    );
  });

  it("pairing Cloud da sequência ativa é preservada e uma linha terminal adopta a nova", async () => {
    const run = async (status: string) => {
      const existing = {
        aiCloudAccount: "cloud-a",
        attemptCount: 0,
        cancelVersion: 0,
        dueAt: new Date("2026-01-01T10:00:08.000Z"),
        firstMessageAt: NOW,
        generation: 1,
        id: "seq-1",
        maxWaitUntil: new Date("2026-01-01T10:01:00.000Z"),
        processingStartedAt: null,
        status,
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
          findMany: vi.fn(async () => []),
          findFirst: vi.fn(async () => null),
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
        aiCloudAccount: "cloud-b",
        channel: "whatsapp",
        cancelVersion: 0,
        debounceSeconds: 8,
        externalId: `m-${status}`,
        messageCreatedAt: NOW,
        now: NOW,
        phone: "900000000",
        text: "texto de teste",
      });
      return update.mock.calls[0][0].data as Record<string, unknown>;
    };

    const activeData = await run("PENDING");
    const inactiveData = await run("FAILED");
    expect(activeData).not.toHaveProperty("aiCloudAccount");
    expect(inactiveData.aiCloudAccount).toBe("cloud-b");
  });

  it("mensagens de pairings Cloud diferentes não partilham a mesma sequência", async () => {
    const route = { account: "sms-account", transport: "sms_lan" };
    const baseKey = "sms:351900000000";
    const keyA = botAiSequenceConversationKey(baseKey, route, "cloud-a");
    const keyB = botAiSequenceConversationKey(baseKey, route, "cloud-b");
    expect(keyA).not.toBe(keyB);

    const first = txForNewSequence();
    const second = txForNewSequence();
    const base = {
      channel: "sms",
      cancelVersion: 0,
      debounceSeconds: 8,
      messageCreatedAt: NOW,
      now: NOW,
      phone: "900000000",
      replyRoute: route,
      text: "texto de teste",
    };
    await enqueueBotAiSequenceMessage(prismaFor(first.tx), {
      ...base,
      aiCloudAccount: "cloud-a",
      externalId: "m-a",
    });
    await enqueueBotAiSequenceMessage(prismaFor(second.tx), {
      ...base,
      aiCloudAccount: "cloud-b",
      externalId: "m-b",
    });
    expect(first.createdSequence.mock.calls[0][0].data.conversationKey).toBe(
      keyA
    );
    expect(second.createdSequence.mock.calls[0][0].data.conversationKey).toBe(
      keyB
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
        findMany: vi.fn(async () => []),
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
        findMany: vi.fn(async () => []),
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
        findMany: vi.fn(async () => []),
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
    expect(update.mock.calls[0][0].data.pendingAiReplySlotClaimedAt).toBe(
      existing.aiReplySlotClaimedAt
    );
  });

  it("sucesso parcial mantém mensagens não cobertas pendentes", async () => {
    const update = vi.fn(async () => ({}));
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
      botAiReplySequenceMessage: {
        count: vi.fn(async () => 1),
        deleteMany: vi.fn(async () => ({})),
      },
    };
    await finishBotAiSequenceSuccess(prismaFor(tx), {
      claimToken: "token",
      generation: 2,
      processedMessageIds: ["row-1"],
      sequenceId: "seq-1",
    });
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "PENDING" }),
      })
    );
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
      botAiReplySequenceMessage: {
        count: vi.fn(async () => 0),
        deleteMany,
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({})),
      },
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
      where: {
        OR: [{ id: { in: ["row-1"] } }, { submittedGeneration: { not: null } }],
        sequenceId: "seq-1",
      },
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

  it("cancelamento de STOP abrange todos os grupos de rota da conversa", async () => {
    const updateMany = vi.fn(async () => ({ count: 2 }));
    const deleteMany = vi.fn(async () => ({}));
    const create = vi.fn(async () => ({ id: "tomb" }));
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      botAiReplySequence: {
        create,
        findMany: vi.fn(async () => [
          { cancelVersion: 0, id: "seq-meta" },
          { cancelVersion: 0, id: "seq-evo" },
        ]),
        updateMany,
      },
      botAiReplySequenceMessage: { deleteMany },
      botInboundReceipt: {
        findUnique: vi.fn(async () => null),
        upsert: vi.fn(async () => ({})),
      },
    };
    await cancelBotAiSequence(prismaFor(tx), {
      channel: "whatsapp",
      externalId: "stop-1",
      phone: "900000000",
    });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ cancelVersion: 1 }),
        where: { id: { in: ["seq-meta", "seq-evo"] } },
      })
    );
    expect(tx.$executeRaw).toHaveBeenCalledTimes(3);
    expect(deleteMany).toHaveBeenCalledWith({
      where: { sequenceId: { in: ["seq-meta", "seq-evo"] } },
    });
    expect(create).not.toHaveBeenCalled();
  });

  it("cancelamento de STOP é aplicado uma única vez por mensagem", async () => {
    const receiptState: { sequenceCancelledAt: Date | null } = {
      sequenceCancelledAt: null,
    };
    const sequenceCreate = vi.fn(
      async (_args: { data: Record<string, unknown> }) => ({ id: "seq-1" })
    );
    const receiptUpsert = vi.fn(async () => ({}));
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      botAiReplySequence: {
        create: sequenceCreate,
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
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
    expect(sequenceCreate).toHaveBeenCalledTimes(3);
    expect(
      sequenceCreate.mock.calls.map(([args]) => args.data.conversationKey)
    ).toEqual([
      "evolution:351900000000",
      "sms:351900000000",
      "whatsapp:351900000000",
    ]);
    expect(receiptUpsert).toHaveBeenCalledTimes(1);
    receiptState.sequenceCancelledAt = new Date();
    await cancelBotAiSequence(prismaFor(tx), input);
    expect(sequenceCreate).toHaveBeenCalledTimes(3);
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
    expect(updateMany.mock.calls[0][0].data).toEqual({
      claimToken: null,
      processingStartedAt: null,
      status: "PENDING",
    });
    expect(updateMany.mock.calls[0][0].where.status).toBe("PROCESSING");
    expect(
      updateMany.mock.calls[0][0].where.processingStartedAt.lt.getTime()
    ).toBe(new Date("2026-01-01T09:58:09.000Z").getTime());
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
  it("espera por handoff anterior repõe o orçamento e usa backoff", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    await requeueBotAiSequenceAwaitingHandoff(
      { botAiReplySequence: { updateMany } } as never,
      {
        claimToken: "token",
        generation: 2,
        retryAt: new Date(NOW.getTime() + 10_000),
        sequenceId: "seq-1",
      }
    );
    expect(updateMany).toHaveBeenCalledWith({
      data: {
        attemptCount: 0,
        claimToken: null,
        dueAt: new Date(NOW.getTime() + 10_000),
        processingStartedAt: null,
        status: "PENDING",
      },
      where: {
        generation: 2,
        claimToken: "token",
        id: "seq-1",
        status: "PROCESSING",
      },
    });
  });

  it("se a geração avançar durante a espera do handoff, o claim é libertado sem mudar o prazo", async () => {
    const updateMany = vi
      .fn()
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });
    await requeueBotAiSequenceAwaitingHandoff(
      { botAiReplySequence: { updateMany } } as never,
      {
        claimToken: "token",
        generation: 2,
        retryAt: new Date(NOW.getTime() + 10_000),
        sequenceId: "seq-1",
      }
    );
    expect(updateMany).toHaveBeenNthCalledWith(2, {
      data: { claimToken: null, processingStartedAt: null, status: "PENDING" },
      where: { id: "seq-1", claimToken: "token", status: "PROCESSING" },
    });
  });

  it("esgotamento com tudo coberto fica terminal FAILED em vez de voltar já a PENDING", async () => {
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
      botAiReplySequenceMessage: {
        count: vi.fn(async () => 0),
        deleteMany,
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({})),
      },
    };
    await exhaustBotAiSequenceGeneration(prismaFor(tx), {
      claimToken: "token",
      generation: 2,
      now: NOW,
      exhaustedMessageIds: ["row-1"],
      sequenceId: "seq-1",
    });
    expect(deleteMany).toHaveBeenCalledWith({
      where: {
        OR: [
          {
            id: { in: ["row-1"] },
            submissionRejectedAt: null,
          },
          {
            id: { in: ["row-1"] },
            submissionRecoveryAt: { not: null },
          },
          {
            submissionRejectedAt: null,
            submittedGeneration: { not: null },
          },
        ],
        sequenceId: "seq-1",
      },
    });
    expect(update).toHaveBeenCalledWith({
      data: expect.objectContaining({
        processedAt: NOW,
        status: "FAILED",
      }),
      where: { id: "seq-1" },
    });
  });

  it("várias passagens sem mensagens novas não reciclam o mesmo trabalho", async () => {
    const sequence = {
      claimToken: "token",
      generation: 2,
      id: "seq-1",
      status: "PROCESSING",
    };
    const rows = [
      {
        id: "row-1",
        submissionRejectedAt: null as Date | null,
        submittedGeneration: null as number | null,
      },
    ];
    const deleteMany = vi.fn(
      ({ where }: { where: { OR: Record<string, unknown>[] } }) => {
        const matches = (row: (typeof rows)[number]) =>
          where.OR.some((clause) => {
            const ids = (clause.id as { in?: string[] } | undefined)?.in;
            if (
              ids?.includes(row.id) &&
              clause.submissionRejectedAt === null &&
              row.submissionRejectedAt === null
            ) {
              return true;
            }
            return Boolean(
              clause.submittedGeneration &&
                clause.submissionRejectedAt === null &&
                row.submissionRejectedAt === null &&
                row.submittedGeneration != null
            );
          });
        const before = rows.length;
        for (let index = rows.length - 1; index >= 0; index--) {
          if (matches(rows[index])) {
            rows.splice(index, 1);
          }
        }
        return Promise.resolve({ count: before - rows.length });
      }
    );
    const update = vi.fn(({ data }: { data: Record<string, unknown> }) => {
      Object.assign(sequence, data);
      return Promise.resolve(sequence);
    });
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      botAiReplySequence: {
        findUnique: vi.fn(async () => ({ ...sequence })),
        update,
      },
      botAiReplySequenceMessage: {
        count: vi.fn(async () => rows.length),
        deleteMany,
        findMany: vi.fn(async () =>
          rows
            .filter((row) => row.submissionRejectedAt != null)
            .map((row) => ({
              id: row.id,
              submissionRejectedAt: row.submissionRejectedAt,
            }))
        ),
        updateMany: vi.fn(async () => ({})),
      },
    };
    const input = {
      claimToken: "token",
      generation: 2,
      now: NOW,
      exhaustedMessageIds: ["row-1"],
      sequenceId: "seq-1",
    };

    await exhaustBotAiSequenceGeneration(prismaFor(tx), input);
    await exhaustBotAiSequenceGeneration(prismaFor(tx), input);

    expect(rows).toHaveLength(0);
    expect(sequence.status).toBe("FAILED");
    expect(deleteMany).toHaveBeenCalledTimes(1);
  });

  it("esgotamento preserva uma rejeição definitiva para a sua nova tentativa", async () => {
    const update = vi.fn(async () => ({}));
    const messageUpdateMany = vi.fn(async () => ({}));
    const rejectedAt = new Date("2026-01-01T10:04:00.000Z");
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
      botAiReplySequenceMessage: {
        // O filtro exclui `submissionRejectedAt != null`; a linha fica e a
        // contagem real continua 1 mesmo estando no snapshot esgotado.
        count: vi.fn(async () => 1),
        deleteMany: vi.fn(async () => ({})),
        findMany: vi.fn(async () => [
          { id: "row-rejected", submissionRejectedAt: rejectedAt },
        ]),
        updateMany: messageUpdateMany,
      },
    };

    await exhaustBotAiSequenceGeneration(prismaFor(tx), {
      claimToken: "token",
      generation: 2,
      now: NOW,
      exhaustedMessageIds: ["row-rejected"],
      sequenceId: "seq-1",
    });

    expect(rejectedAt).toBeInstanceOf(Date);
    expect(messageUpdateMany).toHaveBeenCalledWith({
      data: {
        submissionRejectedAt: null,
        submissionRecoveryAt: NOW,
      },
      where: {
        id: "row-rejected",
        sequenceId: "seq-1",
        submissionRejectedAt: rejectedAt,
        submissionRecoveryAt: null,
      },
    });
    expect(update).toHaveBeenCalledWith({
      data: expect.objectContaining({
        attemptCount: 0,
        generation: { increment: 1 },
        status: "PENDING",
      }),
      where: { id: "seq-1" },
    });
  });

  it("rejeição consumida não recicla orçamento depois de falhas antes do envio", async () => {
    const rejectedAt = new Date("2026-01-01T10:04:00.000Z");
    const sequence = {
      claimToken: "token",
      generation: 2,
      id: "seq-1",
      status: "PROCESSING",
    };
    const rows = [
      {
        id: "row-rejected",
        submissionRecoveryAt: null as Date | null,
        submissionRejectedAt: rejectedAt as Date | null,
        submittedGeneration: null as number | null,
      },
    ];
    const deleteMany = vi.fn(() => {
      const before = rows.length;
      for (let index = rows.length - 1; index >= 0; index--) {
        if (
          rows[index].submissionRejectedAt === null ||
          rows[index].submissionRecoveryAt != null
        ) {
          rows.splice(index, 1);
        }
      }
      return Promise.resolve({ count: before - rows.length });
    });
    const updateMany = vi.fn(
      ({
        data,
        where,
      }: {
        data: {
          submissionRejectedAt: Date | null;
          submissionRecoveryAt: Date | null;
        };
        where: { id: string; submissionRejectedAt: Date };
      }) => {
        const row = rows.find(
          (candidate) =>
            candidate.id === where.id &&
            candidate.submissionRejectedAt?.getTime() ===
              where.submissionRejectedAt.getTime()
        );
        if (row) {
          row.submissionRejectedAt = data.submissionRejectedAt;
          row.submissionRecoveryAt = data.submissionRecoveryAt;
        }
        return Promise.resolve({ count: row ? 1 : 0 });
      }
    );
    const update = vi.fn(({ data }: { data: Record<string, unknown> }) => {
      const { generation, ...rest } = data;
      Object.assign(sequence, rest);
      const increment = (generation as { increment?: number } | undefined)
        ?.increment;
      if (typeof increment === "number") {
        sequence.generation += increment;
      }
      return Promise.resolve(sequence);
    });
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      botAiReplySequence: {
        findUnique: vi.fn(async () => ({ ...sequence })),
        update,
      },
      botAiReplySequenceMessage: {
        count: vi.fn(async () => rows.length),
        deleteMany,
        findMany: vi.fn(async () =>
          rows
            .filter((row) => row.submissionRejectedAt != null)
            .map((row) => ({
              id: row.id,
              submissionRecoveryAt: row.submissionRecoveryAt,
              submissionRejectedAt: row.submissionRejectedAt,
            }))
        ),
        updateMany,
      },
    };

    await exhaustBotAiSequenceGeneration(prismaFor(tx), {
      claimToken: "token",
      generation: 2,
      now: NOW,
      exhaustedMessageIds: ["row-rejected"],
      sequenceId: "seq-1",
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].submissionRejectedAt).toBeNull();
    expect(rows[0].submissionRecoveryAt).toEqual(NOW);
    expect(sequence).toMatchObject({ generation: 3, status: "PENDING" });

    sequence.claimToken = "token";
    sequence.status = "PROCESSING";
    await exhaustBotAiSequenceGeneration(prismaFor(tx), {
      claimToken: "token",
      generation: 3,
      now: NOW,
      exhaustedMessageIds: ["row-rejected"],
      sequenceId: "seq-1",
    });

    expect(rows).toHaveLength(0);
    expect(sequence.status).toBe("FAILED");
  });

  it("uma segunda rejeição depois da recuperação usada não ganha outra geração", async () => {
    const update = vi.fn(async () => ({}));
    const rejectedAgainAt = new Date("2026-01-01T10:08:00.000Z");
    const rows = [
      {
        id: "row-rejected",
        submissionRecoveryAt: new Date("2026-01-01T10:04:00.000Z"),
        submissionRejectedAt: rejectedAgainAt,
      },
    ];
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      botAiReplySequence: {
        findUnique: vi.fn(async () => ({
          claimToken: "token",
          generation: 3,
          id: "seq-1",
          status: "PROCESSING",
        })),
        update,
      },
      botAiReplySequenceMessage: {
        count: vi.fn(async () => rows.length),
        deleteMany: vi.fn(
          ({ where }: { where: { OR: Record<string, unknown>[] } }) => {
            const recoveredClause = where.OR.some((clause) => {
              const ids = (clause.id as { in?: string[] } | undefined)?.in;
              return Boolean(
                ids?.includes("row-rejected") &&
                  clause.submissionRecoveryAt &&
                  typeof clause.submissionRecoveryAt === "object" &&
                  "not" in clause.submissionRecoveryAt
              );
            });
            if (recoveredClause) {
              rows.length = 0;
            }
            return Promise.resolve({ count: recoveredClause ? 1 : 0 });
          }
        ),
        findMany: vi.fn(async () => rows.map((row) => ({ ...row }))),
        updateMany: vi.fn(async () => ({})),
      },
    };

    await exhaustBotAiSequenceGeneration(prismaFor(tx), {
      claimToken: "token",
      generation: 3,
      now: NOW,
      exhaustedMessageIds: ["row-rejected"],
      sequenceId: "seq-1",
    });

    expect(update).toHaveBeenCalledWith({
      data: expect.objectContaining({
        processedAt: NOW,
        status: "FAILED",
      }),
      where: { id: "seq-1" },
    });
    expect(update).not.toHaveBeenCalledWith({
      data: expect.objectContaining({ status: "PENDING" }),
      where: { id: "seq-1" },
    });
  });

  it("esgotamento preserva só mensagens chegadas depois do snapshot, com orçamento próprio", async () => {
    const update = vi.fn(async () => ({}));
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
      botAiReplySequenceMessage: {
        count: vi.fn(async () => 1),
        deleteMany: vi.fn(async () => ({})),
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({})),
      },
    };
    await exhaustBotAiSequenceGeneration(prismaFor(tx), {
      claimToken: "token",
      generation: 2,
      now: NOW,
      exhaustedMessageIds: ["row-covered", "row-old"],
      sequenceId: "seq-1",
    });
    expect(tx.botAiReplySequenceMessage.deleteMany).toHaveBeenCalledWith({
      where: {
        OR: [
          {
            id: { in: ["row-covered", "row-old"] },
            submissionRejectedAt: null,
          },
          {
            id: { in: ["row-covered", "row-old"] },
            submissionRecoveryAt: { not: null },
          },
          {
            submissionRejectedAt: null,
            submittedGeneration: { not: null },
          },
        ],
        sequenceId: "seq-1",
      },
    });
    expect(update).toHaveBeenCalledWith({
      data: expect.objectContaining({
        attemptCount: 0,
        claimToken: null,
        dueAt: new Date(NOW.getTime() + 30_000),
        generation: { increment: 1 },
        processingStartedAt: null,
        reservedGeneration: null,
        reservedReply: null,
        status: "PENDING",
      }),
      where: { id: "seq-1" },
    });
  });
});
