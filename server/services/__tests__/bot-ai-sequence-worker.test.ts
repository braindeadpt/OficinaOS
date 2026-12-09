import type { FastifyInstance } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { startBotAiSequenceWorker } from "../../jobs/bot-ai-sequence-worker.js";
import { botAiCloudPairingAccount } from "../bot-ai-sequences.js";
import type { InboundTransport } from "../bot-intents.js";
import { evolutionReplyAccount } from "../evolution-bot.service.js";
import { smsCloudReplyAccount } from "../sms-cloud.service.js";

const mock = vi.hoisted(() => ({
  claim: vi.fn(),
  process: vi.fn(),
  retry: vi.fn(),
  settings: vi.fn(),
  send: vi.fn(),
}));
vi.mock("../bot-ai-sequences.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../bot-ai-sequences.js")>()),
  claimDueBotAiSequences: mock.claim,
  requeueInterruptedBotAiSequence: vi.fn(async () => undefined),
}));
vi.mock("../bot-intents.js", () => ({
  processClaimedBotAiSequence: mock.process,
  retryClaimedBotAiSequence: mock.retry,
}));
vi.mock("../../repositories/settings.repository.js", () => ({
  getOrCreateShopSettings: mock.settings,
}));
vi.mock("../../lib/crypto.js", () => ({ decryptSecret: () => "fixture" }));
vi.mock("../staff-inbox-tools.js", () => ({ sendConversationText: mock.send }));

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("keeps four claims active, renews leases and frees a slot after a failure", async () => {
  vi.useFakeTimers();
  const renew = vi.fn(async () => ({ count: 1 }));
  const app = {
    prisma: { botAiReplySequence: { updateMany: renew } },
    log: { warn: vi.fn() },
  } as unknown as FastifyInstance;
  let id = 0;
  mock.claim.mockImplementation(() => [
    { id: String(++id), channel: "sms", claimToken: String(id) },
  ]);
  mock.settings.mockResolvedValue({});
  let rejectFirst!: (err: Error) => void;
  const first = new Promise<void>((_, reject) => {
    rejectFirst = reject;
  });
  const finishers: (() => void)[] = [];
  mock.process
    .mockImplementationOnce(() => first)
    .mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishers.push(resolve);
        })
    );
  const stop = startBotAiSequenceWorker(app);
  try {
    await vi.advanceTimersByTimeAsync(31_000);
    expect(mock.process).toHaveBeenCalledTimes(4);
    expect(mock.claim).toHaveBeenCalledTimes(4);
    expect(renew).toHaveBeenCalledTimes(4);
    rejectFirst(new Error("one claim failed"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(mock.retry).toHaveBeenCalledOnce();
    expect(mock.process).toHaveBeenCalledTimes(5);
  } finally {
    const stopping = stop();
    for (const finish of finishers) {
      finish();
    }
    await stopping;
  }
});

it("stop aguarda o processamento ativo antes de fechar", async () => {
  vi.useFakeTimers();
  const app = {
    prisma: { botAiReplySequence: { updateMany: vi.fn() } },
    log: { warn: vi.fn() },
  } as unknown as FastifyInstance;
  mock.claim
    .mockResolvedValueOnce([
      { id: "active", channel: "sms", claimToken: "claim" },
    ])
    .mockResolvedValue([]);
  mock.settings.mockResolvedValue({});
  let finish!: () => void;
  mock.process.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      })
  );
  const stop = startBotAiSequenceWorker(app);
  await vi.advanceTimersByTimeAsync(1000);
  expect(mock.process).toHaveBeenCalledTimes(1);
  let drained = false;
  const stopping = stop().then(() => {
    drained = true;
  });
  await vi.advanceTimersByTimeAsync(2000);
  expect(drained).toBe(false);
  finish();
  await stopping;
  expect(drained).toBe(true);
});

it.each([
  "valid",
  "reclaimed",
  "new text",
  "paused",
  "disabled",
  "route missing",
  "pairing changed",
])("authorizes SMS when the transport takes ownership: %s", async (state) => {
  vi.useFakeTimers();
  const settings = {
    botAiEnabled: true,
    smsEnabled: true,
    cloudApiUrl: "http://cloud",
    cloudShopId: "shop-1",
    cloudShopTokenEncrypted: "test",
    cloudEntitlements: ["sms"],
    cloudSyncedAt: new Date(),
  };
  const sequence = {
    aiCloudAccount: botAiCloudPairingAccount("http://cloud", "shop-1"),
    id: "row",
    channel: "sms",
    conversationKey: "sms:123",
    phone: "123",
    generation: 1,
    claimToken: "claim",
    messages: [{ id: "msg-1" }],
    replyAccount:
      state === "pairing changed"
        ? smsCloudReplyAccount("http://cloud", "shop-1")
        : "sms-account",
    replyTransport: state === "pairing changed" ? "sms_cloud" : "sms_lan",
  };
  const sequenceMessageUpdateMany = vi.fn(async () => ({ count: 0 }));
  const receiptUpdateMany = vi.fn(async () => ({ count: 1 }));
  const app = {
    prisma: {
      $executeRaw: vi.fn(async () => 1),
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
        fn(app.prisma)
      ),
      botAiReplySequence: {
        findUnique: vi.fn(async () => ({
          status: "PROCESSING",
          generation: state === "new text" ? 2 : 1,
          claimToken: state === "reclaimed" ? "other" : "claim",
        })),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      botAiReplySequenceMessage: {
        updateMany: sequenceMessageUpdateMany,
      },
      botInboundReceipt: {
        findUnique: vi.fn(async () => null),
        updateMany: receiptUpdateMany,
      },
      inboxConversation: {
        findUnique: vi.fn(async () => ({
          aiPausedAt: state === "paused" ? new Date() : null,
        })),
      },
      shopSettings: {
        findUnique: vi.fn(async () => ({
          ...settings,
          botAiEnabled: state !== "disabled",
          cloudShopId: state === "pairing changed" ? "shop-2" : "shop-1",
        })),
      },
    },
    log: { warn: vi.fn() },
  } as unknown as FastifyInstance;
  const provider = vi.fn(async () => ({ success: true }));
  mock.claim.mockResolvedValueOnce([sequence]).mockResolvedValue([]);
  mock.settings.mockResolvedValue(settings);
  let transportResult:
    | Awaited<ReturnType<NonNullable<InboundTransport["sendWithId"]>>>
    | undefined;
  mock.process.mockImplementation(async (_ctx, _claim, t: InboundTransport) => {
    transportResult = await t.sendWithId?.("olá 🏎️");
    return transportResult?.success;
  });
  mock.send.mockImplementation(
    async (
      _db,
      _log,
      _settings,
      _channel,
      _phone,
      _at,
      _text,
      _id,
      _signal,
      beforeSend
    ) => {
      if (state === "route missing") {
        return { preSendFailure: true, success: false };
      }
      return (await beforeSend()) ? provider() : { success: false };
    }
  );
  const stop = startBotAiSequenceWorker(app);
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(mock.send.mock.calls[0][6]).not.toContain("🏎");
    expect(mock.send.mock.calls[0][10]).toEqual(
      state === "pairing changed"
        ? {
            account: smsCloudReplyAccount("http://cloud", "shop-1"),
            transport: "sms_cloud",
          }
        : {
            account: "sms-account",
            transport: "sms_lan",
          }
    );
    expect(provider).toHaveBeenCalledTimes(state === "valid" ? 1 : 0);
    expect(transportResult?.preSendFailure).toBe(
      state === "valid" ? undefined : true
    );
    expect(sequenceMessageUpdateMany).toHaveBeenCalledTimes(
      state === "valid" ? 1 : 0
    );
    if (state === "valid") {
      expect(sequenceMessageUpdateMany).toHaveBeenCalledWith({
        data: {
          submissionRejectedAt: null,
          submittedExternalId: "bot-ai-sequence:row:1",
          submittedGeneration: 1,
        },
        where: { id: { in: ["msg-1"] }, sequenceId: "row" },
      });
      expect(receiptUpdateMany).toHaveBeenCalledWith({
        data: { replySubmittedAt: expect.any(Date), replyText: "ola ??" },
        where: {
          channel: "sms",
          externalId: "bot-ai-sequence:row:1",
          replySubmittedAt: null,
        },
      });
    }
  } finally {
    await stop();
  }
});

it.each([
  ["mesma instância", "inst-a", "PROCESSING", true],
  ["instância substituída", "inst-b", "PROCESSING", false],
  ["sequência cancelada por PARAR", "inst-a", "CANCELED", false],
] as const)("revalida a conta Evolution pinned antes da submissão: %s", async (_label, currentInstance, sequenceStatus, expected) => {
  vi.useFakeTimers();
  const settings = {
    botAiEnabled: true,
    cloudApiUrl: "http://cloud",
    cloudEntitlements: ["whatsapp-bot"],
    cloudShopId: "shop-1",
    cloudShopTokenEncrypted: "test",
    cloudSyncedAt: new Date(),
    evolutionApiKeyEncrypted: "encrypted",
    evolutionInstance: "inst-a",
    evolutionUrl: "http://evo-a",
    whatsappBotDisclaimerAt: new Date(),
    whatsappEnabled: true,
    whatsappTransport: "evolution",
  };
  const sequence = {
    aiCloudAccount: botAiCloudPairingAccount("http://cloud", "shop-1"),
    channel: "evolution",
    claimToken: "claim",
    conversationKey: "evolution:123",
    generation: 1,
    id: "row-evolution-pin",
    inboxConversationKey: "evolution:123",
    lastMessageAt: new Date(),
    messages: [{ id: "msg-1" }],
    phone: "123",
    replyAccount: evolutionReplyAccount({
      apiKey: "fixture",
      baseUrl: "http://evo-a",
      instance: "inst-a",
    }),
    replyTransport: "evolution",
  };
  const app = {
    prisma: {
      $executeRaw: vi.fn(async () => 1),
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
        fn(app.prisma)
      ),
      botAiReplySequence: {
        findUnique: vi.fn(async () => ({
          claimToken: "claim",
          generation: 1,
          status: sequenceStatus,
        })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      botAiReplySequenceMessage: {
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      botInboundReceipt: {
        findUnique: vi.fn(async () => null),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      inboxConversation: {
        findUnique: vi.fn(async () => ({ aiPausedAt: null })),
      },
      shopSettings: {
        findUnique: vi.fn(async () => ({
          ...settings,
          evolutionInstance: currentInstance,
        })),
      },
    },
    log: { warn: vi.fn() },
  } as unknown as FastifyInstance;
  const provider = vi.fn(async () => ({ success: true }));
  let hookResult: boolean | undefined;
  let presenceHookResult: boolean | undefined;
  mock.claim.mockResolvedValueOnce([sequence]).mockResolvedValue([]);
  mock.settings.mockResolvedValue(settings);
  mock.process.mockImplementation((_ctx, _claim, t: InboundTransport) =>
    t.sendWithId?.("resposta")
  );
  mock.send.mockImplementation(
    async (
      _db,
      _log,
      _settings,
      _channel,
      _phone,
      _at,
      _text,
      _id,
      _signal,
      beforeSend,
      _replyRoute,
      beforePresence
    ) => {
      presenceHookResult = await beforePresence();
      hookResult = await beforeSend();
      return hookResult ? provider() : { preSendFailure: true, success: false };
    }
  );
  const stop = startBotAiSequenceWorker(app);
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(presenceHookResult).toBe(expected);
    expect(hookResult).toBe(expected);
    expect(provider).toHaveBeenCalledTimes(expected ? 1 : 0);
  } finally {
    await stop();
  }
});

it("revalida a autoridade da geração antes de um fallback depois da submissão", async () => {
  vi.useFakeTimers();
  const settings = {
    botAiEnabled: true,
    cloudApiUrl: "http://cloud",
    cloudShopId: "shop-1",
    cloudEntitlements: ["whatsapp-bot"],
    cloudShopTokenEncrypted: "test",
    cloudSyncedAt: new Date(),
    whatsappBotDisclaimerAt: new Date(),
    whatsappEnabled: true,
    whatsappTransport: "meta",
  };
  const sequence = {
    aiCloudAccount: botAiCloudPairingAccount("http://cloud", "shop-1"),
    channel: "whatsapp",
    claimToken: "claim",
    conversationKey: "whatsapp:123",
    generation: 1,
    id: "row-fallback",
    inboxConversationKey: "whatsapp:123",
    lastMessageAt: new Date(),
    messages: [{ id: "msg-1" }],
    phone: "123",
    replyAccount: "phone-1",
    replyTransport: "whatsapp_meta",
  };
  const sequenceFindUnique = vi
    .fn()
    .mockResolvedValueOnce({
      claimToken: "claim",
      generation: 1,
      status: "PROCESSING",
    })
    .mockResolvedValueOnce({
      claimToken: "claim",
      generation: 1,
      status: "CANCELED",
    });
  const sequenceMessageUpdateMany = vi.fn(async () => ({ count: 1 }));
  const receiptUpdateMany = vi.fn(async () => ({ count: 1 }));
  const app = {
    prisma: {
      $executeRaw: vi.fn(async () => 1),
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
        fn(app.prisma)
      ),
      botAiReplySequence: {
        findUnique: sequenceFindUnique,
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      botAiReplySequenceMessage: {
        updateMany: sequenceMessageUpdateMany,
      },
      botInboundReceipt: {
        findUnique: vi.fn(async () => null),
        updateMany: receiptUpdateMany,
      },
      inboxConversation: {
        findUnique: vi.fn(async () => ({ aiPausedAt: null })),
      },
      shopSettings: {
        findUnique: vi.fn(async () => settings),
      },
    },
    log: { warn: vi.fn() },
  } as unknown as FastifyInstance;
  mock.claim.mockResolvedValueOnce([sequence]).mockResolvedValue([]);
  mock.settings.mockResolvedValue(settings);
  mock.process.mockImplementation((_ctx, _claim, t: InboundTransport) =>
    t.sendWithId?.("resposta")
  );
  const hookResults: boolean[] = [];
  mock.send.mockImplementation(
    async (
      _db,
      _log,
      _settings,
      _channel,
      _phone,
      _at,
      _text,
      _id,
      _signal,
      beforeSend
    ) => {
      hookResults.push(await beforeSend(), await beforeSend());
      return {
        error: "cancelado",
        preSendFailure: true,
        success: false,
      };
    }
  );
  const stop = startBotAiSequenceWorker(app);
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(hookResults).toEqual([true, false]);
    expect(sequenceFindUnique).toHaveBeenCalledTimes(2);
    expect(receiptUpdateMany).toHaveBeenCalledTimes(1);
    expect(sequenceMessageUpdateMany).toHaveBeenCalledTimes(1);
  } finally {
    await stop();
  }
});

it("usa o recibo primário da confirmação como chave de envio e cobertura", async () => {
  vi.useFakeTimers();
  const settings = {
    botAiEnabled: true,
    cloudApiUrl: "http://cloud",
    cloudShopId: "shop-1",
    cloudEntitlements: ["sms"],
    cloudShopTokenEncrypted: "test",
    cloudSyncedAt: new Date(),
    smsEnabled: true,
  };
  const sequence = {
    aiCloudAccount: botAiCloudPairingAccount("http://cloud", "shop-1"),
    id: "row-quote",
    channel: "sms",
    conversationKey: "sms:123",
    phone: "123",
    generation: 2,
    claimToken: "claim",
    lastMessageAt: new Date(),
    messages: [{ id: "msg-1" }],
    replyAccount: "sms-account",
    replyTransport: "sms_lan",
  };
  const receiptUpdateMany = vi.fn(async () => ({ count: 1 }));
  const sequenceMessageUpdateMany = vi.fn(async () => ({ count: 1 }));
  const app = {
    prisma: {
      $executeRaw: vi.fn(async () => 1),
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
        fn(app.prisma)
      ),
      botAiReplySequence: {
        findUnique: vi.fn(async () => ({
          claimToken: "claim",
          generation: 2,
          status: "PROCESSING",
        })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      botAiReplySequenceMessage: {
        updateMany: sequenceMessageUpdateMany,
      },
      botInboundReceipt: {
        findUnique: vi.fn(async () => null),
        updateMany: receiptUpdateMany,
      },
      inboxConversation: {
        findUnique: vi.fn(async () => ({ aiPausedAt: null })),
      },
      shopSettings: {
        findUnique: vi.fn(async () => settings),
      },
    },
    log: { warn: vi.fn() },
  } as unknown as FastifyInstance;
  mock.claim.mockResolvedValueOnce([sequence]).mockResolvedValue([]);
  mock.settings.mockResolvedValue(settings);
  mock.process.mockImplementation((_ctx, _claim, t: InboundTransport) =>
    t.sendWithId?.(
      "confirmação",
      undefined,
      ["bot-ai-quote-decision:quote-1"],
      ["msg-1"]
    )
  );
  mock.send.mockImplementation(
    async (
      _db,
      _log,
      _settings,
      _channel,
      _phone,
      _at,
      _text,
      _id,
      _signal,
      beforeSend
    ) => ((await beforeSend()) ? { success: true } : { success: false })
  );
  const stop = startBotAiSequenceWorker(app);
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(mock.send.mock.calls[0][7]).toBe("bot-ai-quote-decision:quote-1");
    expect(receiptUpdateMany).toHaveBeenCalledWith({
      data: { replySubmittedAt: expect.any(Date), replyText: "confirmacao" },
      where: {
        channel: "sms",
        externalId: "bot-ai-quote-decision:quote-1",
        replySubmittedAt: null,
      },
    });
    expect(sequenceMessageUpdateMany).toHaveBeenCalledWith({
      data: {
        submissionRejectedAt: null,
        submittedExternalId: "bot-ai-quote-decision:quote-1",
        submittedGeneration: 2,
      },
      where: { id: { in: ["msg-1"] }, sequenceId: "row-quote" },
    });
  } finally {
    await stop();
  }
});

it("encaminha a rota pinned mesmo quando a conta Meta não tem identidade", async () => {
  vi.useFakeTimers();
  const settings = {
    botAiEnabled: true,
    cloudApiUrl: "http://cloud",
    cloudEntitlements: ["whatsapp-bot"],
    cloudShopTokenEncrypted: "test",
    cloudSyncedAt: new Date(),
    whatsappBotDisclaimerAt: new Date(),
    whatsappEnabled: true,
    whatsappTransport: "meta",
  };
  const sequence = {
    channel: "whatsapp",
    claimToken: "claim",
    conversationKey: "whatsapp:123#bot-ai-route:route",
    generation: 1,
    id: "row-meta",
    inboxConversationKey: "whatsapp:123",
    lastMessageAt: new Date(),
    messages: [],
    phone: "123",
    replyAccount: "",
    replyTransport: "whatsapp_meta",
  };
  const app = {
    prisma: { botAiReplySequence: { updateMany: vi.fn() } },
    log: { warn: vi.fn() },
  } as unknown as FastifyInstance;
  mock.claim.mockResolvedValueOnce([sequence]).mockResolvedValue([]);
  mock.settings.mockResolvedValue(settings);
  mock.process.mockImplementation((_ctx, _claim, t: InboundTransport) =>
    t.send("olá")
  );
  mock.send.mockResolvedValue({ success: true });
  const stop = startBotAiSequenceWorker(app);
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(mock.send.mock.calls[0][10]).toEqual({
      account: "",
      transport: "whatsapp_meta",
    });
  } finally {
    await stop();
  }
});

it.each([
  ["sms_cloud", false, true],
  ["sms_lan", false, false],
] as const)("gate SMS respeita o transporte pinned: %s", async (replyTransport, smsEnabled, expectedEnabled) => {
  vi.useFakeTimers();
  const settings = {
    botAiEnabled: true,
    cloudApiUrl: "http://cloud",
    cloudEntitlements: ["sms"],
    cloudShopTokenEncrypted: "test",
    cloudSyncedAt: new Date(),
    smsEnabled,
  };
  const sequence = {
    channel: "sms",
    claimToken: "claim",
    conversationKey: "sms:123",
    generation: 1,
    id: "row-transport",
    messages: [],
    phone: "123",
    replyAccount: "account",
    replyTransport,
  };
  const app = {
    prisma: { botAiReplySequence: { updateMany: vi.fn() } },
    log: { warn: vi.fn() },
  } as unknown as FastifyInstance;
  let enabled: boolean | undefined;
  mock.claim.mockResolvedValueOnce([sequence]).mockResolvedValue([]);
  mock.settings.mockResolvedValue(settings);
  mock.process.mockImplementation((ctx) => {
    enabled = ctx.ai?.enabled;
    return Promise.resolve();
  });
  const stop = startBotAiSequenceWorker(app);
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(enabled).toBe(expectedEnabled);
  } finally {
    await stop();
  }
});

it.each([
  ["shop-1", false],
  ["shop-2", true],
] as const)("vincula a composição SMS Cloud ao pairing original: %s", async (currentShopId, rejected) => {
  vi.useFakeTimers();
  const settings = {
    botAiEnabled: true,
    cloudApiUrl: "http://cloud",
    cloudEntitlements: ["sms"],
    cloudShopId: currentShopId,
    cloudShopTokenEncrypted: "test",
    cloudSyncedAt: new Date(),
  };
  const sequence = {
    aiCloudAccount: botAiCloudPairingAccount("http://cloud", "shop-1"),
    channel: "sms",
    claimToken: "claim",
    conversationKey: "sms:123",
    generation: 1,
    id: "row-cloud-pairing",
    messages: [],
    phone: "123",
    replyAccount: smsCloudReplyAccount("http://cloud", "shop-1"),
    replyTransport: "sms_cloud",
  };
  const app = {
    prisma: {
      botAiReplySequence: {
        findUnique: vi.fn(async () => ({
          claimToken: "claim",
          generation: 1,
          status: "PROCESSING",
        })),
        updateMany: vi.fn(),
      },
    },
    log: { warn: vi.fn() },
  } as unknown as FastifyInstance;
  let beforeAiCall: (() => Promise<void>) | undefined;
  mock.claim.mockResolvedValueOnce([sequence]).mockResolvedValue([]);
  mock.settings.mockResolvedValue(settings);
  mock.process.mockImplementation(
    (
      _ctx,
      _claim,
      _transport: InboundTransport,
      beforeAi: () => Promise<void>
    ) => {
      beforeAiCall = beforeAi;
      return Promise.resolve();
    }
  );
  const stop = startBotAiSequenceWorker(app);
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(beforeAiCall).toBeTypeOf("function");
    if (rejected) {
      await expect(beforeAiCall?.()).rejects.toThrow(
        "Deferred Cloud pairing changed"
      );
    } else {
      await expect(beforeAiCall?.()).resolves.toBeUndefined();
    }
  } finally {
    await stop();
  }
});

it("rejeita composição quando a pairing Cloud atual deixa de ser a origem, mesmo fora de SMS Cloud", async () => {
  vi.useFakeTimers();
  const settings = {
    botAiEnabled: true,
    cloudApiUrl: "http://cloud",
    cloudEntitlements: ["whatsapp-bot"],
    cloudShopId: "shop-2",
    cloudShopTokenEncrypted: "test",
    cloudSyncedAt: new Date(),
    whatsappEnabled: true,
  };
  const sequence = {
    aiCloudAccount: botAiCloudPairingAccount("http://cloud", "shop-1"),
    channel: "whatsapp",
    claimToken: "claim",
    conversationKey: "whatsapp:123",
    generation: 1,
    id: "row-ai-pairing",
    messages: [],
    phone: "123",
    replyAccount: "phone-1",
    replyTransport: "whatsapp_meta",
  };
  const app = {
    prisma: {
      botAiReplySequence: {
        findUnique: vi.fn(async () => ({
          claimToken: "claim",
          generation: 1,
          status: "PROCESSING",
        })),
        updateMany: vi.fn(),
      },
    },
    log: { warn: vi.fn() },
  } as unknown as FastifyInstance;
  let beforeAiCall: (() => Promise<void>) | undefined;
  mock.claim.mockResolvedValueOnce([sequence]).mockResolvedValue([]);
  mock.settings.mockResolvedValue(settings);
  mock.process.mockImplementation(
    (
      _ctx,
      _claim,
      _transport: InboundTransport,
      beforeAi: () => Promise<void>
    ) => {
      beforeAiCall = beforeAi;
      return Promise.resolve();
    }
  );
  const stop = startBotAiSequenceWorker(app);
  try {
    await vi.advanceTimersByTimeAsync(1000);
    await expect(beforeAiCall?.()).rejects.toThrow(
      "Deferred Cloud pairing changed"
    );
  } finally {
    await stop();
  }
});

it("rejeita composição se o snapshot capturado usou outra pairing Cloud", async () => {
  vi.useFakeTimers();
  const base = {
    botAiEnabled: true,
    cloudApiUrl: "http://cloud",
    cloudEntitlements: ["whatsapp-bot"],
    cloudShopTokenEncrypted: "test",
    cloudSyncedAt: new Date(),
    whatsappEnabled: true,
  };
  const sequence = {
    aiCloudAccount: botAiCloudPairingAccount("http://cloud", "shop-1"),
    channel: "whatsapp",
    claimToken: "claim",
    conversationKey: "whatsapp:123",
    generation: 1,
    id: "row-ai-captured-pairing",
    messages: [],
    phone: "123",
    replyAccount: "phone-1",
    replyTransport: "whatsapp_meta",
  };
  const app = {
    prisma: {
      botAiReplySequence: {
        findUnique: vi.fn(async () => ({
          claimToken: "claim",
          generation: 1,
          status: "PROCESSING",
        })),
        updateMany: vi.fn(),
      },
    },
    log: { warn: vi.fn() },
  } as unknown as FastifyInstance;
  let beforeAiCall: (() => Promise<void>) | undefined;
  mock.claim.mockResolvedValueOnce([sequence]).mockResolvedValue([]);
  mock.settings
    .mockResolvedValueOnce({ ...base, cloudShopId: "shop-2" })
    .mockResolvedValue({ ...base, cloudShopId: "shop-1" });
  mock.process.mockImplementation(
    (
      _ctx,
      _claim,
      _transport: InboundTransport,
      beforeAi: () => Promise<void>
    ) => {
      beforeAiCall = beforeAi;
      return Promise.resolve();
    }
  );
  const stop = startBotAiSequenceWorker(app);
  try {
    await vi.advanceTimersByTimeAsync(1000);
    await expect(beforeAiCall?.()).rejects.toThrow(
      "Deferred Cloud pairing changed"
    );
  } finally {
    await stop();
  }
});

it("não inicia o pedido Cloud se a sequência foi cancelada durante a preparação", async () => {
  vi.useFakeTimers();
  const settings = {
    botAiEnabled: true,
    cloudApiUrl: "http://cloud",
    cloudEntitlements: ["whatsapp-bot"],
    cloudShopId: "shop-1",
    cloudShopTokenEncrypted: "test",
    cloudSyncedAt: new Date(),
    whatsappEnabled: true,
  };
  const sequence = {
    aiCloudAccount: botAiCloudPairingAccount("http://cloud", "shop-1"),
    channel: "whatsapp",
    claimToken: "claim",
    conversationKey: "whatsapp:123",
    generation: 1,
    id: "row-ai-cancelled",
    messages: [],
    phone: "123",
    replyAccount: "phone-1",
    replyTransport: "whatsapp_meta",
  };
  const app = {
    prisma: {
      botAiReplySequence: {
        findUnique: vi.fn(async () => ({
          claimToken: null,
          generation: 2,
          status: "DONE",
        })),
        updateMany: vi.fn(),
      },
    },
    log: { warn: vi.fn() },
  } as unknown as FastifyInstance;
  let beforeAiCall: (() => Promise<void>) | undefined;
  mock.claim.mockResolvedValueOnce([sequence]).mockResolvedValue([]);
  mock.settings.mockResolvedValue(settings);
  mock.process.mockImplementation(
    (
      _ctx,
      _claim,
      _transport: InboundTransport,
      beforeAi: () => Promise<void>
    ) => {
      beforeAiCall = beforeAi;
      return Promise.resolve();
    }
  );
  const stop = startBotAiSequenceWorker(app);
  try {
    await vi.advanceTimersByTimeAsync(1000);
    await expect(beforeAiCall?.()).rejects.toThrow(
      "Deferred AI sequence no longer owned"
    );
  } finally {
    await stop();
  }
});
