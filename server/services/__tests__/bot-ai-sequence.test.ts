import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  askBotAi: vi.fn(),
  cancelBotAiSequenceInTransaction: vi.fn(async () => undefined),
  claimDueBotAiSequences: vi.fn(),
  completeUncertainBotAiSequence: vi.fn(async () => undefined),
  enqueueBotAiSequenceMessage: vi.fn(async () => "enqueued" as const),
  exhaustBotAiSequenceGeneration: vi.fn(async () => undefined),
  finishBotAiSequenceSuccess: vi.fn(async () => undefined),
  probeBotRules: vi.fn(),
  recordInboundMessage: vi.fn(async () => ({
    conversationId: "conv-1",
    created: true,
    messageId: "inbox-m1",
  })),
  recordOutboundMessage: vi.fn(async () => ({
    conversationId: "conv-1",
    created: true,
    messageId: "out-1",
  })),
  requeueBotAiSequence: vi.fn(async () => undefined),
  requeueBotAiSequenceAwaitingHandoff: vi.fn(async () => undefined),
  requeueInterruptedBotAiSequence: vi.fn(async () => undefined),
}));

vi.mock("../bot-ai.js", () => ({
  askBotAi: mocks.askBotAi,
  probeBotRules: mocks.probeBotRules,
}));
vi.mock("../bot-ai-sequences.js", () => ({
  botAiCloudPairingAccount: vi.fn(() => "cloud-account"),
  readCancellationVersion: vi.fn(async () => 0),
  cancelBotAiSequenceInTransaction: mocks.cancelBotAiSequenceInTransaction,
  claimDueBotAiSequences: mocks.claimDueBotAiSequences,
  completeUncertainBotAiSequence: mocks.completeUncertainBotAiSequence,
  enqueueBotAiSequenceMessage: mocks.enqueueBotAiSequenceMessage,
  exhaustBotAiSequenceGeneration: mocks.exhaustBotAiSequenceGeneration,
  finishBotAiSequenceSuccess: mocks.finishBotAiSequenceSuccess,
  requeueBotAiSequence: mocks.requeueBotAiSequence,
  requeueBotAiSequenceAwaitingHandoff:
    mocks.requeueBotAiSequenceAwaitingHandoff,
  requeueInterruptedBotAiSequence: mocks.requeueInterruptedBotAiSequence,
}));
vi.mock("../inbox.service.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../inbox.service.js")>();
  return {
    ...original,
    recordInboundMessage: mocks.recordInboundMessage,
    recordOutboundMessage: mocks.recordOutboundMessage,
  };
});

import type { BotReplyCtx, InboundMessage } from "../bot-intents.js";
import {
  handleInboundMessage,
  processClaimedBotAiSequence,
  retryClaimedBotAiSequence,
} from "../bot-intents.js";

const PHONE = "351900000000";

interface ReceiptWhere {
  channel_externalId: { channel: string; externalId: string };
}

function makePrisma() {
  const receipts = new Map<string, Record<string, unknown>>();
  const prisma = {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(
      async (): Promise<{ id: string; name: string; phone: string }[]> => []
    ),
    $transaction: vi.fn(async (fn) => fn(prisma)),
    auditLog: {
      findFirst: vi.fn(
        async (): Promise<Record<string, unknown> | null> => null
      ),
    },
    botAiReplySequence: {
      updateMany: vi.fn(async () => ({ count: 1 })),
      update: vi.fn(async () => ({})),
      findUnique: vi.fn(async () => ({
        aiReplySlotClaimedAt: null as Date | null,
        pendingAiReplySlotClaimedAt: null as Date | null,
        pendingAiReplySlotGeneration: null as number | null,
        claimToken: "token",
        generation: 1,
        status: "PROCESSING",
      })),
    },
    botAiReplySequenceMessage: {
      findMany: vi.fn(async () => [{ sequenceId: "seq-1" }]),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    botInboundReceipt: {
      findUnique: vi.fn(({ where }: { where: ReceiptWhere }) => {
        const key = `${where.channel_externalId.channel}:${where.channel_externalId.externalId}`;
        return Promise.resolve(receipts.get(key) ?? null);
      }),
      updateMany: vi.fn(
        ({
          data,
          where,
        }: {
          data: Record<string, unknown>;
          where: {
            channel: string;
            externalId: string;
            replyDoneAt: null;
            replyFailedAt: null;
            replySubmittedAt: { not: null };
          };
        }) => {
          const key = `${where.channel}:${where.externalId}`;
          const current = receipts.get(key);
          if (
            data.handoffRetryCount &&
            typeof data.handoffRetryCount === "object"
          ) {
            const retryCount =
              typeof current?.handoffRetryCount === "number"
                ? current.handoffRetryCount
                : 0;
            const matchesRetry = Boolean(
              current &&
                current.handoffPendingAt != null &&
                current.handoffCompletedAt == null &&
                retryCount < 5
            );
            if (matchesRetry) {
              receipts.set(key, {
                ...current,
                handoffRetryCount: retryCount + 1,
              });
            }
            return Promise.resolve({ count: matchesRetry ? 1 : 0 });
          }
          const matches = Boolean(
            current &&
              current.replyDoneAt == null &&
              current.replyFailedAt == null &&
              current.replySubmittedAt != null
          );
          if (matches) {
            receipts.set(key, { ...current, ...data });
          }
          return Promise.resolve({ count: matches ? 1 : 0 });
        }
      ),
      upsert: vi.fn(
        ({
          create,
          update,
          where,
        }: {
          create: Record<string, unknown>;
          update: Record<string, unknown>;
          where: ReceiptWhere;
        }) => {
          const key = `${where.channel_externalId.channel}:${where.channel_externalId.externalId}`;
          const next = { ...(receipts.get(key) ?? create), ...update };
          receipts.set(key, next);
          return Promise.resolve(next);
        }
      ),
    },
    businessMessage: {
      findFirst: vi.fn(
        async (_args: {
          where?: { externalId?: string };
        }): Promise<Record<string, unknown> | null> => null
      ),
      findMany: vi.fn(async () => []),
    },
    customer: { update: vi.fn(async () => ({})) },
    inboxConversation: {
      findUnique: vi.fn(
        async (): Promise<{
          aiPausedAt: Date | null;
          aiReplyCount: number;
          escalatedAt: Date | null;
          id: string;
        } | null> => ({
          aiPausedAt: null,
          aiReplyCount: 0,
          escalatedAt: null,
          id: "conv-1",
        })
      ),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    job: { findMany: vi.fn(async () => []) },
    jobQuote: {
      findUnique: vi.fn(
        async (): Promise<Record<string, unknown> | null> => null
      ),
    },
    shopSettings: { findUnique: vi.fn(async () => ({ countryCode: "PT" })) },
  };
  return Object.assign(prisma, { receipts });
}

function makeCtx(prisma: ReturnType<typeof makePrisma>, debounce = 8) {
  const ctx: BotReplyCtx = {
    ai: {
      apiUrl: "http://cloud",
      cloudShopId: "shop-1",
      avgRepairDaysAfterPart: 1,
      botInfoText: null,
      channel: "whatsapp",
      enabled: true,
      maxRepliesPerConv: 15,
      module: "whatsapp-bot",
      modules: ["whatsapp-bot", "ai-inbox"],
      replyDebounceSeconds: debounce,
      token: "tok",
    },
    currency: "EUR",
    inbox: { channel: "whatsapp", enabled: true },
    log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } as never,
    notifyCtx: undefined,
    prisma: prisma as never,
    shopLabel: "Loja de teste",
  };
  return ctx;
}

function inbound(text: string, id: string): InboundMessage {
  return {
    createdAt: "2026-01-01T10:00:00.000Z",
    fromPhone: PHONE,
    id,
    messageType: "text",
    text,
  };
}

const transport = () => ({
  channelLabel: "WhatsApp",
  send: vi.fn(async () => true),
});

function claimedSequence(texts: string[]) {
  return {
    aiCloudAccount: null,
    aiReplySlotClaimedAt: null,
    pendingAiReplySlotClaimedAt: null,
    pendingAiReplySlotGeneration: null,
    claimToken: "token",
    reservedReply: null,
    reservedGeneration: null,
    cancelVersion: 0,
    attemptCount: 1,
    channel: "whatsapp",
    conversationKey: `whatsapp:${PHONE}`,
    createdAt: new Date("2026-01-01T10:00:00.000Z"),
    dueAt: new Date("2026-01-01T10:00:08.000Z"),
    firstMessageAt: new Date("2026-01-01T10:00:00.000Z"),
    generation: 1,
    id: "seq-1",
    inboxConversationKey: `whatsapp:${PHONE}`,
    lastMessageAt: new Date("2026-01-01T10:00:02.000Z"),
    maxWaitUntil: new Date("2026-01-01T10:01:00.000Z"),
    messages: texts.map((text, index) => ({
      channel: "whatsapp",
      createdAt: new Date(`2026-01-01T10:00:0${index}.000Z`),
      externalId: `m${index + 1}`,
      id: `row-${index + 1}`,
      inboxMessageId: `inbox-m${index + 1}`,
      messageCreatedAt: new Date(`2026-01-01T10:00:0${index}.000Z`),
      senderPhone: PHONE as string | null,
      sequenceGeneration: 1 as number | null,
      submissionRecoveryAt: null as Date | null,
      submissionRejectedAt: null as Date | null,
      submittedExternalId: null as string | null,
      submittedGeneration: null as number | null,
      sequenceId: "seq-1",
      text,
    })),
    phone: PHONE,
    processedAt: null,
    processingStartedAt: new Date("2026-01-01T10:00:08.000Z"),
    replyAccount: null,
    replyTransport: null,
    status: "PROCESSING",
    uncertainReply: null,
    uncertainReplyAt: null,
    updatedAt: new Date("2026-01-01T10:00:08.000Z"),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.probeBotRules.mockResolvedValue("none");
  mocks.enqueueBotAiSequenceMessage.mockResolvedValue("enqueued");
});

describe("espera da IA por sequências", () => {
  it("três mensagens seguidas ficam na sequência sem resposta imediata da IA", async () => {
    const prisma = makePrisma();
    const ctx = makeCtx(prisma);
    for (const [index, text] of ["m-a", "m-b", "m-c"].entries()) {
      const result = await handleInboundMessage(
        ctx,
        inbound(text, `m${index + 1}`),
        transport()
      );
      expect(result?.sent).toBe(true);
      expect(result?.reply.text).toBe("");
    }
    expect(mocks.enqueueBotAiSequenceMessage).toHaveBeenCalledTimes(3);
    const firstEnqueueInput = (
      mocks.enqueueBotAiSequenceMessage.mock.calls[0] as unknown[]
    )[1] as Record<string, unknown>;
    expect(firstEnqueueInput).toMatchObject({
      aiCloudAccount: expect.any(String),
    });
    expect(mocks.askBotAi).not.toHaveBeenCalled();
  });

  it("o worker agrega a sequência numa única resposta e conta uma só vez no AT2", async () => {
    const prisma = makePrisma();
    const ctx = makeCtx(prisma);
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "resposta única",
      via: "ia",
    });
    const send = vi.fn(async () => true);
    await processClaimedBotAiSequence(
      ctx,
      claimedSequence(["m-a https://secret.test", "m-b", "m-c"]),
      {
        channelLabel: "WhatsApp",
        send,
      }
    );
    expect(mocks.askBotAi).toHaveBeenCalledTimes(1);
    const input = mocks.askBotAi.mock.calls[0][2];
    expect(input.userText).toBe("m-c");
    expect(input.history).toEqual([
      { content: "m-a [link]", role: "user" },
      { content: "m-b", role: "user" },
    ]);
    expect(send).toHaveBeenCalledTimes(1);
    // Lock da sequência + único UPDATE atomico da conversa: uma reserva
    // AT2 para a sequência inteira.
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
    expect(mocks.finishBotAiSequenceSuccess).toHaveBeenCalledTimes(1);
  });

  it("consome só a versão exata do marcador de rejeição do snapshot", async () => {
    const prisma = makePrisma();
    const rejectedAt = new Date("2026-01-01T10:00:30.000Z");
    const sequence = claimedSequence(["pergunta antiga", "pergunta nova"]);
    sequence.messages[0].submissionRejectedAt = rejectedAt;
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "resposta única",
      via: "ia",
    });
    await processClaimedBotAiSequence(makeCtx(prisma), sequence, {
      channelLabel: "WhatsApp",
      send: vi.fn(async () => true),
    });
    const updateManyCalls = prisma.botAiReplySequenceMessage.updateMany.mock
      .calls as unknown as [
      {
        data?: Record<string, unknown>;
        where?: Record<string, unknown>;
      },
    ][];
    const exactConsumeCalls = updateManyCalls.filter(
      ([args]) =>
        args.where &&
        typeof args.where === "object" &&
        "submissionRejectedAt" in args.where &&
        args.where.submissionRejectedAt instanceof Date
    );
    expect(exactConsumeCalls).toHaveLength(1);
    expect(exactConsumeCalls[0][0]).toMatchObject({
      data: {
        submissionRejectedAt: null,
        submissionRecoveryAt: expect.any(Date),
      },
      where: {
        id: "row-1",
        sequenceId: "seq-1",
        submissionRejectedAt: rejectedAt,
        submittedExternalId: null,
        submittedGeneration: null,
      },
    });
    expect(exactConsumeCalls[0]?.[0].where?.id).not.toBe("row-2");
    expect(
      updateManyCalls.some(
        ([args]) =>
          args.where &&
          typeof args.where === "object" &&
          "submissionRejectedAt" in args.where &&
          typeof args.where.submissionRejectedAt === "object" &&
          args.where.submissionRejectedAt !== null &&
          !(args.where.submissionRejectedAt instanceof Date)
      )
    ).toBe(false);
  });

  it("handoff anterior por concluir não esgota nem apaga perguntas novas", async () => {
    const prisma = makePrisma();
    prisma.receipts.set("whatsapp:bot-ai-sequence:seq-1:1", {
      handoffCompletedAt: null,
      handoffPendingAt: new Date("2026-01-01T10:00:20.000Z"),
      jobCode: null,
      jobId: null,
      replyDoneAt: new Date("2026-01-01T10:00:19.000Z"),
      replyFailedAt: null,
      replySubmittedAt: new Date("2026-01-01T10:00:18.000Z"),
      silentReply: false,
    });
    prisma.inboxConversation.update.mockRejectedValue(new Error("inbox down"));
    const sequence = claimedSequence(["pergunta antiga", "pergunta nova"]);
    sequence.generation = 2;
    sequence.messages[0].submittedGeneration = 1;
    const send = vi.fn(async () => true);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await processClaimedBotAiSequence(makeCtx(prisma), sequence, {
        channelLabel: "WhatsApp",
        send,
      });
    }
    expect(mocks.requeueBotAiSequenceAwaitingHandoff).toHaveBeenCalledTimes(2);
    expect(mocks.requeueBotAiSequence).not.toHaveBeenCalled();
    expect(mocks.exhaustBotAiSequenceGeneration).not.toHaveBeenCalled();
    expect(mocks.askBotAi).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(mocks.finishBotAiSequenceSuccess).not.toHaveBeenCalled();
  });

  it("prova outbound SENT com handoff falhado usa o caminho de retry do handoff", async () => {
    const prisma = makePrisma();
    prisma.receipts.set("whatsapp:bot-ai-sequence:seq-1:1", {
      handoffCompletedAt: null,
      handoffPendingAt: new Date("2026-01-01T10:00:20.000Z"),
      handoffRetryCount: 0,
      jobCode: null,
      jobId: null,
      replyDoneAt: null,
      replyFailedAt: null,
      replySubmittedAt: new Date("2026-01-01T10:00:18.000Z"),
      silentReply: false,
    });
    prisma.businessMessage.findFirst.mockResolvedValueOnce({ id: "out-1" });
    prisma.inboxConversation.update.mockRejectedValue(new Error("inbox down"));
    const sequence = claimedSequence(["pergunta antiga", "pergunta nova"]);
    sequence.generation = 2;
    sequence.messages[0].submittedGeneration = 1;

    await processClaimedBotAiSequence(makeCtx(prisma), sequence, {
      channelLabel: "WhatsApp",
      send: vi.fn(async () => true),
    });

    expect(mocks.requeueBotAiSequenceAwaitingHandoff).toHaveBeenCalledTimes(1);
    expect(mocks.exhaustBotAiSequenceGeneration).not.toHaveBeenCalled();
    expect(mocks.askBotAi).not.toHaveBeenCalled();
  });

  it("depois de cinco recuperações o handoff fica para reconciliação sem prender perguntas novas", async () => {
    const prisma = makePrisma();
    prisma.receipts.set("whatsapp:bot-ai-sequence:seq-1:1", {
      handoffCompletedAt: null,
      handoffPendingAt: new Date("2026-01-01T10:00:20.000Z"),
      handoffRetryCount: 0,
      jobCode: null,
      jobId: null,
      replyDoneAt: new Date("2026-01-01T10:00:19.000Z"),
      replyFailedAt: null,
      replySubmittedAt: new Date("2026-01-01T10:00:18.000Z"),
      silentReply: false,
    });
    prisma.inboxConversation.update.mockRejectedValue(new Error("inbox down"));
    prisma.botAiReplySequence.findUnique.mockImplementation(async () => ({
      aiReplySlotClaimedAt: null as Date | null,
      pendingAiReplySlotClaimedAt: null as Date | null,
      pendingAiReplySlotGeneration: null as number | null,
      claimToken: "token",
      generation: 2,
      status: "PROCESSING",
    }));
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "resposta à pergunta nova",
      via: "ia",
    });
    const sequence = claimedSequence(["pergunta antiga", "pergunta nova"]);
    sequence.generation = 2;
    sequence.messages[0].submittedGeneration = 1;
    const send = vi.fn(async () => true);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await processClaimedBotAiSequence(makeCtx(prisma), sequence, {
        channelLabel: "WhatsApp",
        send,
      });
    }
    expect(mocks.requeueBotAiSequenceAwaitingHandoff).toHaveBeenCalledTimes(5);
    expect(mocks.askBotAi).not.toHaveBeenCalled();

    await processClaimedBotAiSequence(makeCtx(prisma), sequence, {
      channelLabel: "WhatsApp",
      send,
    });

    expect(mocks.requeueBotAiSequenceAwaitingHandoff).toHaveBeenCalledTimes(5);
    expect(mocks.askBotAi).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(mocks.exhaustBotAiSequenceGeneration).not.toHaveBeenCalled();
  });

  it("um cancelamento antes da chamada Cloud impede o arranque do pedido", async () => {
    const prisma = makePrisma();
    const sequence = claimedSequence(["pergunta nova"]);
    const beforeAiCall = vi.fn(() =>
      Promise.reject(new Error("Deferred AI sequence no longer owned"))
    );

    await expect(
      processClaimedBotAiSequence(
        makeCtx(prisma),
        sequence,
        {
          channelLabel: "WhatsApp",
          send: vi.fn(async () => true),
        },
        beforeAiCall
      )
    ).rejects.toThrow("Deferred AI sequence no longer owned");

    expect(beforeAiCall).toHaveBeenCalledTimes(1);
    expect(mocks.askBotAi).not.toHaveBeenCalled();
  });

  it("reutiliza uma reserva AT2 transferida sem cobrar a conversa outra vez", async () => {
    const prisma = makePrisma();
    const claimedAt = new Date("2026-01-01T10:00:07.000Z");
    prisma.botAiReplySequence.findUnique.mockImplementation(async () => ({
      aiReplySlotClaimedAt: claimedAt,
      pendingAiReplySlotClaimedAt: null,
      pendingAiReplySlotGeneration: null,
      claimToken: "token",
      generation: 1,
      status: "PROCESSING",
    }));
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "resposta substituta",
      via: "ia",
    });
    const send = vi.fn(async () => true);
    await processClaimedBotAiSequence(
      makeCtx(prisma),
      {
        ...claimedSequence(["m-a", "m-b"]),
        aiReplySlotClaimedAt: claimedAt,
      },
      { channelLabel: "WhatsApp", send }
    );
    expect(send).toHaveBeenCalledWith("resposta substituta");
    // Só o lock FOR UPDATE: sem nova reserva atómica na conversa.
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    expect(prisma.botAiReplySequence.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ aiReplySlotClaimedAt: claimedAt }),
      })
    );
  });

  it("repitição depois de crash antes da submissão ao transporte volta a enviar", async () => {
    const prisma = makePrisma();
    prisma.botInboundReceipt.findUnique.mockResolvedValueOnce({
      replyStartedAt: new Date(),
      replyDoneAt: null,
      replySubmittedAt: null,
    });
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "resposta recuperada",
      via: "ia",
    });
    const t = transport();
    await processClaimedBotAiSequence(
      makeCtx(prisma),
      claimedSequence(["hello"]),
      t
    );
    expect(t.send).toHaveBeenCalledWith("resposta recuperada");
    expect(mocks.finishBotAiSequenceSuccess).toHaveBeenCalledOnce();
  });

  it("submissão incerta ao transporte não duplica a resposta", async () => {
    const prisma = makePrisma();
    prisma.botInboundReceipt.findUnique.mockResolvedValueOnce({
      replyStartedAt: new Date(),
      replyDoneAt: null,
      replySubmittedAt: new Date(),
    });
    const t = transport();
    await processClaimedBotAiSequence(
      makeCtx(prisma),
      claimedSequence(["hello"]),
      t
    );
    expect(mocks.askBotAi).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
    expect(mocks.finishBotAiSequenceSuccess).toHaveBeenCalledOnce();
  });

  it("falha persistida limpa a submissão anterior sem esconder crash incerto", async () => {
    const prisma = makePrisma();
    prisma.botInboundReceipt.findUnique.mockResolvedValueOnce({
      replyFailedAt: new Date("2026-01-01T10:00:20.000Z"),
      replyDoneAt: null,
      replyStartedAt: null,
      replySubmittedAt: new Date("2026-01-01T10:00:19.000Z"),
    });
    const send = vi.fn(async () => false);
    await processClaimedBotAiSequence(
      makeCtx(prisma),
      {
        ...claimedSequence(["hello"]),
        aiReplySlotClaimedAt: new Date("2026-01-01T10:00:07.000Z"),
        reservedGeneration: 1,
        reservedReply: JSON.stringify({
          customerName: null,
          escalate: false,
          jobId: null,
          text: "resposta reservada",
          via: "ia",
        }),
      },
      { channelLabel: "WhatsApp", send }
    );
    expect(send).toHaveBeenCalledWith("resposta reservada");
    const failureWrite = prisma.botInboundReceipt.upsert.mock.calls
      .map(([args]) => args.update as Record<string, unknown>)
      .filter((update) => update.replyFailedAt instanceof Date)
      .at(-1);
    expect(failureWrite).toMatchObject({ replySubmittedAt: null });
    expect(prisma.botAiReplySequenceMessage.updateMany).toHaveBeenCalledWith({
      data: {
        submissionRejectedAt: expect.any(Date),
        submittedExternalId: null,
        submittedGeneration: null,
      },
      where: {
        id: { in: ["row-1"] },
        submittedExternalId: "bot-ai-sequence:seq-1:1",
      },
    });
    expect(mocks.requeueBotAiSequence).toHaveBeenCalledOnce();
  });

  it("entrega incerta preserva a submissão e não repete automaticamente", async () => {
    const prisma = makePrisma();
    const submittedAt = new Date("2026-01-01T10:00:19.000Z");
    prisma.receipts.set("whatsapp:bot-ai-sequence:seq-1:1", {
      replyDoneAt: null,
      replyStartedAt: null,
      replySubmittedAt: submittedAt,
    });
    const sendWithId = vi.fn(async () => ({
      success: false,
      uncertain: true,
    }));
    await processClaimedBotAiSequence(
      makeCtx(prisma),
      {
        ...claimedSequence(["hello"]),
        aiReplySlotClaimedAt: new Date("2026-01-01T10:00:07.000Z"),
        reservedGeneration: 1,
        reservedReply: JSON.stringify({
          customerName: null,
          escalate: false,
          jobId: null,
          text: "resposta reservada",
          via: "ia",
        }),
      },
      { channelLabel: "WhatsApp", send: vi.fn(async () => true), sendWithId }
    );
    expect(sendWithId).toHaveBeenCalledWith(
      "resposta reservada",
      undefined,
      undefined,
      ["row-1"]
    );
    const receipt = prisma.receipts.get("whatsapp:bot-ai-sequence:seq-1:1");
    expect(receipt).toMatchObject({
      replySubmittedAt: submittedAt,
    });
    expect(receipt?.replyStartedAt).toBeInstanceOf(Date);
    expect(receipt?.replyFailedAt).toBeInstanceOf(Date);
    expect(mocks.completeUncertainBotAiSequence).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        generation: 1,
        sequenceId: "seq-1",
        uncertainReply: "resposta reservada",
      })
    );
    expect(mocks.finishBotAiSequenceSuccess).not.toHaveBeenCalled();
    expect(mocks.requeueBotAiSequence).not.toHaveBeenCalled();
  });

  it("uses the synthetic receipt after a crash even with the inbox disabled", async () => {
    const prisma = makePrisma();
    const ctx = makeCtx(prisma);
    ctx.inbox = { channel: "whatsapp", enabled: false };
    prisma.botInboundReceipt.findUnique.mockResolvedValueOnce({
      replyDoneAt: new Date(),
      handoffPendingAt: null,
    });
    const t = transport();
    await processClaimedBotAiSequence(ctx, claimedSequence(["hello"]), t);
    expect(
      prisma.botInboundReceipt.findUnique.mock.calls[0][0].where
        .channel_externalId.externalId
    ).toBe("bot-ai-sequence:seq-1:1");
    expect(mocks.askBotAi).not.toHaveBeenCalled();
    expect(t.send).not.toHaveBeenCalled();
    expect(mocks.finishBotAiSequenceSuccess).toHaveBeenCalledOnce();
  });

  it("retries a failed send with the reserved answer and slot", async () => {
    const prisma = makePrisma();
    prisma.botInboundReceipt.findUnique.mockResolvedValueOnce({
      replyFailedAt: new Date(),
      replyDoneAt: null,
    });
    const t = transport();
    await processClaimedBotAiSequence(
      makeCtx(prisma),
      {
        ...claimedSequence(["hello"]),
        reservedGeneration: 1,
        reservedReply: JSON.stringify({
          text: "original",
          via: "ia",
          escalate: false,
          customerName: null,
          jobId: null,
        }),
      },
      t
    );
    expect(t.send).toHaveBeenCalledWith("original");
    expect(mocks.askBotAi).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it("PARAR grava a revogação e cancela a fila dentro da mesma transação", async () => {
    const prisma = makePrisma();
    let insideTransaction = false;
    prisma.$transaction.mockImplementationOnce(async (fn) => {
      insideTransaction = true;
      try {
        return await fn(prisma);
      } finally {
        insideTransaction = false;
      }
    });
    prisma.$queryRaw.mockResolvedValueOnce([
      { id: "customer-1", name: "Cliente", phone: PHONE },
    ]);
    let cancellationInsideTransaction = false;
    mocks.cancelBotAiSequenceInTransaction.mockImplementationOnce(() => {
      cancellationInsideTransaction = insideTransaction;
      return Promise.resolve(undefined);
    });

    const result = await handleInboundMessage(
      makeCtx(prisma),
      inbound("PARAR", "stop-atomic"),
      transport()
    );

    expect(result?.reply.text).toContain("deixas de receber");
    expect(cancellationInsideTransaction).toBe(true);
    expect(prisma.customer.update).toHaveBeenCalledWith({
      data: { whatsappConsent: false, whatsappConsentAt: null },
      where: { id: "customer-1" },
    });
    expect(mocks.cancelBotAiSequenceInTransaction).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({ externalId: "stop-atomic", phone: PHONE })
    );
  });

  it("does not acknowledge STOP if cancellation fails", async () => {
    mocks.cancelBotAiSequenceInTransaction.mockRejectedValueOnce(
      new Error("db unavailable")
    );
    const result = await handleInboundMessage(
      makeCtx(makePrisma()),
      inbound("STOP", "stop-1"),
      transport()
    );
    expect(result).toMatchObject({ receiptIncomplete: true, sent: false });
  });

  it("uma regra determinística responde logo e não entra na sequência", async () => {
    const prisma = makePrisma();
    const ctx = makeCtx(prisma);
    mocks.probeBotRules.mockResolvedValueOnce({
      escalate: false,
      reply: "resposta da regra",
      via: "regra",
    });
    const send = vi.fn(async () => true);
    const result = await handleInboundMessage(ctx, inbound("estado", "m1"), {
      channelLabel: "WhatsApp",
      send,
    });
    expect(result?.reply.text).toBe("resposta da regra");
    expect(send).toHaveBeenCalledWith("resposta da regra");
    expect(mocks.enqueueBotAiSequenceMessage).not.toHaveBeenCalled();
    expect(mocks.askBotAi).not.toHaveBeenCalled();
  });

  it("PARAR a meio cancela a sequência e não chama a IA", async () => {
    const prisma = makePrisma();
    const ctx = makeCtx(prisma);
    const result = await handleInboundMessage(
      ctx,
      inbound("PARAR", "m-stop"),
      transport()
    );
    expect(result?.reply.text).toContain("deixas de receber");
    expect(mocks.cancelBotAiSequenceInTransaction).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueBotAiSequenceMessage).not.toHaveBeenCalled();
    expect(mocks.askBotAi).not.toHaveBeenCalled();
  });

  it("PARAR em modo só-ponto falha como infraestrutura reentregável quando o cancelamento falha", async () => {
    const prisma = makePrisma();
    const ctx = { ...makeCtx(prisma), pontoOnly: true };
    mocks.cancelBotAiSequenceInTransaction.mockRejectedValueOnce(
      new Error("db down")
    );
    const send = vi.fn(async () => true);
    const result = await handleInboundMessage(ctx, inbound("PARAR", "m-stop"), {
      channelLabel: "WhatsApp",
      send,
    });
    expect(result).toMatchObject({
      receiptIncomplete: true,
      sent: false,
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("ao esgotar tentativas entrega o snapshot inteiro à disposição terminal", async () => {
    const sequence = claimedSequence(["pergunta descoberta"]);
    sequence.attemptCount = 5;
    sequence.messages.unshift({
      ...sequence.messages[0],
      id: "row-covered",
      submittedExternalId: "bot-ai-sequence:seq-1:1",
      submittedGeneration: 1,
    });

    await retryClaimedBotAiSequence({} as never, sequence);

    expect(mocks.exhaustBotAiSequenceGeneration).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        exhaustedMessageIds: ["row-covered", "row-1"],
      })
    );
    expect(mocks.finishBotAiSequenceSuccess).not.toHaveBeenCalled();
  });

  it("uma recusa pré-submissão não apaga a submissão definitiva de outro worker", async () => {
    const prisma = makePrisma();
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "resposta reservada",
      via: "ia",
    });
    const sendWithId = vi.fn(async () => ({
      preSendFailure: true,
      success: false,
    }));

    await processClaimedBotAiSequence(
      makeCtx(prisma),
      claimedSequence(["pergunta"]),
      { channelLabel: "WhatsApp", send: vi.fn(async () => true), sendWithId }
    );

    expect(sendWithId).toHaveBeenCalledTimes(1);
    const failureWrites = prisma.botInboundReceipt.upsert.mock.calls
      .map(([args]) => args.update as Record<string, unknown>)
      .filter((update) => update.replyFailedAt instanceof Date);
    expect(failureWrites).toEqual([]);
    expect(mocks.requeueBotAiSequence).toHaveBeenCalledTimes(1);
  });

  it("reverte a pausa AT2 quando o envio é recusado antes da submissão", async () => {
    const prisma = makePrisma();
    let rawCall = 0;
    prisma.$executeRaw.mockImplementation(() => {
      rawCall += 1;
      return Promise.resolve(rawCall === 2 ? 0 : 1);
    });
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "resposta da IA",
      via: "ia",
    });
    const sendWithId = vi.fn(async () => ({
      preSendFailure: true,
      success: false,
    }));

    await processClaimedBotAiSequence(
      makeCtx(prisma),
      claimedSequence(["pergunta"]),
      { channelLabel: "WhatsApp", send: vi.fn(async () => true), sendWithId }
    );

    const updateManyCalls = prisma.inboxConversation.updateMany.mock
      .calls as unknown as [
      {
        data: Record<string, unknown>;
        where: Record<string, unknown>;
      },
    ][];
    const pauseWrite = updateManyCalls.find(
      ([args]) => args.data.aiPausedAt instanceof Date
    );
    const rollbackWrite = updateManyCalls.find(
      ([args]) => args.data.aiPausedAt === null
    );
    expect(pauseWrite).toBeDefined();
    expect(rollbackWrite).toBeDefined();
    expect(rollbackWrite?.[0]).toMatchObject({
      data: {
        aiPausedAt: null,
        escalatedAt: null,
        handoffSummary: null,
      },
      where: {
        aiPausedAt: pauseWrite?.[0].data.aiPausedAt,
        id: "conv-1",
      },
    });
    expect(mocks.requeueBotAiSequence).toHaveBeenCalledTimes(1);
  });

  it("PARAR em modo só-ponto cancela a sequência sem confirmar ao cliente", async () => {
    const prisma = makePrisma();
    const ctx = { ...makeCtx(prisma), pontoOnly: true };
    const send = vi.fn(async () => true);
    const result = await handleInboundMessage(ctx, inbound("PARAR", "m-stop"), {
      channelLabel: "WhatsApp",
      send,
    });
    expect(result).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(mocks.cancelBotAiSequenceInTransaction).toHaveBeenCalledTimes(1);
  });

  it("uma decisão commitada é recuperada mesmo depois de a geração ser substituída", async () => {
    const prisma = makePrisma();
    prisma.$queryRaw.mockResolvedValueOnce([
      { id: "customer-1", name: "Cliente", phone: PHONE },
    ]);
    prisma.auditLog.findFirst.mockResolvedValueOnce({
      job: { id: "job-1", jobCode: "REP-2026-000001-AAA" },
      metadata: {
        decision: "approve",
        botAiSequenceCancelVersion: 0,
        botAiSequenceGeneration: 1,
        botAiSequenceId: "seq-1",
        inboundMessageId: "bot-ai-sequence:seq-1:1",
        quoteId: "quote-1",
      },
    });
    prisma.jobQuote.findUnique.mockResolvedValueOnce({
      amount: { toNumber: () => 120 },
    });
    const send = vi.fn(async () => true);

    await processClaimedBotAiSequence(
      makeCtx(prisma),
      { ...claimedSequence(["sim"]), generation: 2 },
      {
        channelLabel: "WhatsApp",
        send,
      }
    );

    expect(mocks.askBotAi).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(
      expect.stringContaining("REP-2026-000001-AAA")
    );
    expect(mocks.finishBotAiSequenceSuccess).toHaveBeenCalledTimes(1);
  });

  it("não repete uma decisão cuja confirmação já foi submetida ao provider", async () => {
    const prisma = makePrisma();
    prisma.receipts.set("whatsapp:bot-ai-sequence:seq-1:1", {
      replyDoneAt: new Date(),
      replySubmittedAt: new Date(),
    });
    prisma.receipts.set("whatsapp:bot-ai-quote-decision:quote-1", {
      replySubmittedAt: new Date(),
    });
    prisma.$queryRaw.mockResolvedValueOnce([
      { id: "customer-1", name: "Cliente", phone: PHONE },
    ]);
    prisma.auditLog.findFirst.mockResolvedValueOnce({
      job: { id: "job-1", jobCode: "REP-2026-000001-AAA" },
      metadata: {
        botAiSequenceCancelVersion: 0,
        botAiSequenceGeneration: 1,
        botAiSequenceId: "seq-1",
        decision: "approve",
        inboundMessageId: "bot-ai-sequence:seq-1:1",
        quoteId: "quote-1",
      },
    });
    prisma.botAiReplySequence.findUnique.mockResolvedValue({
      aiReplySlotClaimedAt: null,
      pendingAiReplySlotClaimedAt: null,
      pendingAiReplySlotGeneration: null,
      claimToken: "token",
      generation: 2,
      status: "PROCESSING",
    });
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "resposta nova",
      via: "ia",
    });
    const send = vi.fn(async () => true);

    await processClaimedBotAiSequence(
      makeCtx(prisma),
      { ...claimedSequence(["sim"]), generation: 2 },
      {
        channelLabel: "WhatsApp",
        send,
      }
    );

    expect(mocks.askBotAi).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("resposta nova");
  });

  it("mensagens já submetidas por uma geração anterior não voltam à IA", async () => {
    const prisma = makePrisma();
    const sequence = claimedSequence(["pergunta antiga", "pergunta nova"]);
    sequence.messages[0].submittedGeneration = 1;
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "só a nova",
      via: "ia",
    });
    const send = vi.fn(async () => true);

    await processClaimedBotAiSequence(makeCtx(prisma), sequence, {
      channelLabel: "WhatsApp",
      send,
    });

    const input = mocks.askBotAi.mock.calls[0][2];
    expect(input.userText).toBe("pergunta nova");
    expect(input.history).toEqual([]);
    expect(mocks.finishBotAiSequenceSuccess).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ processedMessageIds: ["row-2"] })
    );
  });

  it("rejeição confirmada antes do restart devolve mensagens cobertas à IA", async () => {
    const prisma = makePrisma();
    prisma.receipts.set("whatsapp:bot-ai-sequence:seq-1:1", {
      replyFailedAt: new Date("2026-01-01T10:00:09.000Z"),
      replySubmittedAt: null,
    });
    prisma.botAiReplySequence.findUnique.mockResolvedValue({
      aiReplySlotClaimedAt: null,
      pendingAiReplySlotClaimedAt: null,
      pendingAiReplySlotGeneration: null,
      claimToken: "token",
      generation: 2,
      status: "PROCESSING",
    });
    const sequence = {
      ...claimedSequence(["pergunta antiga", "pergunta nova"]),
      generation: 2,
    };
    sequence.messages[0].submittedGeneration = 1;
    sequence.messages[1].sequenceGeneration = 2;
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "resposta às duas",
      via: "ia",
    });
    const send = vi.fn(async () => true);

    await processClaimedBotAiSequence(makeCtx(prisma), sequence, {
      channelLabel: "WhatsApp",
      send,
    });

    expect(prisma.botAiReplySequenceMessage.updateMany).toHaveBeenCalledWith({
      data: { submittedExternalId: null, submittedGeneration: null },
      where: {
        id: { in: ["row-1"] },
        sequenceId: "seq-1",
      },
    });
    const input = mocks.askBotAi.mock.calls[0][2];
    expect(input.userText).toBe("pergunta nova");
    expect(input.history).toEqual([
      { content: "pergunta antiga", role: "user" },
    ]);
    expect(send).toHaveBeenCalledWith("resposta às duas");
  });

  it("confirmação de orçamento cobre só a geração decidida e deixa perguntas novas pendentes", async () => {
    const prisma = makePrisma();
    prisma.$queryRaw.mockResolvedValueOnce([
      { id: "customer-1", name: "Cliente", phone: PHONE },
    ]);
    prisma.auditLog.findFirst.mockResolvedValueOnce({
      job: { id: "job-1", jobCode: "REP-2026-000001-AAA" },
      metadata: {
        decision: "approve",
        botAiSequenceCancelVersion: 0,
        botAiSequenceGeneration: 1,
        botAiSequenceId: "seq-1",
        inboundMessageId: "bot-ai-sequence:seq-1:1",
        quoteId: "quote-1",
      },
    });
    prisma.jobQuote.findUnique.mockResolvedValueOnce({
      amount: { toNumber: () => 120 },
    });
    const sequence = {
      ...claimedSequence(["sim", "ainda dá para hoje?"]),
      generation: 2,
    };
    sequence.messages[0].sequenceGeneration = 1;
    sequence.messages[1].sequenceGeneration = 2;
    const send = vi.fn(async () => true);

    await processClaimedBotAiSequence(makeCtx(prisma), sequence, {
      channelLabel: "WhatsApp",
      send,
    });

    expect(send).toHaveBeenCalledWith(
      expect.stringContaining("REP-2026-000001-AAA")
    );
    expect(mocks.askBotAi).not.toHaveBeenCalled();
    expect(mocks.finishBotAiSequenceSuccess).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ processedMessageIds: ["row-1"] })
    );
  });

  it("depois da confirmação de orçamento a geração ainda responde às perguntas novas", async () => {
    const prisma = makePrisma();
    prisma.$queryRaw.mockResolvedValueOnce([
      { id: "customer-1", name: "Cliente", phone: PHONE },
    ]);
    prisma.auditLog.findFirst.mockResolvedValueOnce({
      job: { id: "job-1", jobCode: "REP-2026-000001-AAA" },
      metadata: {
        decision: "approve",
        botAiSequenceCancelVersion: 0,
        botAiSequenceGeneration: 1,
        botAiSequenceId: "seq-1",
        inboundMessageId: "bot-ai-sequence:seq-1:1",
        quoteId: "quote-1",
      },
    });
    prisma.jobQuote.findUnique.mockResolvedValueOnce({
      amount: { toNumber: () => 120 },
    });
    const firstPass = {
      ...claimedSequence(["sim", "ainda dá para hoje?"]),
      generation: 2,
    };
    firstPass.messages[0].sequenceGeneration = 1;
    firstPass.messages[1].sequenceGeneration = 2;
    const send = vi.fn(async () => true);

    await processClaimedBotAiSequence(makeCtx(prisma), firstPass, {
      channelLabel: "WhatsApp",
      send,
    });

    expect(prisma.receipts.has("whatsapp:bot-ai-quote-decision:quote-1")).toBe(
      true
    );
    expect(prisma.receipts.has("whatsapp:bot-ai-sequence:seq-1:2")).toBe(false);

    prisma.botAiReplySequence.findUnique.mockResolvedValue({
      aiReplySlotClaimedAt: null,
      pendingAiReplySlotClaimedAt: null,
      pendingAiReplySlotGeneration: null,
      claimToken: "token",
      generation: 2,
      status: "PROCESSING",
    });
    const secondPass = {
      ...claimedSequence(["ainda dá para hoje?"]),
      generation: 2,
    };
    secondPass.messages[0].id = "row-2";
    secondPass.messages[0].sequenceGeneration = 2;
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "sim, ainda dá",
      via: "ia",
    });

    await processClaimedBotAiSequence(makeCtx(prisma), secondPass, {
      channelLabel: "WhatsApp",
      send,
    });

    expect(mocks.askBotAi).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("sim, ainda dá");
  });

  it("rejeição da confirmação de orçamento repõe a mensagem coberta para nova tentativa", async () => {
    const prisma = makePrisma();
    prisma.$queryRaw.mockResolvedValueOnce([
      { id: "customer-1", name: "Cliente", phone: PHONE },
    ]);
    prisma.auditLog.findFirst.mockResolvedValueOnce({
      job: { id: "job-1", jobCode: "REP-2026-000001-AAA" },
      metadata: {
        decision: "approve",
        botAiSequenceCancelVersion: 0,
        botAiSequenceGeneration: 1,
        botAiSequenceId: "seq-1",
        inboundMessageId: "bot-ai-sequence:seq-1:1",
        quoteId: "quote-1",
      },
    });
    prisma.jobQuote.findUnique.mockResolvedValueOnce({
      amount: { toNumber: () => 120 },
    });
    prisma.receipts.set("whatsapp:bot-ai-quote-decision:quote-1", {
      replyFailedAt: new Date("2026-01-01T10:00:09.000Z"),
      replySubmittedAt: null,
    });
    prisma.botAiReplySequence.findUnique.mockResolvedValue({
      aiReplySlotClaimedAt: null,
      pendingAiReplySlotClaimedAt: null,
      pendingAiReplySlotGeneration: null,
      claimToken: "token",
      generation: 2,
      status: "PROCESSING",
    });
    const sequence = {
      ...claimedSequence(["sim", "ainda dá para hoje?"]),
      generation: 2,
    };
    sequence.messages[0].sequenceGeneration = 1;
    sequence.messages[0].submittedExternalId = "bot-ai-quote-decision:quote-1";
    sequence.messages[0].submittedGeneration = 2;
    sequence.messages[1].sequenceGeneration = 2;
    const send = vi.fn(async () => true);

    await processClaimedBotAiSequence(makeCtx(prisma), sequence, {
      channelLabel: "WhatsApp",
      send,
    });

    expect(prisma.botAiReplySequenceMessage.updateMany).toHaveBeenCalledWith({
      data: { submittedExternalId: null, submittedGeneration: null },
      where: {
        id: { in: ["row-1"] },
        sequenceId: "seq-1",
      },
    });
    expect(send).toHaveBeenCalledWith(
      expect.stringContaining("REP-2026-000001-AAA")
    );
    expect(mocks.askBotAi).not.toHaveBeenCalled();
  });

  it("não recupera uma confirmação cancelada quando a sequência é reutilizada", async () => {
    const prisma = makePrisma();
    prisma.$queryRaw.mockResolvedValueOnce([
      { id: "customer-1", name: "Cliente", phone: PHONE },
    ]);
    prisma.auditLog.findFirst.mockResolvedValueOnce({
      job: { id: "job-1", jobCode: "REP-2026-000001-AAA" },
      metadata: {
        botAiSequenceCancelVersion: 0,
        botAiSequenceGeneration: 1,
        botAiSequenceId: "seq-1",
        decision: "approve",
        inboundMessageId: "bot-ai-sequence:seq-1:1",
        quoteId: "quote-1",
      },
    });
    prisma.jobQuote.findUnique.mockResolvedValueOnce({
      amount: { toNumber: () => 120 },
    });
    prisma.botAiReplySequence.findUnique.mockResolvedValue({
      aiReplySlotClaimedAt: null,
      pendingAiReplySlotClaimedAt: null,
      pendingAiReplySlotGeneration: null,
      claimToken: "token",
      generation: 2,
      status: "PROCESSING",
    });
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "resposta nova",
      via: "ia",
    });
    const send = vi.fn(async () => true);

    await processClaimedBotAiSequence(
      makeCtx(prisma),
      {
        ...claimedSequence(["pergunta nova"]),
        cancelVersion: 1,
        generation: 2,
      },
      {
        channelLabel: "WhatsApp",
        send,
      }
    );

    expect(send).toHaveBeenCalledWith("resposta nova");
    expect(send).not.toHaveBeenCalledWith(
      expect.stringContaining("REP-2026-000001-AAA")
    );
    expect(mocks.askBotAi).toHaveBeenCalledTimes(1);
  });

  it("não repete uma decisão cuja mensagem já ficou coberta por submissão anterior", async () => {
    const prisma = makePrisma();
    prisma.$queryRaw.mockResolvedValueOnce([
      { id: "customer-1", name: "Cliente", phone: PHONE },
    ]);
    prisma.auditLog.findFirst.mockResolvedValueOnce({
      job: { id: "job-1", jobCode: "REP-2026-000001-AAA" },
      metadata: {
        botAiSequenceCancelVersion: 0,
        botAiSequenceGeneration: 1,
        botAiSequenceId: "seq-1",
        decision: "approve",
        inboundMessageId: "bot-ai-sequence:seq-1:1",
        quoteId: "quote-1",
      },
    });
    prisma.jobQuote.findUnique.mockResolvedValueOnce({
      amount: { toNumber: () => 120 },
    });
    prisma.botAiReplySequence.findUnique.mockResolvedValue({
      aiReplySlotClaimedAt: null,
      pendingAiReplySlotClaimedAt: null,
      pendingAiReplySlotGeneration: null,
      claimToken: "token",
      generation: 2,
      status: "PROCESSING",
    });
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "resposta nova",
      via: "ia",
    });
    const sequence = {
      ...claimedSequence(["SIM", "pergunta nova"]),
      generation: 2,
    };
    sequence.messages[0].submittedGeneration = 1;
    sequence.messages[1].sequenceGeneration = 2;
    const send = vi.fn(async () => true);

    await processClaimedBotAiSequence(makeCtx(prisma), sequence, {
      channelLabel: "WhatsApp",
      send,
    });

    expect(send).toHaveBeenCalledWith("resposta nova");
    expect(send).not.toHaveBeenCalledWith(
      expect.stringContaining("REP-2026-000001-AAA")
    );
  });

  it("usa o remetente original da mensagem para encontrar o cliente na recuperação", async () => {
    const prisma = makePrisma();
    prisma.$queryRaw.mockResolvedValueOnce([
      { id: "customer-1", name: "Cliente", phone: "2025550147" },
    ]);
    prisma.auditLog.findFirst.mockResolvedValueOnce({
      job: { id: "job-1", jobCode: "REP-2026-000001-AAA" },
      metadata: {
        decision: "approve",
        botAiSequenceCancelVersion: 0,
        botAiSequenceGeneration: 1,
        botAiSequenceId: "seq-1",
        inboundMessageId: "bot-ai-sequence:seq-1:1",
        quoteId: "quote-1",
      },
    });
    prisma.jobQuote.findUnique.mockResolvedValueOnce({
      amount: { toNumber: () => 120 },
    });
    const sequence = claimedSequence(["sim"]);
    sequence.phone = "12025550147";
    sequence.messages[0].senderPhone = "2025550147";
    const send = vi.fn(async () => true);

    await processClaimedBotAiSequence(makeCtx(prisma), sequence, {
      channelLabel: "WhatsApp",
      send,
    });

    expect(send).toHaveBeenCalledWith(
      expect.stringContaining("REP-2026-000001-AAA")
    );
    expect(mocks.askBotAi).not.toHaveBeenCalled();
  });

  it("herda a reserva AT2 pendente mesmo com gerações intermediárias por submeter", async () => {
    const prisma = makePrisma();
    const claimedAt = new Date("2026-01-01T10:00:07.000Z");
    prisma.receipts.set("whatsapp:bot-ai-sequence:seq-1:1", {
      replyDoneAt: null,
      replyFailedAt: new Date("2026-01-01T10:00:09.000Z"),
      replySubmittedAt: null,
    });
    prisma.botAiReplySequence.findUnique.mockResolvedValue({
      aiReplySlotClaimedAt: null,
      pendingAiReplySlotClaimedAt: claimedAt,
      pendingAiReplySlotGeneration: 1,
      claimToken: "token",
      generation: 3,
      status: "PROCESSING",
    });
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "resposta substituta",
      via: "ia",
    });

    await processClaimedBotAiSequence(
      makeCtx(prisma),
      {
        ...claimedSequence(["nova pergunta"]),
        generation: 3,
        reservedGeneration: 1,
      },
      { channelLabel: "WhatsApp", send: vi.fn(async () => true) }
    );

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    expect(prisma.botAiReplySequence.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          aiReplySlotClaimedAt: claimedAt,
          pendingAiReplySlotClaimedAt: null,
          pendingAiReplySlotGeneration: null,
        }),
      })
    );
  });

  it("resolve submissão anterior abandonada como incerta e processa só perguntas descobertas", async () => {
    const prisma = makePrisma();
    const submittedAt = new Date(Date.now() - 120_000);
    prisma.receipts.set("whatsapp:bot-ai-sequence:seq-1:1", {
      replyDoneAt: null,
      replyFailedAt: null,
      replySubmittedAt: submittedAt,
    });
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "resposta nova",
      via: "ia",
    });
    const sequence = claimedSequence(["pergunta nova"]);
    sequence.generation = 2;
    sequence.messages.unshift({
      ...sequence.messages[0],
      id: "row-old",
      sequenceGeneration: 1,
      submittedExternalId: "bot-ai-sequence:seq-1:1",
      submittedGeneration: 1,
      text: "pergunta coberta",
    });

    await processClaimedBotAiSequence(makeCtx(prisma), sequence, {
      channelLabel: "WhatsApp",
      send: vi.fn(async () => true),
    });

    const receipt = prisma.receipts.get("whatsapp:bot-ai-sequence:seq-1:1");
    expect(receipt?.replyFailedAt).toBeInstanceOf(Date);
    expect(receipt?.replySubmittedAt).toBe(submittedAt);
    expect(mocks.askBotAi).toHaveBeenCalledTimes(1);
    const input = mocks.askBotAi.mock.calls[0][2];
    expect(input.userText).toBe("pergunta nova");
    expect(input.history).toEqual([]);
  });

  it("recupera o texto exato de uma submissão incerta sem o reenviar", async () => {
    const prisma = makePrisma();
    const key = "whatsapp:bot-ai-sequence:seq-1:1";
    prisma.receipts.set(key, {
      handoffCompletedAt: null,
      handoffPendingAt: null,
      jobCode: null,
      jobId: null,
      replyDoneAt: null,
      replyFailedAt: null,
      replyStartedAt: new Date("2026-01-01T10:00:09.000Z"),
      replySubmittedAt: new Date("2026-01-01T10:00:09.200Z"),
      replyText: "resposta tentada",
      silentReply: false,
    });
    const sequence = claimedSequence(["pergunta coberta"]);
    sequence.messages[0].submittedExternalId = "bot-ai-sequence:seq-1:1";
    sequence.messages[0].submittedGeneration = 1;
    const send = vi.fn(async () => true);
    const ctx = makeCtx(prisma);
    ctx.inbox = { channel: "whatsapp", enabled: false };

    await processClaimedBotAiSequence(ctx, sequence, {
      channelLabel: "WhatsApp",
      send,
    });

    expect(send).not.toHaveBeenCalled();
    expect(mocks.askBotAi).not.toHaveBeenCalled();
    expect(mocks.completeUncertainBotAiSequence).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        uncertainReply: "resposta tentada",
      })
    );
    const receipt = prisma.receipts.get(key);
    expect(receipt?.replySubmittedAt).toBeInstanceOf(Date);
    expect(receipt?.replyText).toBe("resposta tentada");
    expect(receipt?.silentReply).toBe(false);
  });

  it("não compõe a geração seguinte enquanto a submissão anterior estiver por resolver", async () => {
    const prisma = makePrisma();
    prisma.receipts.set("whatsapp:bot-ai-sequence:seq-1:1", {
      replyDoneAt: null,
      replyFailedAt: null,
      replySubmittedAt: new Date(),
    });

    await expect(
      processClaimedBotAiSequence(
        makeCtx(prisma),
        (() => {
          const sequence = {
            ...claimedSequence(["pergunta antiga", "nova pergunta"]),
            generation: 2,
          };
          sequence.messages[0].submittedGeneration = 1;
          sequence.messages[1].sequenceGeneration = 2;
          return sequence;
        })(),
        { channelLabel: "WhatsApp", send: vi.fn(async () => true) }
      )
    ).rejects.toThrow("Previous sequence submission is unresolved");
    expect(mocks.askBotAi).not.toHaveBeenCalled();
  });

  it("recupera o recibo e o handoff de uma submissão aceite sem a reenviar", async () => {
    const prisma = makePrisma();
    const priorKey = "whatsapp:bot-ai-sequence:seq-1:1";
    prisma.receipts.set(priorKey, {
      handoffCompletedAt: null,
      handoffPendingAt: new Date("2026-01-01T10:00:09.500Z"),
      jobCode: null,
      jobId: null,
      replyDoneAt: null,
      replyFailedAt: null,
      replyStartedAt: new Date("2026-01-01T10:00:09.000Z"),
      replySubmittedAt: new Date("2026-01-01T10:00:09.200Z"),
      silentReply: false,
    });
    prisma.businessMessage.findFirst.mockImplementation(
      ({ where }: { where?: { externalId?: string } }) =>
        Promise.resolve(
          where?.externalId === "bot-reply:bot-ai-sequence:seq-1:1"
            ? { id: "outbound-1" }
            : null
        )
    );
    prisma.inboxConversation.findUnique.mockResolvedValue({
      aiPausedAt: null,
      aiReplyCount: 0,
      escalatedAt: new Date("2026-01-01T10:00:10.000Z"),
      id: "conv-1",
    });
    prisma.botAiReplySequence.findUnique.mockResolvedValue({
      aiReplySlotClaimedAt: null,
      pendingAiReplySlotClaimedAt: null,
      pendingAiReplySlotGeneration: null,
      claimToken: "token",
      generation: 2,
      status: "PROCESSING",
    });
    const sequence = {
      ...claimedSequence(["pergunta antiga", "pergunta nova"]),
      generation: 2,
    };
    sequence.messages[0].submittedGeneration = 1;
    sequence.messages[1].sequenceGeneration = 2;
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "só a pergunta nova",
      via: "ia",
    });
    const send = vi.fn(async () => true);

    await processClaimedBotAiSequence(makeCtx(prisma), sequence, {
      channelLabel: "WhatsApp",
      send,
    });

    const recoveredReceipt = prisma.receipts.get(priorKey);
    expect(recoveredReceipt).toMatchObject({
      handoffPendingAt: null,
      replyFailedAt: null,
      replyStartedAt: null,
    });
    expect(recoveredReceipt?.replyDoneAt).toBeInstanceOf(Date);
    expect(recoveredReceipt?.handoffCompletedAt).toBeInstanceOf(Date);
    const input = mocks.askBotAi.mock.calls[0][2];
    expect(input.userText).toBe("pergunta nova");
    expect(input.history).toEqual([]);
    expect(send).toHaveBeenCalledWith("só a pergunta nova");
  });

  it("recupera handoff pendente de uma geração anterior já marcada como entregue", async () => {
    const prisma = makePrisma();
    const priorKey = "whatsapp:bot-ai-sequence:seq-1:1";
    prisma.receipts.set(priorKey, {
      handoffCompletedAt: null,
      handoffPendingAt: new Date("2026-01-01T10:00:09.500Z"),
      jobCode: null,
      jobId: null,
      replyDoneAt: new Date("2026-01-01T10:00:09.700Z"),
      replyFailedAt: null,
      replyStartedAt: null,
      replySubmittedAt: new Date("2026-01-01T10:00:09.200Z"),
      silentReply: false,
    });
    prisma.inboxConversation.findUnique.mockResolvedValue({
      aiPausedAt: null,
      aiReplyCount: 0,
      escalatedAt: null,
      id: "conv-1",
    });
    prisma.botAiReplySequence.findUnique.mockResolvedValue({
      aiReplySlotClaimedAt: null,
      pendingAiReplySlotClaimedAt: null,
      pendingAiReplySlotGeneration: null,
      claimToken: "token",
      generation: 2,
      status: "PROCESSING",
    });
    const sequence = {
      ...claimedSequence(["pergunta antiga", "pergunta nova"]),
      generation: 2,
    };
    sequence.messages[0].submittedGeneration = 1;
    sequence.messages[1].sequenceGeneration = 2;
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "só a pergunta nova",
      via: "ia",
    });
    const send = vi.fn(async () => true);

    await processClaimedBotAiSequence(makeCtx(prisma), sequence, {
      channelLabel: "WhatsApp",
      send,
    });

    const recoveredReceipt = prisma.receipts.get(priorKey);
    expect(recoveredReceipt?.handoffPendingAt).toBeNull();
    expect(recoveredReceipt?.handoffCompletedAt).toBeInstanceOf(Date);
    expect(send).toHaveBeenCalledWith("só a pergunta nova");
    expect(mocks.askBotAi).toHaveBeenCalledTimes(1);
  });

  it("com tudo coberto recupera só o handoff pendente — sem nova resposta nem IA", async () => {
    const prisma = makePrisma();
    const key = "whatsapp:bot-ai-sequence:seq-1:1";
    prisma.receipts.set(key, {
      handoffCompletedAt: null,
      handoffPendingAt: new Date("2026-01-01T10:00:09.500Z"),
      jobCode: null,
      jobId: null,
      replyDoneAt: new Date("2026-01-01T10:00:09.400Z"),
      replyFailedAt: null,
      replyStartedAt: null,
      replySubmittedAt: new Date("2026-01-01T10:00:09.200Z"),
      silentReply: false,
    });
    prisma.inboxConversation.findUnique.mockResolvedValue({
      aiPausedAt: null,
      aiReplyCount: 0,
      escalatedAt: new Date("2026-01-01T10:00:10.000Z"),
      id: "conv-1",
    });
    const sequence = claimedSequence(["pergunta já respondida"]);
    sequence.messages[0].submittedExternalId = "bot-ai-sequence:seq-1:1";
    sequence.messages[0].submittedGeneration = 1;
    const send = vi.fn(async () => true);

    await processClaimedBotAiSequence(makeCtx(prisma), sequence, {
      channelLabel: "WhatsApp",
      send,
    });

    expect(send).not.toHaveBeenCalled();
    expect(mocks.askBotAi).not.toHaveBeenCalled();
    const recoveredReceipt = prisma.receipts.get(key);
    expect(recoveredReceipt?.handoffPendingAt).toBeNull();
    expect(recoveredReceipt?.handoffCompletedAt).toBeInstanceOf(Date);
    expect(mocks.finishBotAiSequenceSuccess).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ processedMessageIds: [] })
    );
  });

  it("conversa assumida a meio da espera cancela sem resposta", async () => {
    const prisma = makePrisma();
    prisma.inboxConversation.findUnique.mockResolvedValueOnce({
      aiPausedAt: new Date(),
      aiReplyCount: 0,
      escalatedAt: null,
      id: "conv-1",
    });
    const ctx = makeCtx(prisma);
    const send = vi.fn(async () => true);
    await processClaimedBotAiSequence(ctx, claimedSequence(["m-a"]), {
      channelLabel: "WhatsApp",
      send,
    });
    expect(send).not.toHaveBeenCalled();
    expect(mocks.askBotAi).not.toHaveBeenCalled();
    expect(mocks.finishBotAiSequenceSuccess).toHaveBeenCalledTimes(1);
  });

  it("N = 0 mantém o comportamento imediato anterior", async () => {
    const prisma = makePrisma();
    const ctx = makeCtx(prisma, 0);
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "resposta imediata",
      via: "ia",
    });
    const send = vi.fn(async () => true);
    const result = await handleInboundMessage(ctx, inbound("pergunta", "m1"), {
      channelLabel: "WhatsApp",
      send,
    });
    expect(result?.reply.text).toBe("resposta imediata");
    expect(mocks.probeBotRules).not.toHaveBeenCalled();
    expect(mocks.enqueueBotAiSequenceMessage).not.toHaveBeenCalled();
    expect(mocks.askBotAi).toHaveBeenCalledTimes(1);
  });
});
