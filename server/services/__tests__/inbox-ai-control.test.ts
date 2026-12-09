import type { PrismaClient } from "@generated/client";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inboxRoutes } from "../../routes/inbox.js";
import type { BotReplyCtx, InboundMessage } from "../bot-intents.js";
import { handleInboundMessage } from "../bot-intents.js";
import {
  buildHandoffSummary,
  claimAiReplySlot,
  detectReplyLang,
  limitReachedMessage,
  maskHandoffSummary,
  releaseConversationToAi,
  takeoverConversation,
  tryTriggerLimitHandoff,
} from "../inbox-ai-control.js";

const mockCloudFetch = vi.fn();
vi.mock("../cloud.service.js", () => ({
  cloudFetch: (...args: unknown[]) => mockCloudFetch(...args),
}));

const mockSendApprovedDraft = vi.fn(async (...args: unknown[]) => {
  const beforeTransport = args[6] as (() => Promise<void>) | undefined;
  await beforeTransport?.();
  return { error: undefined };
});
vi.mock("../staff-inbox-tools.js", () => ({
  reconcileStaleSending: vi.fn(async () => false),
  runStaffInboxTool: vi.fn(),
  STALE_SENDING_MS: 60_000,
  sendApprovedDraft: (...args: unknown[]) => mockSendApprovedDraft(...args),
}));

interface FakeConv {
  aiPausedAt: Date | null;
  aiReplyCount: number;
  aiReplyWindowStart: Date | null;
  assignedToId: string | null;
  channel: string;
  conversationKey: string;
  customerId: string | null;
  escalatedAt: Date | null;
  handoffSummary: string | null;
  id: string;
  lastInboundAt: Date | null;
  lastMessageAt: Date;
  lastOutboundAt: Date | null;
  phone: string;
  status: string;
  unreadCount: number;
}

function makeFakeDb() {
  const convs = new Map<string, FakeConv>();
  const conv: FakeConv = {
    aiPausedAt: null,
    aiReplyCount: 0,
    aiReplyWindowStart: null,
    assignedToId: null,
    channel: "whatsapp",
    conversationKey: "whatsapp:351912345678",
    customerId: "cust-1",
    escalatedAt: null,
    handoffSummary: null,
    id: "conv-1",
    lastInboundAt: null,
    lastMessageAt: new Date("2026-12-06T10:00:00Z"),
    lastOutboundAt: null,
    phone: "351912345678",
    status: "OPEN",
    unreadCount: 0,
  };
  convs.set(conv.id, conv);

  const prisma = {
    $executeRaw: vi.fn((_strings: TemplateStringsArray, ...vals: unknown[]) => {
      const cutoff = vals[0] as Date;
      const now = vals[2] as Date;
      const id = vals[3] as string;
      const limit = vals[5] as number;
      const row = convs.get(id);
      if (!row || row.aiPausedAt !== null) {
        return Promise.resolve(0);
      }
      const expired =
        row.aiReplyWindowStart === null || row.aiReplyWindowStart <= cutoff;
      if (!expired && row.aiReplyCount >= limit) {
        return Promise.resolve(0);
      }
      if (expired) {
        row.aiReplyCount = 1;
        row.aiReplyWindowStart = now;
      } else {
        row.aiReplyCount += 1;
      }
      return Promise.resolve(1);
    }),
    $queryRaw: vi.fn(() =>
      Promise.resolve([
        { id: "cust-1", name: "Maria Silva", phone: "912345678" },
      ])
    ),
    $transaction: vi.fn((arg: unknown) => {
      if (typeof arg === "function") {
        return (arg as (tx: unknown) => Promise<unknown>)(prisma);
      }
      return Promise.all(arg as Promise<unknown>[]);
    }),
    auditLog: {
      findFirst: vi.fn(() => Promise.resolve(null)),
    },
    botInboundReceipt: {
      findUnique: vi.fn(() => Promise.resolve(null)),
      upsert: vi.fn((args: { create: Record<string, unknown> }) =>
        Promise.resolve({ id: "receipt-1", ...args.create })
      ),
    },
    businessMessage: {
      create: vi.fn((args: { data: Record<string, unknown> }) =>
        Promise.resolve({
          id: `msg-${Math.random().toString(36).slice(2, 8)}`,
          ...args.data,
        })
      ),
      findFirst: vi.fn(() => Promise.resolve(null)),
      findMany: vi.fn(() => Promise.resolve([])),
      updateMany: vi.fn(() => Promise.resolve({ count: 0 })),
    },
    customer: {
      update: vi.fn(() => Promise.resolve({})),
    },
    jobQuote: {
      findUnique: vi.fn(() => Promise.resolve(null)),
    },
    inAppNotification: {
      createManyAndReturn: vi.fn(() => Promise.resolve([])),
    },
    inboxConversation: {
      findMany: vi.fn(() =>
        Promise.resolve(
          Array.from(convs.values()).map((c) => ({
            ...c,
            assignedTo: c.assignedToId
              ? { id: c.assignedToId, name: "Ana" }
              : null,
            customer: { id: "cust-1", name: "Maria Silva", phone: "912345678" },
            messages: [],
          }))
        )
      ),
      findUnique: vi.fn((args: { where: { id: string } }) => {
        const c = convs.get(args.where.id);
        if (!c) {
          return Promise.resolve(null);
        }
        return Promise.resolve({
          ...c,
          assignedTo: c.assignedToId
            ? { id: c.assignedToId, name: "Ana" }
            : null,
          customer: { id: "cust-1", name: "Maria Silva", phone: "912345678" },
        });
      }),
      update: vi.fn(
        (args: { data: Partial<FakeConv>; where: { id: string } }) => {
          const c = convs.get(args.where.id);
          if (!c) {
            return Promise.reject(new Error("not found"));
          }
          Object.assign(c, args.data);
          return Promise.resolve(c);
        }
      ),
      updateMany: vi.fn(
        (args: {
          data: Partial<FakeConv>;
          where: {
            aiPausedAt?: Date | null;
            aiReplyCount?: { gte?: number };
            aiReplyWindowStart?: { gt?: Date };
            id: string;
          };
        }) => {
          const c = convs.get(args.where.id);
          if (!c) {
            return Promise.resolve({ count: 0 });
          }
          if (args.where.aiPausedAt === null && c.aiPausedAt !== null) {
            return Promise.resolve({ count: 0 });
          }
          if (
            args.where.aiPausedAt instanceof Date &&
            c.aiPausedAt?.getTime() !== args.where.aiPausedAt.getTime()
          ) {
            return Promise.resolve({ count: 0 });
          }
          if (
            args.where.aiReplyCount?.gte !== undefined &&
            c.aiReplyCount < args.where.aiReplyCount.gte
          ) {
            return Promise.resolve({ count: 0 });
          }
          if (
            args.where.aiReplyWindowStart?.gt !== undefined &&
            (c.aiReplyWindowStart === null ||
              c.aiReplyWindowStart <= args.where.aiReplyWindowStart.gt)
          ) {
            return Promise.resolve({ count: 0 });
          }
          Object.assign(c, args.data);
          return Promise.resolve({ count: 1 });
        }
      ),
      upsert: vi.fn(() => Promise.resolve(conv)),
    },
    inboxDraft: {
      create: vi.fn(async () => ({ id: "draft-1" })),
      findUnique: vi.fn(async () => ({
        approvedAt: null,
        conversationId: "conv-1",
        id: "draft-1",
        status: "PENDING",
      })),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    job: {
      findMany: vi.fn(async () => [
        {
          color: null,
          customer: { name: "Maria Silva" },
          depositAmount: null,
          device: { brand: { name: "Apple" }, model: "iPhone 15" },
          estimatedCost: null,
          estimatedDate: null,
          externalRepairs: [],
          id: "job-1",
          isWarrantyRepair: false,
          jobCode: "REP-2026-000001-ABC",
          loanerLoans: [],
          notes: [],
          partsUsed: [],
          partsWaiting: [],
          payments: [],
          portalPublishedAt: null,
          portalToken: null,
          // Um orçamento por responder — sem ele o modo só-regras (AT2b)
          // nem chama a Cloud em conversas pausadas e estes testes
          // perdiam a cobertura de integração desse caminho.
          quotes: [
            {
              amount: { toNumber: () => 120 },
              id: "q1",
              note: null,
              sentAt: new Date("2026-12-06T09:00:00.000Z"),
              status: "SENT",
              version: 1,
            },
          ],
          repairs: [],
          status: "IN_REPAIR",
        },
      ]),
    },
    shopSettings: {
      findUnique: vi.fn(async () => ({
        botAiEnabled: true,
        botAiMaxRepliesPerConv: 3,
        cloudEntitlements: ["whatsapp-bot", "ai-inbox"],
        cloudSyncedAt: new Date(),
        countryCode: "PT",
        id: "default",
      })),
    },
    user: {
      findMany: vi.fn(async () => []),
    },
  };

  return { conv, prisma: prisma as unknown as PrismaClient };
}

function makeCtx(prisma: PrismaClient, maxRepliesPerConv = 3): BotReplyCtx {
  return {
    ai: {
      apiUrl: "https://cloud.test",
      avgRepairDaysAfterPart: 1,
      botInfoText: null,
      channel: "whatsapp",
      enabled: true,
      maxRepliesPerConv,
      module: "whatsapp-bot",
      modules: ["whatsapp-bot", "ai-inbox"],
      token: "tok-1",
    },
    currency: "EUR",
    inbox: { channel: "whatsapp", enabled: true },
    locale: "pt",
    log: {
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    } as unknown as BotReplyCtx["log"],
    notifyCtx: undefined,
    prisma,
    shopLabel: "Loja Teste",
  };
}

function makeMsg(id: string, text: string): InboundMessage {
  return {
    createdAt: new Date().toISOString(),
    fromPhone: "351912345678",
    id,
    messageType: "text",
    text,
  };
}

describe("AT2 — limite de respostas da IA por conversa e Assumir/Devolver", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCloudFetch.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("duas mensagens quase em simultâneo no limite: só uma resposta da IA passa e há um único aviso", async () => {
    const { conv, prisma } = makeFakeDb();
    conv.aiReplyCount = 2;
    conv.aiReplyWindowStart = new Date();
    const ctx = makeCtx(prisma, 3);

    mockCloudFetch.mockResolvedValue({
      body: {
        escalate: false,
        reply: "Resposta da IA",
        type: "reply",
        via: "ia",
      },
      ok: true,
      status: 200,
    });

    const sent: string[] = [];
    const transport = {
      channelLabel: "WhatsApp",
      send: vi.fn((txt: string) => {
        sent.push(txt);
        return Promise.resolve(true);
      }),
    };

    await Promise.all([
      handleInboundMessage(ctx, makeMsg("m1", "primeira pergunta"), transport),
      handleInboundMessage(ctx, makeMsg("m2", "segunda pergunta"), transport),
    ]);

    expect(sent.filter((s) => s === "Resposta da IA")).toHaveLength(1);
    expect(sent.filter((s) => s === limitReachedMessage("pt"))).toHaveLength(1);
    expect(conv.aiReplyCount).toBe(3);
    expect(conv.aiPausedAt).not.toBeNull();
    expect(conv.escalatedAt).not.toBeNull();
    expect(conv.handoffSummary).toContain("Limite de respostas da IA atingido");
  });

  it("falha ao pré-escrever o recibo no limite reverte a pausa dessa tentativa", async () => {
    const { conv, prisma } = makeFakeDb();
    conv.aiReplyCount = 3;
    conv.aiReplyWindowStart = new Date();
    const ctx = makeCtx(prisma, 3);
    mockCloudFetch.mockResolvedValue({
      body: { escalate: false, reply: "Resposta IA", type: "reply", via: "ia" },
      ok: true,
      status: 200,
    });
    const upsertReceipt = prisma.botInboundReceipt
      .upsert as unknown as ReturnType<typeof vi.fn>;
    upsertReceipt.mockRejectedValueOnce(new Error("db down"));
    const send = vi.fn(() => Promise.resolve(true));
    const out = await handleInboundMessage(
      ctx,
      makeMsg("m-limit-receipt-failure", "Hello, please check my phone"),
      { channelLabel: "WhatsApp", send }
    );
    expect(out?.sent).toBe(false);
    expect(out?.receiptIncomplete).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(conv.aiPausedAt).toBeNull();
    expect(conv.escalatedAt).toBeNull();
  });

  it("ao chegar ao limite: envia um aviso ao cliente, escala e nas mensagens seguintes não há mais IA nem avisos", async () => {
    const { conv, prisma } = makeFakeDb();
    conv.aiReplyCount = 3;
    conv.aiReplyWindowStart = new Date();
    const ctx = makeCtx(prisma, 3);

    mockCloudFetch.mockResolvedValue({
      body: { escalate: false, reply: "Resposta IA", type: "reply", via: "ia" },
      ok: true,
      status: 200,
    });

    const sent: string[] = [];
    const transport = {
      channelLabel: "WhatsApp",
      send: vi.fn((txt: string) => {
        sent.push(txt);
        return Promise.resolve(true);
      }),
    };

    // Mensagem no limite → 1 aviso em EN + escalada
    await handleInboundMessage(
      ctx,
      makeMsg("m-limit", "Hello, please check my phone screen repair price"),
      transport
    );
    expect(sent).toEqual([limitReachedMessage("en")]);
    expect(conv.escalatedAt).not.toBeNull();
    expect(conv.aiPausedAt).not.toBeNull();

    // Mensagem seguinte → a IA continua calada: o único contacto com a
    // Cloud é o pedido só-regras do AT2b (para o SIM/NÃO de orçamentos
    // continuar a registar-se). Esta mensagem não traz decisão — sem
    // resposta ao cliente e sem repetir o aviso.
    const cloudCallsAfterLimit = mockCloudFetch.mock.calls.length;
    await handleInboundMessage(
      ctx,
      makeMsg("m-after", "Still waiting for an answer"),
      transport
    );
    const afterCalls = mockCloudFetch.mock.calls.slice(cloudCallsAfterLimit);
    expect(afterCalls).toHaveLength(1);
    expect(
      (afterCalls[0]?.[2] as { body?: { rulesOnly?: boolean } })?.body
        ?.rulesOnly
    ).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("regras determinísticas (via='regra' e PARAR) não contam para o limite", async () => {
    const { conv, prisma } = makeFakeDb();
    const ctx = makeCtx(prisma, 3);

    mockCloudFetch.mockResolvedValue({
      body: {
        escalate: false,
        reply: "A tua reparação REP-2026-000001-ABC está em reparação.",
        type: "reply",
        via: "regra",
      },
      ok: true,
      status: 200,
    });

    const transport = {
      channelLabel: "WhatsApp",
      send: vi.fn(async () => true),
    };

    await handleInboundMessage(
      ctx,
      makeMsg("m-rule", "REP-2026-000001-ABC"),
      transport
    );
    expect(conv.aiReplyCount).toBe(0);
    expect(conv.aiPausedAt).toBeNull();

    await handleInboundMessage(ctx, makeMsg("m-stop", "PARAR"), transport);
    expect(conv.aiReplyCount).toBe(0);
  });

  it("assumir cala a IA, responder à mão também, e devolver repõe o contador e reativa a IA", async () => {
    const { conv, prisma } = makeFakeDb();
    const ctx = makeCtx(prisma, 3);
    mockCloudFetch.mockResolvedValue({
      body: { escalate: false, reply: "Olá da IA", type: "reply", via: "ia" },
      ok: true,
      status: 200,
    });

    const sent: string[] = [];
    const transport = {
      channelLabel: "WhatsApp",
      send: vi.fn((txt: string) => {
        sent.push(txt);
        return Promise.resolve(true);
      }),
    };

    // Assumir → IA cala-se
    await takeoverConversation(prisma, conv.id, "user-1");
    expect(conv.aiPausedAt).not.toBeNull();
    expect(conv.assignedToId).toBe("user-1");

    await handleInboundMessage(
      ctx,
      makeMsg("m-paused", "estão abertos?"),
      transport
    );
    // AT2b — a IA fica calada, mas o SIM/NÃO de orçamentos continua a
    // registar-se: o único contacto com a Cloud é em modo só-regras e,
    // sem decisão de orçamento aplicável, nada sai ao cliente.
    expect(mockCloudFetch).toHaveBeenCalledTimes(1);
    expect(
      (
        mockCloudFetch.mock.calls[0]?.[2] as {
          body?: { rulesOnly?: boolean };
        }
      )?.body?.rulesOnly
    ).toBe(true);
    expect(sent).toHaveLength(0);

    // Devolver à IA → repõe contador, limpa escalada/pausa e responde na próxima mensagem
    conv.aiReplyCount = 3;
    conv.escalatedAt = new Date();
    conv.handoffSummary = "Resumo antigo";
    await releaseConversationToAi(prisma, conv.id);
    expect(conv.aiPausedAt).toBeNull();
    expect(conv.aiReplyCount).toBe(0);
    expect(conv.escalatedAt).toBeNull();
    expect(conv.handoffSummary).toBeNull();

    await handleInboundMessage(
      ctx,
      makeMsg("m-resumed", "qual o horário?"),
      transport
    );
    // Devolvida à IA, a mensagem seguinte volta ao pipeline normal —
    // sem rulesOnly — e responde.
    expect(mockCloudFetch).toHaveBeenCalledTimes(2);
    expect(
      (
        mockCloudFetch.mock.calls[1]?.[2] as {
          body?: { rulesOnly?: boolean };
        }
      )?.body?.rulesOnly
    ).toBeUndefined();
    expect(sent).toEqual(["Olá da IA"]);
    expect(conv.aiReplyCount).toBe(1);
  });

  it("janela móvel de 24 h com relógio falso repõe o contador ao expirar", async () => {
    vi.useFakeTimers();
    const start = new Date("2026-12-06T09:00:00Z");
    vi.setSystemTime(start);

    const { conv, prisma } = makeFakeDb();
    expect(await claimAiReplySlot(prisma, conv.id, 3, start)).toBe(true);
    expect(await claimAiReplySlot(prisma, conv.id, 3, start)).toBe(true);
    expect(await claimAiReplySlot(prisma, conv.id, 3, start)).toBe(true);
    // 4.ª dentro das 24h falha
    expect(
      await claimAiReplySlot(
        prisma,
        conv.id,
        3,
        new Date(start.getTime() + 23 * 60 * 60 * 1000)
      )
    ).toBe(false);

    // Passadas 24h01m → janela reabre e contador volta a 1
    const after24h = new Date(start.getTime() + 24 * 60 * 60 * 1000 + 60_000);
    vi.setSystemTime(after24h);
    expect(await claimAiReplySlot(prisma, conv.id, 3, after24h)).toBe(true);
    expect(conv.aiReplyCount).toBe(1);
    expect(conv.aiReplyWindowStart?.getTime()).toBe(after24h.getTime());
  });

  it("resumo determinístico mascara dados pessoais para quem não tem permissão inbox:manage", async () => {
    const raw = buildHandoffSummary({
      aiReplies: 3,
      jobCode: "REP-2026-000001-ABC",
      lastMessage:
        "Liguem para 912345678 ou joao@exemplo.pt, NIF 214365879 por favor",
      reason: "ai_limit",
    });
    expect(raw).toContain("REP-2026-000001-ABC");
    expect(raw).toContain("Respostas da IA (24h): 3");

    const masked = maskHandoffSummary(raw, false);
    expect(masked).not.toContain("912345678");
    expect(masked).not.toContain("joao@exemplo.pt");
    expect(masked).not.toContain("214365879");
    expect(masked).toContain("REP-2026-000001-ABC");
    expect(maskHandoffSummary(raw, true)).toBe(raw);

    // Verifica nas rotas reais (/inbox/conversations/:id e /reply)
    const { conv, prisma } = makeFakeDb();
    conv.handoffSummary = raw;

    const buildTestServer = async (role: "OWNER" | "TECHNICIAN") => {
      const app = Fastify();
      app.decorate("prisma", prisma);
      app.decorate("auth", {
        api: {
          userHasPermission: vi.fn(
            (arg: {
              body: { permissions: { inbox?: string[] }; role: string };
            }) => {
              const wanted = arg.body.permissions.inbox ?? [];
              const allowed =
                arg.body.role === "OWNER"
                  ? ["view", "send", "manage"]
                  : ["view", "send"];
              return Promise.resolve({
                success: wanted.every((p) => allowed.includes(p)),
              });
            }
          ),
        },
      } as never);
      app.addHook("onRequest", (req, _reply, done) => {
        req.user = { id: "u-1", role } as never;
        req.locale = "pt";
        done();
      });
      await app.register(inboxRoutes, { prefix: "/inbox" });
      await app.ready();
      return app;
    };

    const techApp = await buildTestServer("TECHNICIAN");
    const techRes = await techApp.inject({
      method: "GET",
      url: "/inbox/conversations/conv-1",
    });
    expect(techRes.statusCode).toBe(200);
    const techSummary = techRes.json().data.handoffSummary as string;
    expect(techSummary).not.toContain("912345678");
    expect(techSummary).not.toContain("joao@exemplo.pt");
    expect(techSummary).not.toContain("214365879");

    // Responder à mão como técnico também assume a conversa e pausa a IA
    const replyRes = await techApp.inject({
      method: "POST",
      payload: { texto: "Já estou a ver o seu caso." },
      url: "/inbox/conversations/conv-1/reply",
    });
    expect(replyRes.statusCode).toBe(200);
    expect(conv.aiPausedAt).not.toBeNull();
    expect(conv.assignedToId).toBe("u-1");

    const ownerApp = await buildTestServer("OWNER");
    const ownerRes = await ownerApp.inject({
      method: "GET",
      url: "/inbox/conversations/conv-1",
    });
    expect(ownerRes.statusCode).toBe(200);
    expect(ownerRes.json().data.handoffSummary).toBe(raw);
  });

  it("deteta PT/EN/ES/FR para a mensagem curta de passagem a colega", () => {
    expect(
      detectReplyLang("Bonjour, quand mon téléphone sera prêt?", "pt")
    ).toBe("fr");
    expect(detectReplyLang("Hola, gracias por el presupuesto", "pt")).toBe(
      "es"
    );
    expect(detectReplyLang("Hello, please check my repair", "pt")).toBe("en");
    expect(detectReplyLang("Olá, quando fica pronta a reparação?", "en")).toBe(
      "pt"
    );
    expect(tryTriggerLimitHandoff).toBeTypeOf("function");
  });
});
