import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  askBotAi: vi.fn(),
  cancelBotAiSequenceInTransaction: vi.fn(async () => undefined),
  probeBotRules: vi.fn(async () => "failure" as const),
  createManyAndReturnInAppNotifications: vi.fn(
    async (): Promise<unknown[]> => []
  ),
  findManyUsers: vi.fn(async (): Promise<unknown[]> => []),
  recordInboundMessage: vi.fn(async () => ({
    conversationId: "conv-1",
    created: false,
    messageId: "inbox-m1",
  })),
  recordOutboundMessage: vi.fn(
    async (
      _prisma: unknown,
      _log: unknown,
      _opts: Record<string, unknown>
    ) => ({
      conversationId: "conv-1",
      created: true,
      messageId: "out-1",
    })
  ),
  respondToQuote: vi.fn(
    async (): Promise<{ error?: string; jobExists: boolean }> => ({
      jobExists: true,
    })
  ),
}));

vi.mock("../bot-ai.js", () => ({
  askBotAi: mocks.askBotAi,
  probeBotRules: mocks.probeBotRules,
}));
vi.mock("../bot-ai-sequences.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../bot-ai-sequences.js")>()),
  cancelBotAiSequenceInTransaction: mocks.cancelBotAiSequenceInTransaction,
}));
vi.mock("../../repositories/notification.repository.js", () => ({
  createManyAndReturnInAppNotifications:
    mocks.createManyAndReturnInAppNotifications,
  findManyUsers: mocks.findManyUsers,
}));
vi.mock("../job-quote.service.js", () => ({
  respondToQuote: mocks.respondToQuote,
}));
// Só o registo de mensagens é substituído — constantes e o resto do
// serviço ficam reais (a conversa pausada dos testes AT2b precisa de
// espiar o que é gravado na inbox).
vi.mock("../inbox.service.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../inbox.service.js")>();
  return {
    ...original,
    recordInboundMessage: mocks.recordInboundMessage,
    recordOutboundMessage: mocks.recordOutboundMessage,
  };
});

import type { BotReplyCtx } from "../bot-intents.js";
import {
  composeReply,
  findCustomersByPhone,
  handleInboundMessage,
  revokeConsentForPhone,
} from "../bot-intents.js";

const PHONE = "351912345678";

function job(over: Record<string, unknown> = {}) {
  return {
    accessCode: "portal-token",
    color: null,
    depositAmount: null,
    device: { brand: { name: "Apple" }, model: "iPhone 13" },
    estimatedCost: null,
    estimatedDate: null,
    externalRepairs: [],
    hasLoanerDevice: false,
    id: "job-1",
    jobCode: "REP-2024-000001-AAA",
    loanerReturnedAt: null,
    notes: [],
    partsUsed: [],
    partsWaiting: [],
    payments: [],
    portalPublishedAt: null,
    quotes: [
      {
        amount: { toNumber: () => 100 },
        id: "q1",
        note: null,
        sentAt: new Date("2026-11-20T10:00:00.000Z"),
        status: "SENT",
        version: 1,
      },
    ],
    repairs: [],
    status: "IN_REPAIR",
    warrantyForJobId: null,
    ...over,
  };
}

function makeCtx(opts: {
  ai?: BotReplyCtx["ai"];
  customers?: { id: string; name: string; phone: string }[];
  inboxConversation?: { aiPausedAt: Date | null; aiReplyCount: number } | null;
  jobs?: ReturnType<typeof job>[];
  locale?: string;
}) {
  const receipts = new Map<string, Record<string, unknown>>();
  const receiptKey = (where: {
    channel_externalId: { channel: string; externalId: string };
  }) =>
    `${where.channel_externalId.channel}:${where.channel_externalId.externalId}`;
  const prisma = {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => opts.customers ?? []),
    $transaction: vi.fn(async (fn) => fn(prisma)),
    auditLog: {
      findFirst: vi.fn(
        async (): Promise<Record<string, unknown> | null> => null
      ),
    },
    businessMessage: {
      findFirst: vi.fn(async (): Promise<{ id: string } | null> => null),
    },
    botInboundReceipt: {
      findUnique: vi.fn(
        async ({ where }: { where: Parameters<typeof receiptKey>[0] }) =>
          receipts.get(receiptKey(where)) ?? null
      ),
      upsert: vi.fn(
        ({
          create,
          update,
          where,
        }: {
          create: Record<string, unknown>;
          update: Record<string, unknown>;
          where: Parameters<typeof receiptKey>[0];
        }) => {
          const key = receiptKey(where);
          const next = { ...(receipts.get(key) ?? create), ...update };
          receipts.set(key, next);
          return Promise.resolve(next);
        }
      ),
    },
    customer: {
      update: vi.fn(async () => ({})),
    },
    inboxConversation: {
      findUnique: vi.fn(async () => opts.inboxConversation ?? null),
    },
    jobQuote: {
      findUnique: vi.fn(
        async (): Promise<Record<string, unknown> | null> => null
      ),
    },
    job: {
      findMany: vi.fn(async () => opts.jobs ?? []),
    },
    shopSettings: {
      findUnique: vi.fn(async () => ({ countryCode: "PT" })),
    },
  };
  const ctx: BotReplyCtx = {
    ai: opts.ai,
    currency: "EUR",
    locale: opts.locale,
    log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } as never,
    notifyCtx: undefined,
    prisma: prisma as never,
    shopLabel: "Loja X",
    timezone: "Europe/Lisbon",
  };
  return { ctx, prisma };
}

const aiCfg = {
  apiUrl: "http://cloud",
  avgRepairDaysAfterPart: 1,
  botInfoText: "Aberto 09:00-18:00",
  channel: "whatsapp" as const,
  enabled: true,
  module: "whatsapp-bot",
  modules: ["whatsapp-bot"],
  token: "tok",
};

const msg = (text: string | null, type = "text") => ({
  createdAt: new Date().toISOString(),
  fromPhone: PHONE,
  id: "m1",
  messageType: type,
  text,
});

const cust = { id: "cust-1", name: "Ana", phone: "351912345678" };

/** Chaves estáveis do payload — arrays entram como `[]` e só o primeiro
 *  objeto contribui (a forma é igual em todos os elementos). */
function keyPaths(value: unknown, prefix = ""): string[] {
  if (Array.isArray(value)) {
    const firstObject = value.find(
      (item) => item !== null && typeof item === "object"
    );
    return firstObject ? keyPaths(firstObject, `${prefix}[]`) : [];
  }
  if (value === null || typeof value !== "object") {
    return [];
  }
  return Object.keys(value)
    .sort()
    .flatMap((key) => {
      const child = (value as Record<string, unknown>)[key];
      const path = prefix ? `${prefix}.${key}` : key;
      return [path, ...keyPaths(child, path)];
    });
}

beforeEach(() => vi.clearAllMocks());
describe("composeReply — transporte WP0.4 (regras na Cloud)", () => {
  it("PARAR revoga o consentimento localmente sem chamar a Cloud", async () => {
    const { ctx, prisma } = makeCtx({
      ai: aiCfg,
      customers: [cust],
      jobs: [job()],
    });
    const out = await composeReply(ctx, msg("PARAR"));
    expect(mocks.askBotAi).not.toHaveBeenCalled();
    expect(prisma.customer.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { whatsappConsent: false, whatsappConsentAt: null },
      })
    );
    expect(out.text).toContain("deixas de receber");
  });

  it("quote_decision: aplica respondToQuote e usa o texto de sucesso", async () => {
    mocks.askBotAi.mockResolvedValueOnce({
      action: {
        decision: "approve",
        jobCode: "REP-2024-000001-AAA",
        kind: "quote_decision",
        quoteId: "q1",
      },
      actionFailureText: "já foi respondido",
      actionSuccessText: "Orçamento aceite ✅",
      escalate: false,
      jobId: "job-1",
      reply: "",
    });
    const { ctx } = makeCtx({ ai: aiCfg, customers: [cust], jobs: [job()] });
    const out = await composeReply(ctx, msg("sim"));
    expect(mocks.respondToQuote).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        code: "REP-2024-000001-AAA",
        decision: "approve",
        phone4: PHONE.slice(-4),
        quoteId: "q1",
        trustStoredRespondToken: true,
      }),
      expect.anything()
    );
    expect(out.text).toBe("Orçamento aceite ✅");
  });

  it("quote_decision diferida passa a autoridade da sequência à gravação", async () => {
    mocks.askBotAi.mockResolvedValueOnce({
      action: {
        decision: "approve",
        jobCode: "REP-2024-000001-AAA",
        kind: "quote_decision",
        quoteId: "q1",
      },
      actionSuccessText: "Orçamento aceite ✅",
      escalate: false,
      jobId: "job-1",
      reply: "",
    });
    const { ctx } = makeCtx({ ai: aiCfg, customers: [cust], jobs: [job()] });
    const out = await composeReply(ctx, msg("sim"), false, {
      sequenceAuthority: {
        cancelVersion: 0,
        claimToken: "claim-1",
        generation: 3,
        sequenceId: "seq-1",
      },
    });
    expect(out.text).toBe("Orçamento aceite ✅");
    expect(mocks.respondToQuote).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sequenceAuthority: {
          cancelVersion: 0,
          claimToken: "claim-1",
          generation: 3,
          sequenceId: "seq-1",
        },
      }),
      expect.anything()
    );
  });

  it("quote_decision com quoteId fora do contexto não executa nada", async () => {
    mocks.askBotAi.mockResolvedValueOnce({
      action: {
        decision: "approve",
        jobCode: "REP-2024-000001-AAA",
        kind: "quote_decision",
        quoteId: "q-inventado",
      },
      actionFailureText: "Não consegui aplicar esse orçamento",
      escalate: false,
      jobId: null,
      reply: "",
    });
    const { ctx } = makeCtx({ ai: aiCfg, customers: [cust], jobs: [job()] });
    const out = await composeReply(ctx, msg("sim"));
    expect(mocks.respondToQuote).not.toHaveBeenCalled();
    expect(out.text).toBe("Não consegui aplicar esse orçamento");
  });

  it("quote_decision fora da janela não executa, mesmo com o quoteId real", async () => {
    mocks.askBotAi.mockResolvedValueOnce({
      action: {
        decision: "approve",
        jobCode: "REP-2024-000001-AAA",
        kind: "quote_decision",
        quoteId: "q1",
      },
      actionFailureText: "Não consegui aplicar esse orçamento",
      escalate: false,
      jobId: null,
      reply: "",
    });
    const { ctx } = makeCtx({ ai: aiCfg, customers: [cust], jobs: [job()] });
    const out = await composeReply(ctx, msg("sim"), false, {
      allowQuoteDecision: false,
    });
    expect(mocks.respondToQuote).not.toHaveBeenCalled();
    expect(out.text).toBe("Não consegui aplicar esse orçamento");
  });

  it("quote_decision sobre orçamento já respondido no contexto não executa nada", async () => {
    mocks.askBotAi.mockResolvedValueOnce({
      action: {
        decision: "approve",
        jobCode: "REP-2024-000001-AAA",
        kind: "quote_decision",
        quoteId: "q1",
      },
      actionFailureText: "Esse orçamento já foi respondido",
      escalate: false,
      jobId: null,
      reply: "",
    });
    const respondedJob = job({
      quotes: [
        {
          amount: { toNumber: () => 100 },
          id: "q1",
          note: null,
          sentAt: new Date("2026-11-20T10:00:00.000Z"),
          status: "APPROVED",
          version: 1,
        },
      ],
    });
    const { ctx } = makeCtx({
      ai: aiCfg,
      customers: [cust],
      jobs: [respondedJob],
    });
    const out = await composeReply(ctx, msg("sim"));
    expect(mocks.respondToQuote).not.toHaveBeenCalled();
    expect(out.text).toBe("Esse orçamento já foi respondido");
  });

  it("quote_decision recusada (SUPERSEDED) usa o texto de falha", async () => {
    mocks.askBotAi.mockResolvedValueOnce({
      action: {
        decision: "approve",
        jobCode: "REP-2024-000001-AAA",
        kind: "quote_decision",
        quoteId: "q1",
      },
      actionFailureText: "Esse orçamento já foi respondido",
      actionSuccessText: "Orçamento aceite ✅",
      escalate: false,
      jobId: null,
      reply: "",
    });
    // Recusas vêm como resultado, não exceção — sem este caminho o
    // cliente recebia confirmação de um orçamento que ficou igual.
    mocks.respondToQuote.mockResolvedValueOnce({
      error: "QUOTE_SUPERSEDED",
      jobExists: true,
    });
    const { ctx } = makeCtx({ ai: aiCfg, customers: [cust], jobs: [job()] });
    const out = await composeReply(ctx, msg("sim"));
    expect(out.text).toBe("Esse orçamento já foi respondido");
    expect(out.text).not.toContain("aceite");
  });

  it("quote_decision falha na BD → texto de falha composto na Cloud", async () => {
    mocks.askBotAi.mockResolvedValueOnce({
      action: {
        decision: "reject",
        jobCode: "REP-2024-000001-AAA",
        kind: "quote_decision",
        quoteId: "q1",
      },
      actionFailureText: "Esse orçamento já foi respondido",
      actionSuccessText: "recusado",
      escalate: false,
      jobId: null,
      reply: "",
    });
    mocks.respondToQuote.mockRejectedValueOnce(new Error("already"));
    const { ctx } = makeCtx({ ai: aiCfg, customers: [cust], jobs: [job()] });
    const out = await composeReply(ctx, msg("não"));
    expect(out.text).toBe("Esse orçamento já foi respondido");
  });

  it("Cloud em baixo (null) → escala para staff sem regras locais", async () => {
    mocks.askBotAi.mockResolvedValueOnce(null);
    const { ctx } = makeCtx({ ai: aiCfg, customers: [cust], jobs: [job()] });
    const out = await composeReply(ctx, msg("como está a minha reparação?"));
    expect(out.escalate).toBe(true);
    expect(out.text).toContain("a loja responde-te já");
    // Uma única reparação ativa: ligar o alerta a ela é seguro.
    expect(out.jobId).toBe("job-1");
  });

  it("Cloud em baixo com 2+ reparações ativas → escala sem adivinhar (jobId null)", async () => {
    mocks.askBotAi.mockResolvedValueOnce(null);
    // Mesma regra do resolveCloudJobId: sem qualquer indicação da
    // Cloud, ligar o alerta à reparação mais recente seria adivinhação.
    const { ctx } = makeCtx({
      ai: aiCfg,
      customers: [cust],
      jobs: [job(), job({ id: "job-2", jobCode: "REP-2024-000002-BBB" })],
    });
    const out = await composeReply(ctx, msg("como está a minha reparação?"));
    expect(out.escalate).toBe(true);
    expect(out.jobId).toBeNull();
  });

  it("sem configuração de canal → escala para staff", async () => {
    const { ctx } = makeCtx({ customers: [cust], jobs: [job()] });
    const out = await composeReply(ctx, msg("olá"));
    expect(mocks.askBotAi).not.toHaveBeenCalled();
    expect(out.escalate).toBe(true);
  });

  it("fallback sem cliente casado não deixa vírgula pendurada nem espaço duplo", async () => {
    const { ctx } = makeCtx({ customers: [], jobs: [] });
    const out = await composeReply(ctx, msg("olá"));
    expect(out.escalate).toBe(true);
    expect(out.text).toBe("Recebemos a tua mensagem — a loja responde-te já.");
  });

  it("dataPrevista segue o fuso do contexto quando o dia da loja difere do dia UTC", async () => {
    mocks.askBotAi.mockResolvedValue({ escalate: false, reply: "ok" });
    // 01:30 UTC de 26/11 — em Lisboa já é dia 26, em Nova Iorque
    // ainda é 25 ao fim da tarde. O fuso errado trocava o dia da
    // previsão que a Cloud lê ao cliente.
    const estimated = new Date("2026-11-26T01:30:00.000Z");
    const base = {
      ai: aiCfg,
      customers: [cust],
      jobs: [job({ estimatedDate: estimated })],
    };
    const ny = makeCtx(base);
    ny.ctx.timezone = "America/New_York";
    await composeReply(ny.ctx, msg("quando fica?"));
    expect(mocks.askBotAi.mock.calls[0]?.[2].context.jobs[0].dataPrevista).toBe(
      "2026-11-25"
    );

    mocks.askBotAi.mockClear();
    const lisbon = makeCtx(base);
    await composeReply(lisbon.ctx, msg("quando fica?"));
    expect(mocks.askBotAi.mock.calls[0]?.[2].context.jobs[0].dataPrevista).toBe(
      "2026-11-26"
    );
  });

  it("contexto usa a vistaCliente e o snapshot das chaves fica fechado", async () => {
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "ok",
    });
    const sentAt = new Date("2026-11-20T10:00:00.000Z");
    const estimated = new Date("2026-12-01T00:00:00.000Z");
    const partExpectedAt = new Date("2026-11-28T12:00:00.000Z");
    const externalReturnAt = new Date("2026-12-05T12:00:00.000Z");
    const { ctx } = makeCtx({
      ai: aiCfg,
      customers: [cust],
      jobs: [
        job({
          estimatedDate: estimated,
          externalRepairs: [
            { expectedReturnAt: externalReturnAt, status: "SENT" },
          ],
          notes: [{ content: "nota visível" }],
          partsWaiting: [{ expectedAt: partExpectedAt, partName: "ecrã" }],
          quotes: [
            {
              amount: { toNumber: () => 100 },
              id: "q1",
              note: "Inclui a peça",
              sentAt,
              status: "SENT",
              version: 1,
            },
          ],
        }),
      ],
    });
    await composeReply(ctx, msg("como está?"), false, {
      allowQuoteDecision: true,
    });
    const input = mocks.askBotAi.mock.calls[0]?.[2];
    expect(input.context.customerFirstName).toBe("Ana");
    expect(input.context.customers).toBeUndefined();
    expect(input.context.allowQuoteDecision).toBe(true);
    expect(input.context.shopLabel).toBe("Loja X");
    const j = input.context.jobs[0];
    expect(j.aparelho).toBe("Apple iPhone 13");
    expect(j.codigo).toBe("REP-2024-000001-AAA");
    expect(j.dataPrevista).toBe("2026-12-01");
    expect(j.estado).toBe("Em reparação");
    expect(j.orcamento).toMatchObject({
      enviadoEm: sentAt.toISOString(),
      estado: "por responder",
      id: "q1",
      nota: "Inclui a peça",
      versao: 1,
    });
    expect(j.orcamento.valor).toContain("100");
    expect(j.id).toBeUndefined();
    expect(j.jobCode).toBeUndefined();
    expect(j.quotes).toBeUndefined();
    // `status` (enum cru) atravessa deliberadamente: o `estado` vai
    // traduzido na língua documental da loja e as regras da Cloud não
    // podem depender de texto traduzido — não é dado pessoal extra.
    expect(j.status).toBe("IN_REPAIR");
    expect(j.orcamento.status).toBe("SENT");
    expect(input.context.messageType).toBe("text");
    // flag on + módulo ativo → aiEnabled true
    expect(input.context.aiEnabled).toBe(true);
    expect(
      keyPaths(JSON.parse(JSON.stringify(input.context)))
    ).toMatchInlineSnapshot(`
      [
        "aiEnabled",
        "allowQuoteDecision",
        "currency",
        "customerFirstName",
        "jobs",
        "jobs[].aparelho",
        "jobs[].codigo",
        "jobs[].dataPrevista",
        "jobs[].diasAtraso",
        "jobs[].emPausa",
        "jobs[].emprestimo",
        "jobs[].estado",
        "jobs[].garantia",
        "jobs[].linkPortal",
        "jobs[].notasVisiveis",
        "jobs[].orcamento",
        "jobs[].orcamento.enviadoEm",
        "jobs[].orcamento.estado",
        "jobs[].orcamento.id",
        "jobs[].orcamento.nota",
        "jobs[].orcamento.status",
        "jobs[].orcamento.validade",
        "jobs[].orcamento.valor",
        "jobs[].orcamento.versao",
        "jobs[].pecasEmEspera",
        "jobs[].pecasEmEspera[].chegadaPrevista",
        "jobs[].pecasEmEspera[].nome",
        "jobs[].reparacaoExterna",
        "jobs[].reparacaoExterna.regressoPrevisto",
        "jobs[].status",
        "jobs[].valores",
        "jobs[].valores.emFalta",
        "jobs[].valores.estimado",
        "jobs[].valores.pago",
        "jobs[].valores.sinal",
        "messageCreatedAt",
        "messageType",
        "shopLabel",
        "timezone",
      ]
    `);
  });

  it("o id interno do orçamento só atravessa quando está por responder", async () => {
    mocks.askBotAi.mockResolvedValueOnce({ escalate: false, reply: "ok" });
    const { ctx } = makeCtx({
      ai: aiCfg,
      customers: [cust],
      jobs: [
        job({
          quotes: [
            {
              amount: { toNumber: () => 100 },
              id: "q1",
              note: null,
              sentAt: new Date("2026-11-20T10:00:00.000Z"),
              status: "APPROVED",
              version: 1,
            },
          ],
        }),
      ],
    });
    await composeReply(ctx, msg("olá"));
    const j = mocks.askBotAi.mock.calls[0]?.[2].context.jobs[0];
    expect(j.orcamento.estado).toBe("aceite");
    expect(j.orcamento.id).toBeNull();
  });

  it("fora da janela de decisão o id do orçamento não atravessa, mesmo por responder", async () => {
    mocks.askBotAi.mockResolvedValueOnce({ escalate: false, reply: "ok" });
    const { ctx } = makeCtx({
      ai: aiCfg,
      customers: [cust],
      jobs: [job()],
    });
    await composeReply(ctx, msg("olá"), false, { allowQuoteDecision: false });
    const j = mocks.askBotAi.mock.calls[0]?.[2].context.jobs[0];
    expect(j.orcamento.estado).toBe("por responder");
    expect(j.orcamento.id).toBeNull();
  });

  it("na janela de decisão o id do orçamento por responder atravessa", async () => {
    mocks.askBotAi.mockResolvedValueOnce({ escalate: false, reply: "ok" });
    const { ctx } = makeCtx({
      ai: aiCfg,
      customers: [cust],
      jobs: [job()],
    });
    await composeReply(ctx, msg("olá"));
    const j = mocks.askBotAi.mock.calls[0]?.[2].context.jobs[0];
    expect(j.orcamento.estado).toBe("por responder");
    expect(j.orcamento.id).toBe("q1");
  });

  it("só envia o primeiro nome do cliente casado, não todos os clientes", async () => {
    mocks.askBotAi.mockResolvedValueOnce({ escalate: false, reply: "ok" });
    const { ctx } = makeCtx({
      ai: aiCfg,
      customers: [
        { ...cust, name: "Ana Maria Silva" },
        { id: "cust-2", name: "Bruno Costa", phone: cust.phone },
      ],
      jobs: [job()],
    });
    await composeReply(ctx, msg("olá"));
    const context = mocks.askBotAi.mock.calls[0]?.[2].context;
    expect(context.customerFirstName).toBe("Ana");
    expect(JSON.stringify(context)).not.toContain("Bruno");
    expect(JSON.stringify(context)).not.toContain("Silva");
    expect(context.customers).toBeUndefined();
  });

  it("envia a locale da loja no contexto da Cloud", async () => {
    mocks.askBotAi.mockResolvedValueOnce({ escalate: false, reply: "ok" });
    const { ctx } = makeCtx({
      ai: aiCfg,
      customers: [cust],
      jobs: [job()],
      locale: "fr-FR",
    });
    await composeReply(ctx, msg("olá"));
    expect(mocks.askBotAi.mock.calls[0]?.[2].context.locale).toBe("fr-FR");
  });

  it("aiEnabled false quando a flag está desligada", async () => {
    mocks.askBotAi.mockResolvedValueOnce({ escalate: false, reply: "ok" });
    const { ctx } = makeCtx({
      ai: { ...aiCfg, enabled: false },
      customers: [cust],
      jobs: [job()],
    });
    await composeReply(ctx, msg("olá"));
    expect(mocks.askBotAi.mock.calls[0]?.[2].context.aiEnabled).toBe(false);
  });

  it("aiEnabled false quando o módulo não está nos entitlements", async () => {
    mocks.askBotAi.mockResolvedValueOnce({ escalate: false, reply: "ok" });
    const { ctx } = makeCtx({
      ai: { ...aiCfg, modules: [] },
      customers: [cust],
      jobs: [job()],
    });
    await composeReply(ctx, msg("olá"));
    expect(mocks.askBotAi.mock.calls[0]?.[2].context.aiEnabled).toBe(false);
  });

  it("revalida a autorização antes da Cloud mesmo com a IA desligada", async () => {
    const beforeAiCall = vi.fn(() =>
      Promise.reject(new Error("pairing changed"))
    );
    const { ctx } = makeCtx({
      ai: { ...aiCfg, enabled: false },
      customers: [cust],
      jobs: [job()],
    });
    await expect(
      composeReply(ctx, msg("olá"), false, { beforeAiCall })
    ).rejects.toThrow("pairing changed");
    expect(beforeAiCall).toHaveBeenCalledOnce();
    expect(mocks.askBotAi).not.toHaveBeenCalled();
  });

  it("plainText tira o negrito WhatsApp da resposta", async () => {
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "está *pronto*",
    });
    const { ctx } = makeCtx({ ai: aiCfg, customers: [cust], jobs: [job()] });
    const out = await composeReply(ctx, msg("olá"), true);
    expect(out.text).toBe("está pronto");
  });

  it("escalate e jobId da Cloud passam para o BotReply", async () => {
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: true,
      jobId: "job-1",
      reply: "passo a um colega",
    });
    const { ctx } = makeCtx({ ai: aiCfg, customers: [cust], jobs: [job()] });
    const out = await composeReply(ctx, msg("olá"));
    expect(out.escalate).toBe(true);
    expect(out.jobId).toBe("job-1");
    expect(out.customerName).toBe("Ana");
  });

  it("jobCode devolvido pela Cloud resolve para o id local sem o expor", async () => {
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: true,
      jobCode: "REP-2024-000001-AAA",
      reply: "passo a um colega",
    });
    const { ctx } = makeCtx({ ai: aiCfg, customers: [cust], jobs: [job()] });
    const out = await composeReply(ctx, msg("olá"));
    expect(out.jobId).toBe("job-1");
  });

  it("jobId legado que também é um código REP resolve para o id local", async () => {
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: true,
      jobId: "REP-2024-000001-AAA",
      reply: "passo a um colega",
    });
    const { ctx } = makeCtx({ ai: aiCfg, customers: [cust], jobs: [job()] });
    const out = await composeReply(ctx, msg("olá"));
    expect(out.jobId).toBe("job-1");
  });

  it("Cloud legada sem jobCode/jobId assume a reparação quando só há uma", async () => {
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "está a correr bem",
    });
    const { ctx } = makeCtx({ ai: aiCfg, customers: [cust], jobs: [job()] });
    const out = await composeReply(ctx, msg("olá"));
    expect(out.jobId).toBe("job-1");
  });

  it("Cloud legada sem jobCode/jobId com 2+ reparações não adivinha — null", async () => {
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: false,
      reply: "está a correr bem",
    });
    // Sem referência explícita e com duas reparações ativas, ligar à
    // primeira seria adivinhação — o staff abria a reparação errada.
    const { ctx } = makeCtx({
      ai: aiCfg,
      customers: [cust],
      jobs: [job(), job({ id: "job-2", jobCode: "REP-2024-000002-BBB" })],
    });
    const out = await composeReply(ctx, msg("olá"));
    expect(out.jobId).toBeNull();
  });

  it("PARAR bypasses the hourly flood limit — opt-out is compliance", async () => {
    mocks.askBotAi.mockResolvedValueOnce(null);
    const { ctx } = makeCtx({ ai: aiCfg, customers: [cust], jobs: [job()] });
    const out = await composeReply(ctx, msg("stop"));
    expect(out.text).toContain("deixas de receber");
  });

  it("modo só ponto: mensagem não-funcionário fica sem resposta e sem registo", async () => {
    const { ctx, prisma } = makeCtx({
      ai: aiCfg,
      customers: [cust],
      jobs: [job()],
    });
    ctx.pontoOnly = true;
    const send = vi.fn(async () => true);
    const out = await handleInboundMessage(ctx, msg("olá, têm orçamento?"), {
      channelLabel: "whatsapp",
      plainText: false,
      rateLimitPerHour: 10,
      send,
    });

    expect(out).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(mocks.askBotAi).not.toHaveBeenCalled();
  });

  it("escalada silenciosa sem handoff completo fica recuperável", async () => {
    mocks.askBotAi.mockReset();
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: true,
      reply: "",
      via: "regra",
    });
    const { ctx } = makeCtx({ ai: aiCfg, customers: [cust], jobs: [job()] });
    const send = vi.fn(async () => true);
    const out = await handleInboundMessage(ctx, msg("olá"), {
      channelLabel: "whatsapp",
      plainText: false,
      rateLimitPerHour: 10,
      send,
    });
    expect(out?.reply.text).toBe("");
    expect(out?.reply.escalate).toBe(true);
    expect(out?.sent).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it("escalada silenciosa com notificação persistida pode confirmar a fila", async () => {
    mocks.askBotAi.mockReset();
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: true,
      reply: "",
      via: "regra",
    });
    mocks.findManyUsers.mockResolvedValueOnce([{ id: "staff-1" }]);
    mocks.createManyAndReturnInAppNotifications.mockResolvedValueOnce([
      {
        createdAt: new Date(),
        id: "notification-1",
        message: "handoff",
        type: "whatsapp_inbound",
      },
    ]);
    const { ctx } = makeCtx({ ai: aiCfg, customers: [cust], jobs: [job()] });
    const out = await handleInboundMessage(ctx, msg("olá"), {
      channelLabel: "whatsapp",
      plainText: false,
      rateLimitPerHour: 10,
      send: vi.fn(async () => true),
    });
    expect(out?.reply.text).toBe("");
    expect(out?.sent).toBe(true);
  });

  it("retry de escalada falhada mantém o handoff sem nova quota", async () => {
    mocks.askBotAi.mockReset();
    mocks.askBotAi.mockResolvedValueOnce({
      escalate: true,
      reply: "",
      via: "regra",
    });
    const phone = "351960000222";
    const { ctx } = makeCtx({
      ai: aiCfg,
      customers: [{ ...cust, phone }],
      jobs: [job()],
    });
    const inbound = { ...msg("olá"), fromPhone: phone };
    const transport = {
      channelLabel: "whatsapp",
      plainText: false,
      rateLimitPerHour: 1,
      send: vi.fn(async () => true),
    };
    const first = await handleInboundMessage(ctx, inbound, transport);
    expect(first?.sent).toBe(false);

    mocks.findManyUsers.mockResolvedValueOnce([{ id: "staff-1" }]);
    mocks.createManyAndReturnInAppNotifications.mockResolvedValueOnce([
      {
        createdAt: new Date(),
        id: "notification-1",
        message: "handoff",
        type: "whatsapp_inbound",
      },
    ]);
    const retry = await handleInboundMessage(ctx, inbound, transport);
    expect(retry?.reply.text).toBe("");
    expect(retry?.sent).toBe(true);
    expect(mocks.askBotAi).toHaveBeenCalledTimes(1);
    expect(mocks.createManyAndReturnInAppNotifications).toHaveBeenCalledTimes(
      1
    );
    expect(mocks.createManyAndReturnInAppNotifications).toHaveBeenCalledWith(
      ctx.prisma,
      [
        expect.objectContaining({
          jobId: "job-1",
          message: expect.stringContaining(cust.name),
        }),
      ]
    );
  });

  it("reentrega após sucesso só repete o ACK, sem nova resposta", async () => {
    mocks.askBotAi.mockReset();
    mocks.askBotAi.mockResolvedValueOnce({ escalate: false, reply: "ok" });
    const phone = "351960000223";
    const { ctx } = makeCtx({
      ai: aiCfg,
      customers: [{ ...cust, phone }],
      jobs: [job()],
    });
    const inbound = { ...msg("olá"), fromPhone: phone };
    const send = vi.fn(async () => true);
    const transport = {
      channelLabel: "whatsapp",
      plainText: false,
      rateLimitPerHour: 1,
      send,
    };
    const first = await handleInboundMessage(ctx, inbound, transport);
    const redelivery = await handleInboundMessage(ctx, inbound, transport);
    expect(first?.reply.text).toBe("ok");
    expect(redelivery?.reply.text).toBe("");
    expect(redelivery?.sent).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(mocks.askBotAi).toHaveBeenCalledTimes(1);
  });

  it("retry de envio falhado não consome nova quota", async () => {
    mocks.askBotAi.mockReset();
    mocks.askBotAi.mockResolvedValue({ escalate: false, reply: "ok" });
    const phone = "351960000224";
    const { ctx } = makeCtx({
      ai: aiCfg,
      customers: [{ ...cust, phone }],
      jobs: [job()],
    });
    const inbound = { ...msg("olá"), fromPhone: phone };
    const send = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const transport = {
      channelLabel: "whatsapp",
      plainText: false,
      rateLimitPerHour: 1,
      send,
    };
    const first = await handleInboundMessage(ctx, inbound, transport);
    const retry = await handleInboundMessage(ctx, inbound, transport);
    expect(first?.sent).toBe(false);
    expect(retry?.sent).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    expect(mocks.askBotAi).toHaveBeenCalledTimes(2);
  });

  it("envio incerto depois de um crash não é duplicado", async () => {
    mocks.askBotAi.mockReset();
    const { ctx, prisma } = makeCtx({
      ai: aiCfg,
      customers: [cust],
      jobs: [job()],
    });
    const inbound = msg("olá");
    await prisma.botInboundReceipt.upsert({
      create: {
        channel: "whatsapp",
        externalId: inbound.id,
        replyStartedAt: new Date(),
      },
      update: {},
      where: {
        channel_externalId: { channel: "whatsapp", externalId: inbound.id },
      },
    });
    const send = vi.fn(async () => true);
    const out = await handleInboundMessage(ctx, inbound, {
      channelLabel: "whatsapp",
      plainText: false,
      rateLimitPerHour: 10,
      send,
    });
    expect(out?.sent).toBe(true);
    expect(out?.reply.text).toBe("");
    expect(send).not.toHaveBeenCalled();
    expect(mocks.askBotAi).not.toHaveBeenCalled();
  });

  it("falha ao persistir o recibo final não confirma a mensagem", async () => {
    mocks.askBotAi.mockReset();
    mocks.askBotAi.mockResolvedValue({ escalate: false, reply: "ok" });
    const { ctx, prisma } = makeCtx({
      ai: aiCfg,
      customers: [cust],
      jobs: [job()],
    });
    prisma.botInboundReceipt.upsert
      .mockImplementationOnce(
        ({ create }: { create: Record<string, unknown> }) =>
          Promise.resolve({ id: "receipt-1", ...create })
      )
      .mockRejectedValueOnce(new Error("db down"));
    const send = vi.fn(async () => true);
    const out = await handleInboundMessage(ctx, msg("olá"), {
      channelLabel: "whatsapp",
      plainText: false,
      rateLimitPerHour: 10,
      send,
    });
    expect(out?.sent).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("PARAR revoga o consentimento antes de uma falha do recibo", async () => {
    mocks.askBotAi.mockReset();
    const { ctx, prisma } = makeCtx({
      ai: aiCfg,
      customers: [cust],
      jobs: [job()],
    });
    prisma.botInboundReceipt.findUnique.mockRejectedValueOnce(
      new Error("db down")
    );
    const send = vi.fn(async () => true);
    const out = await handleInboundMessage(ctx, msg("PARAR"), {
      channelLabel: "whatsapp",
      plainText: false,
      rateLimitPerHour: 10,
      send,
    });
    expect(prisma.customer.update).toHaveBeenCalledWith({
      data: { whatsappConsent: false, whatsappConsentAt: null },
      where: { id: cust.id },
    });
    expect(out?.sent).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it("falha ao ler o recibo não confirma a mensagem", async () => {
    mocks.askBotAi.mockReset();
    const { ctx, prisma } = makeCtx({
      ai: aiCfg,
      customers: [cust],
      jobs: [job()],
    });
    prisma.botInboundReceipt.findUnique.mockRejectedValueOnce(
      new Error("db down")
    );
    const send = vi.fn(async () => true);
    const out = await handleInboundMessage(ctx, msg("olá"), {
      channelLabel: "whatsapp",
      plainText: false,
      rateLimitPerHour: 10,
      send,
    });
    expect(out?.sent).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(mocks.askBotAi).not.toHaveBeenCalled();
  });

  it("handleInboundMessage: PARAR revoga mesmo no limite de flood, sem enviar", async () => {
    // Número único para não partilhar o balde in-memory com outros
    // testes; limite 1 — a primeira mensagem esgota a janela.
    const floodPhone = "351960000111";
    const { ctx, prisma } = makeCtx({
      ai: aiCfg,
      customers: [{ ...cust, phone: floodPhone }],
      jobs: [job()],
    });
    const send = vi.fn(async () => true);
    const transport = {
      channelLabel: "whatsapp",
      plainText: false,
      rateLimitPerHour: 1,
      send,
    };
    const m = (text: string) => ({
      createdAt: new Date().toISOString(),
      fromPhone: floodPhone,
      id: `m-${text}`,
      messageType: "text",
      text,
    });
    // Esgota a janela horária com uma mensagem normal.
    await handleInboundMessage(ctx, m("olá"), transport);
    // PARAR acima do limite: a revogação corre na mesma (obrigação
    // legal) mas a confirmação não sai — anti-ban.
    send.mockClear();
    prisma.customer.update.mockClear();
    const out = await handleInboundMessage(ctx, m("parar"), transport);
    expect(prisma.customer.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { whatsappConsent: false, whatsappConsentAt: null },
      })
    );
    expect(send).not.toHaveBeenCalled();
    // Confirmação suprimida — a revogação fica gravada mas nada sai
    // (anti-ban; o sent=true é o comportamento pré-existente do
    // pipeline para textos vazios, fora do âmbito deste PR).
    expect(out?.reply.text).toBe("");
  });
});

describe("findCustomersByPhone — ficha com separadores", () => {
  // Mock que aplica o pré-filtro LIKE sobre os dígitos como o Postgres.
  function phonePrisma(phones: string[], countryCode = "PT") {
    const rows = phones.map((phone, i) => ({
      id: `c${i}`,
      name: `C${i}`,
      phone,
    }));
    return {
      $queryRaw: vi.fn(async (_sql: TemplateStringsArray, like: string) =>
        rows.filter((r) =>
          r.phone.replace(/\D/g, "").endsWith(like.replace("%", ""))
        )
      ),
      customer: {
        update: vi.fn(async () => ({})),
      },
      shopSettings: {
        findUnique: vi.fn(async () => ({ countryCode })),
      },
    };
  }

  it("casa +351912345678 com fichas guardadas com separadores", async () => {
    const prisma = phonePrisma([
      "+351 912 345 678",
      "912 345 678",
      "+34 912 345 678",
      "(912 345 678 )",
    ]);
    const found = await findCustomersByPhone(prisma as never, "+351912345678");
    expect(found.map((c) => c.id)).toEqual(["c0", "c1", "c3"]);
  });

  it("loja noutro país suportado não casa um +351 pelo sufixo de uma ficha nacional", async () => {
    // Loja francesa: o cliente «912 345 678» é um nacional francês,
    // não um PT — um remetente português com o mesmo sufixo não é ele.
    const prisma = phonePrisma(["912 345 678"], "FR");
    const found = await findCustomersByPhone(prisma as never, "+351912345678");
    expect(found).toEqual([]);
  });

  it("loja fora de Portugal continua a casar por número completo", async () => {
    const prisma = phonePrisma(["+351 912 345 678"], "ES");
    const found = await findCustomersByPhone(prisma as never, "+351912345678");
    expect(found.map((c) => c.id)).toEqual(["c0"]);
  });

  it("loja legada DZ usa o fallback +351 do envio e revoga um STOP nacional", async () => {
    // As primeiras instalações herdaram countryCode "DZ"; formatPhone não
    // conhece esse indicativo e envia esses nacionais como +351. O STOP
    // chega, por isso, de +351912345678 e tem de casar a ficha nacional.
    const prisma = phonePrisma(["912 345 678"], "DZ");
    await revokeConsentForPhone(prisma as never, "+351912345678");
    expect(prisma.customer.update).toHaveBeenCalledWith({
      data: { whatsappConsent: false, whatsappConsentAt: null },
      where: { id: "c0" },
    });
  });

  it("PARAR revoga o consentimento e limpa a data de opt-in", async () => {
    const prisma = phonePrisma(["+351 912 345 678"]);
    await revokeConsentForPhone(prisma as never, "+351912345678");
    expect(prisma.customer.update).toHaveBeenCalledWith({
      data: { whatsappConsent: false, whatsappConsentAt: null },
      where: { id: "c0" },
    });
  });
});

describe("handleInboundMessage — conversa pausada em modo só-regras (AT2b)", () => {
  // Telefone único por teste — o rate limiter é um balde in-memory
  // partilhado à escala do módulo.
  function pausedSetup(phone: string) {
    const { ctx, prisma } = makeCtx({
      ai: aiCfg,
      customers: [{ ...cust, phone }],
      inboxConversation: { aiPausedAt: new Date(), aiReplyCount: 2 },
      jobs: [job()],
    });
    ctx.inbox = { channel: "whatsapp", enabled: true };
    return { ctx, prisma };
  }

  const transport = (send: (text: string) => Promise<boolean>) => ({
    channelLabel: "whatsapp",
    plainText: false,
    rateLimitPerHour: 10,
    send,
  });

  const pausedMsg = (phone: string, text: string) => ({
    createdAt: new Date().toISOString(),
    fromPhone: phone,
    id: `m-${phone}-${text}`,
    messageType: "text",
    text,
  });

  it("SIM a orçamento SENT regista a decisão, confirma ao cliente e deixa nota à equipa", async () => {
    const phone = "351965000010";
    mocks.askBotAi.mockResolvedValueOnce({
      action: {
        decision: "approve",
        jobCode: "REP-2024-000001-AAA",
        kind: "quote_decision",
        quoteId: "q1",
      },
      actionSuccessText: "Orçamento aceite ✅",
      escalate: false,
      jobId: null,
      reply: "",
      via: "regra",
    });
    const { ctx, prisma } = pausedSetup(phone);
    const send = vi.fn(async () => true);
    const out = await handleInboundMessage(
      ctx,
      pausedMsg(phone, "sim"),
      transport(send)
    );

    // Pedido à Cloud em modo só-regras, sem histórico de conversa.
    expect(mocks.askBotAi).toHaveBeenCalledTimes(1);
    const input = mocks.askBotAi.mock.calls[0]?.[2] as {
      history?: unknown;
      rulesOnly?: boolean;
    };
    expect(input.rulesOnly).toBe(true);
    expect(input.history).toBeUndefined();

    // Decisão registada com a validação de sempre.
    expect(mocks.respondToQuote).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        code: "REP-2024-000001-AAA",
        decision: "approve",
        phone4: phone.slice(-4),
        quoteId: "q1",
      }),
      expect.anything()
    );

    // Confirmação curta ao cliente — a mesma do pipeline normal.
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("Orçamento aceite ✅");

    // Nota à equipa + confirmação gravadas como SYSTEM (a IA está
    // calada — nada sai como BOT) e a nota na língua da interface.
    const outbound = mocks.recordOutboundMessage.mock.calls.map(
      (c) => c[2] as Record<string, unknown>
    );
    expect(outbound).toHaveLength(2);
    const note = outbound.find((o) =>
      String(o.text).includes("aprovado pelo cliente")
    );
    expect(note).toBeDefined();
    expect(note?.handledBy).toBe("SYSTEM");
    expect(note?.conversationId).toBe("conv-1");
    expect(String(note?.text)).toContain("REP-2024-000001-AAA");
    expect(String(note?.text)).toContain("resposta automática");
    const confirm = outbound.find((o) => o.text === "Orçamento aceite ✅");
    expect(confirm?.handledBy).toBe("SYSTEM");
    expect(confirm?.deliveryStatus).toBe("SENT");

    // O resultado reporta a mensagem real ao cliente (como no pipeline
    // normal — é o que faz a vaga do teto diário da Evolution contar)
    // e a conversa não sai do sítio: o único acesso à inboxConversation
    // é a leitura do estado de pausa (qualquer update/updateMany partia
    // o mock e o teste falhava).
    expect(out?.reply.text).toBe("Orçamento aceite ✅");
    expect(out?.reply.escalate).toBe(false);
    expect(out?.sent).toBe(true);
    expect(mocks.createManyAndReturnInAppNotifications).not.toHaveBeenCalled();
    expect(prisma.inboxConversation.findUnique).toHaveBeenCalledTimes(1);
  });

  it("sem orçamento por responder nem se chama a Cloud — o modo só existe para decisões", async () => {
    const phone = "351965000016";
    const { ctx } = makeCtx({
      ai: aiCfg,
      customers: [{ ...cust, phone }],
      inboxConversation: { aiPausedAt: new Date(), aiReplyCount: 2 },
      jobs: [
        job({
          quotes: [
            {
              amount: { toNumber: () => 100 },
              id: "q1",
              note: null,
              sentAt: new Date("2026-11-20T10:00:00.000Z"),
              status: "APPROVED",
              version: 1,
            },
          ],
        }),
      ],
    });
    ctx.inbox = { channel: "whatsapp", enabled: true };
    const send = vi.fn(async () => true);
    const out = await handleInboundMessage(
      ctx,
      pausedMsg(phone, "sim"),
      transport(send)
    );
    expect(mocks.askBotAi).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(mocks.respondToQuote).not.toHaveBeenCalled();
    expect(out?.reply.text).toBe("");
    expect(out?.sent).toBe(true);
  });

  it("fora da janela de decisão (allowQuoteDecision false) também não expõe nada à Cloud", async () => {
    const phone = "351965000017";
    const { ctx } = pausedSetup(phone);
    const send = vi.fn(async () => true);
    const out = await handleInboundMessage(ctx, pausedMsg(phone, "sim"), {
      allowQuoteDecision: false,
      channelLabel: "whatsapp",
      plainText: false,
      rateLimitPerHour: 10,
      send,
    });
    expect(mocks.askBotAi).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(out?.reply.text).toBe("");
  });

  it("pergunta livre com conversa pausada fica sem resposta (nenhuma regra bateu)", async () => {
    const phone = "351965000011";
    // {} da Cloud (nenhuma regra) resolve a null dentro do askBotAi.
    mocks.askBotAi.mockResolvedValueOnce(null);
    const { ctx } = pausedSetup(phone);
    const send = vi.fn(async () => true);
    const out = await handleInboundMessage(
      ctx,
      pausedMsg(phone, "afinal quanto tempo demora?"),
      transport(send)
    );
    expect(send).not.toHaveBeenCalled();
    expect(mocks.respondToQuote).not.toHaveBeenCalled();
    expect(mocks.recordOutboundMessage).not.toHaveBeenCalled();
    expect(out?.reply.text).toBe("");
    expect(out?.sent).toBe(true);
  });

  it("resposta de regra sem ação (estado/código REP/FAQ) é ignorada — quem responde é a equipa", async () => {
    const phone = "351965000012";
    mocks.askBotAi.mockResolvedValueOnce({
      action: undefined,
      escalate: false,
      jobId: "job-1",
      reply: "A tua reparação está em curso.",
      via: "regra",
    });
    const { ctx } = pausedSetup(phone);
    const send = vi.fn(async () => true);
    const out = await handleInboundMessage(
      ctx,
      pausedMsg(phone, "REP-2024-000001-AAA"),
      transport(send)
    );
    expect(send).not.toHaveBeenCalled();
    expect(mocks.respondToQuote).not.toHaveBeenCalled();
    expect(mocks.recordOutboundMessage).not.toHaveBeenCalled();
    expect(out?.reply.text).toBe("");
  });

  it("orçamento já respondido entretanto não regista nova decisão nem confirma", async () => {
    const phone = "351965000013";
    mocks.askBotAi.mockResolvedValueOnce({
      action: {
        decision: "approve",
        jobCode: "REP-2024-000001-AAA",
        kind: "quote_decision",
        quoteId: "q1",
      },
      actionFailureText: "Esse orçamento já foi respondido.",
      escalate: false,
      jobId: null,
      reply: "",
      via: "regra",
    });
    mocks.respondToQuote.mockResolvedValueOnce({
      error: "QUOTE_ALREADY_RESPONDED",
      jobExists: true,
    });
    const { ctx } = pausedSetup(phone);
    const send = vi.fn(async () => true);
    const out = await handleInboundMessage(
      ctx,
      pausedMsg(phone, "sim"),
      transport(send)
    );
    // A tentativa chegou à validação, mas a recusa fecha em silêncio —
    // quem assumiu a conversa vê a mensagem na caixa de entrada.
    expect(mocks.respondToQuote).toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(mocks.recordOutboundMessage).not.toHaveBeenCalled();
    expect(out?.reply.text).toBe("");
    expect(out?.sent).toBe(true);
  });

  it("exceção de infraestrutura a aplicar a decisão reporta falha re-tentável (sent false)", async () => {
    const phone = "351965000018";
    mocks.askBotAi.mockResolvedValueOnce({
      action: {
        decision: "approve",
        jobCode: "REP-2024-000001-AAA",
        kind: "quote_decision",
        quoteId: "q1",
      },
      actionFailureText: "Não consegui aplicar esse orçamento",
      escalate: false,
      jobId: null,
      reply: "",
      via: "regra",
    });
    mocks.respondToQuote.mockRejectedValueOnce(new Error("db connection lost"));
    const { ctx } = pausedSetup(phone);
    const send = vi.fn(async () => true);
    const out = await handleInboundMessage(
      ctx,
      pausedMsg(phone, "sim"),
      transport(send)
    );
    // Nada se aplicou (rollback transacional) e nada sai ao cliente —
    // mas ao contrário da recusa de negócio, sent=false deixa as filas
    // re-tentar: um retry com a BD viva aplica a decisão e confirma.
    expect(send).not.toHaveBeenCalled();
    expect(mocks.recordOutboundMessage).not.toHaveBeenCalled();
    expect(out?.reply.text).toBe("");
    expect(out?.sent).toBe(false);
  });

  it("retry da MESMA mensagem já decidida recupera a confirmação sem decidir outra vez", async () => {
    const phone = "351965000019";
    const { ctx, prisma } = pausedSetup(phone);
    // Cenário: a decisão commitou e a confirmação falhou — a auditoria
    // (transacional com a decisão) já existe com o id DESTA mensagem.
    // O retry recupera essa decisão em vez de perguntar outra vez à
    // Cloud, que já não veria o orçamento como SENT.
    prisma.auditLog.findFirst.mockResolvedValueOnce({
      id: "audit-1",
      job: { id: "job-1", jobCode: "REP-2024-000001-AAA" },
      metadata: {
        decision: "approve",
        inboundMessageId: `m-${phone}-sim`,
        quoteId: "q1",
      },
    });
    prisma.jobQuote.findUnique.mockResolvedValueOnce({
      amount: { toNumber: () => 100 },
    });
    const send = vi.fn(async () => true);
    const out = await handleInboundMessage(
      ctx,
      pausedMsg(phone, "sim"),
      transport(send)
    );
    expect(prisma.auditLog.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          job: { customerId: { in: [cust.id] } },
          metadata: { path: ["inboundMessageId"], equals: `m-${phone}-sim` },
        }),
      })
    );
    expect(mocks.respondToQuote).not.toHaveBeenCalled();
    expect(mocks.askBotAi).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(out?.reply.text).toContain("aceite");
    expect(out?.reply.text).toContain("REP-2024-000001-AAA");
    expect(out?.sent).toBe(true);
  });

  it("orçamento enviado DEPOIS da resposta do cliente é recusado — deriva de retry", async () => {
    const phone = "351965000021";
    mocks.askBotAi.mockResolvedValueOnce({
      action: {
        decision: "approve",
        jobCode: "REP-2024-000001-AAA",
        kind: "quote_decision",
        quoteId: "q1",
      },
      actionFailureText: "Esse orçamento já foi respondido.",
      escalate: false,
      jobId: null,
      reply: "",
      via: "regra",
    });
    const futureQuote = job({
      quotes: [
        {
          amount: { toNumber: () => 100 },
          id: "q1",
          note: null,
          // Enviado DEPOIS da mensagem do cliente — não pode ser a
          // orçamento a que ele respondeu (substituição durante o retry).
          sentAt: new Date(Date.now() + 60_000),
          status: "SENT",
          version: 2,
        },
      ],
    });
    const { ctx, prisma } = makeCtx({
      ai: aiCfg,
      customers: [{ ...cust, phone }],
      inboxConversation: { aiPausedAt: new Date(), aiReplyCount: 2 },
      jobs: [futureQuote],
    });
    ctx.inbox = { channel: "whatsapp", enabled: true };
    expect(prisma).toBeDefined();
    const send = vi.fn(async () => true);
    const out = await handleInboundMessage(
      ctx,
      pausedMsg(phone, "sim"),
      transport(send)
    );
    expect(mocks.respondToQuote).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(out?.sent).toBe(true);
  });

  it("orçamento enviado depois do sentAt do cliente é recusado mesmo se chegou antes do createdAt da fila", async () => {
    const phone = "351965000023";
    mocks.askBotAi.mockResolvedValueOnce({
      action: {
        decision: "approve",
        jobCode: "REP-2024-000001-AAA",
        kind: "quote_decision",
        quoteId: "q1",
      },
      actionFailureText: "Esse orçamento já foi respondido.",
      escalate: false,
      jobId: null,
      reply: "",
      via: "regra",
    });
    const delayedQuote = job({
      quotes: [
        {
          amount: { toNumber: () => 100 },
          id: "q1",
          note: null,
          sentAt: new Date("2026-12-01T10:02:00.000Z"),
          status: "SENT",
          version: 2,
        },
      ],
    });
    const { ctx } = makeCtx({
      ai: aiCfg,
      customers: [{ ...cust, phone }],
      inboxConversation: { aiPausedAt: new Date(), aiReplyCount: 2 },
      jobs: [delayedQuote],
    });
    ctx.inbox = { channel: "whatsapp", enabled: true };
    const send = vi.fn(async () => true);
    const out = await handleInboundMessage(
      ctx,
      {
        ...pausedMsg(phone, "sim"),
        createdAt: "2026-12-01T10:05:00.000Z",
        sentAt: "2026-12-01T10:00:00.000Z",
      },
      transport(send)
    );

    expect(mocks.respondToQuote).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(out?.sent).toBe(true);
  });

  it("tráfego pausado sem decisão possível não consome a quota normal do remetente", async () => {
    const phone = "351965000024";
    const { ctx, prisma } = makeCtx({
      ai: aiCfg,
      customers: [{ ...cust, phone }],
      inboxConversation: { aiPausedAt: new Date(), aiReplyCount: 2 },
      jobs: [
        job({
          quotes: [
            {
              amount: { toNumber: () => 100 },
              id: "q1",
              note: null,
              sentAt: new Date("2026-11-20T10:00:00.000Z"),
              status: "APPROVED",
              version: 1,
            },
          ],
        }),
      ],
    });
    ctx.inbox = { channel: "whatsapp", enabled: true };
    const send = vi.fn(async () => true);
    const limited = {
      channelLabel: "whatsapp",
      plainText: false,
      rateLimitPerHour: 1,
      send,
    };

    const pausedOut = await handleInboundMessage(
      ctx,
      pausedMsg(phone, "sim"),
      limited
    );
    expect(pausedOut?.reply.text).toBe("");
    expect(mocks.askBotAi).not.toHaveBeenCalled();

    prisma.inboxConversation.findUnique.mockImplementation(async () => null);
    mocks.askBotAi.mockResolvedValueOnce({
      action: undefined,
      escalate: false,
      jobId: null,
      reply: "Estamos a ver.",
    });
    const normalOut = await handleInboundMessage(
      ctx,
      pausedMsg(phone, "como está?"),
      limited
    );

    expect(mocks.askBotAi).toHaveBeenCalledTimes(1);
    expect(normalOut?.reply.text).toBe("Estamos a ver.");
  });

  it("nota de decisão fica marcada como NOTE — interna, fora do histórico Cloud", async () => {
    const phone = "351965000022";
    mocks.askBotAi.mockResolvedValueOnce({
      action: {
        decision: "approve",
        jobCode: "REP-2024-000001-AAA",
        kind: "quote_decision",
        quoteId: "q1",
      },
      actionSuccessText: "Orçamento aceite ✅",
      escalate: false,
      jobId: null,
      reply: "",
      via: "regra",
    });
    mocks.respondToQuote.mockResolvedValueOnce({ jobExists: true });
    const { ctx } = pausedSetup(phone);
    const send = vi.fn(async () => true);
    await handleInboundMessage(ctx, pausedMsg(phone, "sim"), transport(send));
    expect(mocks.recordOutboundMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ direction: "NOTE" })
    );
  });

  it("decisão registada vincula o id da mensagem inbound na auditoria", async () => {
    const phone = "351965000020";
    mocks.askBotAi.mockResolvedValueOnce({
      action: {
        decision: "approve",
        jobCode: "REP-2024-000001-AAA",
        kind: "quote_decision",
        quoteId: "q1",
      },
      actionSuccessText: "Orçamento aceite ✅",
      escalate: false,
      jobId: null,
      reply: "",
      via: "regra",
    });
    mocks.respondToQuote.mockResolvedValueOnce({ jobExists: true });
    const { ctx } = pausedSetup(phone);
    const send = vi.fn(async () => true);
    await handleInboundMessage(ctx, pausedMsg(phone, "sim"), transport(send));
    expect(mocks.respondToQuote).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ inboundMessageId: `m-${phone}-sim` }),
      expect.anything()
    );
  });

  it("Cloud em baixo com conversa pausada — nada sai ao cliente", async () => {
    const phone = "351965000014";
    mocks.askBotAi.mockResolvedValueOnce(null);
    const { ctx } = pausedSetup(phone);
    const send = vi.fn(async () => true);
    const out = await handleInboundMessage(
      ctx,
      pausedMsg(phone, "sim"),
      transport(send)
    );
    expect(send).not.toHaveBeenCalled();
    expect(mocks.respondToQuote).not.toHaveBeenCalled();
    expect(mocks.recordOutboundMessage).not.toHaveBeenCalled();
    expect(out?.reply.text).toBe("");
    expect(out?.sent).toBe(true);
  });

  it("conversa NÃO pausada segue o pipeline normal — sem rulesOnly", async () => {
    const phone = "351965000015";
    mocks.askBotAi.mockResolvedValueOnce({
      action: undefined,
      escalate: false,
      jobId: "job-1",
      reply: "A tua reparação está em curso.",
    });
    const { ctx } = makeCtx({
      ai: aiCfg,
      customers: [{ ...cust, phone }],
      inboxConversation: { aiPausedAt: null, aiReplyCount: 0 },
      jobs: [job()],
    });
    ctx.inbox = { channel: "whatsapp", enabled: true };
    const send = vi.fn(async () => true);
    const out = await handleInboundMessage(
      ctx,
      pausedMsg(phone, "como está a minha reparação?"),
      transport(send)
    );
    const input = mocks.askBotAi.mock.calls[0]?.[2] as {
      rulesOnly?: boolean;
    };
    expect(input.rulesOnly).toBeUndefined();
    expect(send).toHaveBeenCalledWith("A tua reparação está em curso.");
    expect(out?.reply.text).toBe("A tua reparação está em curso.");
  });
});
