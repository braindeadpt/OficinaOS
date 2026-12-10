import { inboxConversationKey } from "@shared/utils/phone.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  findConversationIdForOutboundFailure,
  markConversationRead,
  recordDeferredOutboundFailure,
  recordInboundMessage,
  recordOutboundMessage,
  updateExistingOutboundFailure,
} from "../services/inbox.service.js";

/**
 * Gravação da caixa de entrada (§G): dedup por (canal, externalId),
 * conversa por canal+telefone, não-lidas e leitura.
 */

const log = { info: vi.fn(), warn: vi.fn() } as never;

function fakePrisma(
  customers: { id: string; name: string; phone: string }[] = [],
  countryCode = "PT"
) {
  const conversations = new Map<string, Record<string, unknown>>();
  const messages: Record<string, unknown>[] = [];
  let convSeq = 0;
  let msgSeq = 0;
  const tx: Record<string, unknown> = {};
  tx.shopSettings = {
    findUnique: vi.fn(async () => ({ countryCode })),
  };
  tx.inboxConversation = {
    findUnique: vi.fn(
      ({ where }: { where: { id?: string; conversationKey?: string } }) => {
        if (where.id) {
          return Promise.resolve(
            [...conversations.values()].find((c) => c.id === where.id) ?? null
          );
        }
        return Promise.resolve(
          conversations.get(where.conversationKey as string) ?? null
        );
      }
    ),
    update: vi.fn(
      ({
        data,
        where,
      }: {
        data: Record<string, unknown>;
        where: { id?: string; conversationKey?: string };
      }) => {
        const conv = where.id
          ? [...conversations.values()].find((c) => c.id === where.id)
          : conversations.get(where.conversationKey as string);
        if (!conv) {
          throw new Error("not found");
        }
        for (const [k, v] of Object.entries(data)) {
          if (k === "unreadCount" && typeof v === "object" && v !== null) {
            conv.unreadCount =
              (conv.unreadCount as number) +
              (v as { increment: number }).increment;
          } else {
            conv[k] = v;
          }
        }
        return Promise.resolve(conv);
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
        where: { conversationKey: string };
      }) => {
        const existing = conversations.get(where.conversationKey);
        if (existing) {
          for (const [k, v] of Object.entries(update)) {
            if (k === "unreadCount" && typeof v === "object" && v !== null) {
              existing.unreadCount =
                (existing.unreadCount as number) +
                (v as { increment: number }).increment;
            } else {
              existing[k] = v;
            }
          }
          return Promise.resolve(existing);
        }
        convSeq += 1;
        const conv = { id: `conv-${convSeq}`, ...create } as Record<
          string,
          unknown
        >;
        conversations.set(where.conversationKey, conv);
        return Promise.resolve(conv);
      }
    ),
    delete: vi.fn(({ where }: { where: { id: string } }) => {
      const conv = [...conversations.values()].find((c) => c.id === where.id);
      if (conv) {
        conversations.delete(conv.conversationKey as string);
      }
      return Promise.resolve(conv ?? null);
    }),
    updateMany: vi.fn(
      ({
        data,
        where,
      }: {
        data: Record<string, unknown>;
        where: {
          OR?: Record<string, { equals?: null; lt?: Date }>[];
          id: string;
        } & Record<string, unknown>;
      }) => {
        const conv = [...conversations.values()].find((c) => c.id === where.id);
        if (!conv) {
          return Promise.resolve({ count: 0 });
        }
        // Emula o filtro real: OR [equals:null, lt] para lastInboundAt
        // (nullable) e lt directo para lastMessageAt — uma regressão no
        // ramo null tem de falhar aqui (Devin #167 r3).
        const clauses = (where.OR ?? [where]) as Record<
          string,
          { equals?: null; lt?: Date }
        >[];
        const match = clauses.some((clause) =>
          Object.entries(clause)
            .filter(([f]) => f !== "id")
            .every(([f, cond]) => {
              const current = conv[f] as Date | null | undefined;
              if ("equals" in cond) {
                return current === null || current === undefined;
              }
              return (
                current !== null &&
                current !== undefined &&
                current < (cond.lt as Date)
              );
            })
        );
        if (match) {
          const field = Object.keys(data)[0] as string;
          conv[field] = data[field] as Date;
          return Promise.resolve({ count: 1 });
        }
        return Promise.resolve({ count: 0 });
      }
    ),
  };
  tx.businessMessage = {
    create: vi.fn(({ data }: { data: Record<string, unknown> }) => {
      msgSeq += 1;
      const msg = { id: `msg-${msgSeq}`, readAt: null, ...data };
      messages.push(msg);
      return Promise.resolve(msg);
    }),
    findFirst: vi.fn(
      ({
        where,
      }: {
        where: {
          channel: string;
          externalId?: string;
          OR?: { externalId?: string; id?: string }[];
        };
      }) =>
        Promise.resolve(
          messages.find((m) => {
            if (m.channel !== where.channel) {
              return false;
            }
            if (where.OR) {
              return where.OR.some(
                (clause) =>
                  (clause.externalId !== undefined &&
                    m.externalId === clause.externalId) ||
                  (clause.id !== undefined && m.id === clause.id)
              );
            }
            return m.externalId === where.externalId;
          }) ?? null
        )
    ),
    findMany: vi.fn(() => Promise.resolve([])),
    update: vi.fn(
      ({
        data,
        where,
      }: {
        data: Record<string, unknown>;
        where: { id: string };
      }) => {
        const msg = messages.find((m) => m.id === where.id);
        if (!msg) {
          throw new Error("not found");
        }
        Object.assign(msg, data);
        return Promise.resolve(msg);
      }
    ),
    updateMany: vi.fn(
      ({
        data,
        where,
      }: {
        data: Record<string, unknown>;
        where: {
          conversationId?: string;
          deliveryStatus?: { not?: string };
          direction?: string;
          id?: string;
          readAt?: null;
        };
      }) => {
        let count = 0;
        for (const m of messages) {
          if (where.id !== undefined && m.id !== where.id) {
            continue;
          }
          if (
            where.conversationId !== undefined &&
            m.conversationId !== where.conversationId
          ) {
            continue;
          }
          if (
            where.direction !== undefined &&
            m.direction !== where.direction
          ) {
            continue;
          }
          if (where.readAt === null && m.readAt !== null) {
            continue;
          }
          if (
            where.deliveryStatus?.not !== undefined &&
            m.deliveryStatus === where.deliveryStatus.not
          ) {
            continue;
          }
          for (const [key, value] of Object.entries(data)) {
            if (value !== undefined) {
              m[key] = value;
            }
          }
          count += 1;
        }
        return Promise.resolve({ count });
      }
    ),
  };
  tx.inboxDraft = {
    updateMany: vi.fn(async () => ({ count: 0 })),
  };
  tx.botAiReplySequence = {
    updateMany: vi.fn(async () => ({ count: 0 })),
  };
  tx.customer = { findMany: vi.fn(() => Promise.resolve([])) };
  tx.$queryRaw = vi.fn(() => Promise.resolve(customers));
  tx.$transaction = (arg: unknown) => {
    if (typeof arg === "function") {
      return (arg as (t: unknown) => Promise<unknown>)(tx);
    }
    return Promise.all(arg as Promise<unknown>[]);
  };
  return { conversations, messages, tx: tx as never };
}

beforeEach(() => vi.clearAllMocks());

describe("recordInboundMessage", () => {
  it("grava a conversa por canal+telefone e incrementa não-lidas", async () => {
    const { tx, messages } = fakePrisma();
    const r1 = await recordInboundMessage(tx, log, {
      channel: "whatsapp",
      externalId: "wamid-1",
      phone: "+351912345678",
      text: "olá",
    });
    expect(r1?.created).toBe(true);
    const r2 = await recordInboundMessage(tx, log, {
      channel: "whatsapp",
      externalId: "wamid-2",
      phone: "351912345678",
      text: "segunda",
    });
    // Mesma conversa — "+351912…" e "351912…" convergem na mesma key.
    expect(r2?.conversationId).toBe(r1?.conversationId);
    expect(messages).toHaveLength(2);
  });

  it("+351, 351 e número local convergem no mesmo cliente e conversa", async () => {
    const { messages, tx } = fakePrisma([
      { id: "cust-1", name: "Cliente Teste", phone: "+351912345678" },
    ]);
    const variants = ["+351912345678", "351912345678", "912345678"];
    const conversationIds: string[] = [];
    for (const [index, phone] of variants.entries()) {
      const recorded = await recordInboundMessage(tx, log, {
        channel: "whatsapp",
        externalId: `wamid-format-${index}`,
        phone,
        text: "mensagem de teste",
      });
      expect(recorded?.created).toBe(true);
      conversationIds.push(recorded?.conversationId ?? "");
    }
    expect(new Set(conversationIds).size).toBe(1);
    expect(messages).toHaveLength(3);
    expect(messages.every((m) => m.customerId === "cust-1")).toBe(true);
    const conv = await (
      tx as never as {
        inboxConversation: {
          findUnique: (a: { where: { conversationKey: string } }) => Promise<{
            customerId?: string | null;
            phone?: string;
          } | null>;
        };
      }
    ).inboxConversation.findUnique({
      where: { conversationKey: "whatsapp:351912345678" },
    });
    expect(conv?.customerId).toBe("cust-1");
    expect(conv?.phone).toBe("351912345678");
  });

  it("guarda o phone em dígitos internacionais — reply com '+' entrega", async () => {
    // Regressão Devin: a conversa guardava "912345678" local e o reply
    // staff fazia prepend de "+" → "+912345678" falhava a entrega.
    const { tx } = fakePrisma();
    const txx = tx as unknown as {
      inboxConversation: {
        findUnique: (o: {
          where: { conversationKey: string };
        }) => Promise<{ phone?: string } | null>;
      };
    };
    await recordInboundMessage(tx, log, {
      channel: "whatsapp",
      externalId: "wamid-local",
      phone: "912345678",
      text: "olá",
    });
    const conv = await txx.inboxConversation.findUnique({
      where: { conversationKey: "whatsapp:351912345678" },
    });
    expect(conv?.phone).toBe("351912345678");
    // Formato internacional explícito também fica igual.
    await recordInboundMessage(tx, log, {
      channel: "sms",
      externalId: "sms-1",
      phone: "00351912345678",
      text: "oi",
    });
    const convSms = await txx.inboxConversation.findUnique({
      where: { conversationKey: "sms:351912345678" },
    });
    expect(convSms?.phone).toBe("351912345678");
  });

  it("funde a conversa legada GB com trunk zero na chave canónica", async () => {
    const { conversations, messages, tx } = fakePrisma([], "GB");
    const legacyKey = "sms:07911123456";
    const canonicalKey = "sms:447911123456";
    const legacyAt = new Date("2026-01-01T09:00:00.000Z");
    conversations.set(legacyKey, {
      aiPausedAt: new Date("2026-01-01T09:30:00.000Z"),
      aiReplyCount: 2,
      aiReplyWindowStart: legacyAt,
      assignedToId: "user-1",
      channel: "sms",
      conversationKey: legacyKey,
      customerId: "cust-1",
      escalatedAt: legacyAt,
      handoffSummary: "resumo legado",
      id: "legacy-conv",
      lastInboundAt: legacyAt,
      lastMessageAt: legacyAt,
      lastOutboundAt: null,
      phone: "07911123456",
      status: "OPEN",
      unreadCount: 2,
    });
    messages.push({
      channel: "sms",
      conversationId: "legacy-conv",
      conversationKey: legacyKey,
      direction: "INBOUND",
      externalId: "legacy-msg-external",
      id: "legacy-msg",
    });

    const recorded = await recordInboundMessage(tx, log, {
      channel: "sms",
      externalId: "new-msg-external",
      phone: "07911123456",
      text: "nova mensagem",
    });

    expect(recorded?.created).toBe(true);
    expect(conversations.has(legacyKey)).toBe(false);
    const merged = conversations.get(canonicalKey);
    expect(merged).toMatchObject({
      aiReplyCount: 2,
      assignedToId: "user-1",
      customerId: "cust-1",
      handoffSummary: "resumo legado",
      phone: "447911123456",
      unreadCount: 3,
    });
    expect(messages.find((m) => m.id === "legacy-msg")).toMatchObject({
      conversationId: merged?.id,
      conversationKey: canonicalKey,
    });
  });

  it("com as duas chaves GB existentes move a legada sem a deixar separada", async () => {
    const { conversations, messages, tx } = fakePrisma([], "GB");
    const legacyKey = "sms:07911123456";
    const canonicalKey = "sms:447911123456";
    const at = new Date("2026-01-01T09:00:00.000Z");
    conversations.set(canonicalKey, {
      aiPausedAt: null,
      aiReplyCount: 1,
      aiReplyWindowStart: at,
      assignedToId: "user-new",
      channel: "sms",
      conversationKey: canonicalKey,
      customerId: "cust-new",
      escalatedAt: null,
      handoffSummary: null,
      id: "canonical-conv",
      lastInboundAt: at,
      lastMessageAt: at,
      lastOutboundAt: null,
      phone: "447911123456",
      status: "CLOSED",
      unreadCount: 1,
    });
    conversations.set(legacyKey, {
      aiPausedAt: new Date("2026-01-01T08:30:00.000Z"),
      aiReplyCount: 4,
      aiReplyWindowStart: at,
      assignedToId: "user-old",
      channel: "sms",
      conversationKey: legacyKey,
      customerId: "cust-old",
      escalatedAt: at,
      handoffSummary: "resumo antigo",
      id: "legacy-conv",
      lastInboundAt: at,
      lastMessageAt: at,
      lastOutboundAt: null,
      phone: "07911123456",
      status: "OPEN",
      unreadCount: 2,
    });
    messages.push({
      channel: "sms",
      conversationId: "legacy-conv",
      conversationKey: legacyKey,
      direction: "INBOUND",
      id: "legacy-msg",
    });

    await recordInboundMessage(tx, log, {
      channel: "sms",
      externalId: "new-msg-external",
      phone: "+447911123456",
      text: "nova mensagem",
    });

    expect(conversations.has(legacyKey)).toBe(false);
    expect(conversations.get(canonicalKey)).toMatchObject({
      aiPausedAt: expect.any(Date),
      assignedToId: "user-new",
      customerId: "cust-new",
      escalatedAt: at,
      handoffSummary: "resumo antigo",
      status: "CLOSED",
      unreadCount: 4,
    });
    expect(messages.find((m) => m.id === "legacy-msg")?.conversationId).toBe(
      "canonical-conv"
    );
  });

  it("dedup: externalId repetido não duplica nem soma não-lidas", async () => {
    const { tx, messages } = fakePrisma();
    const first = await recordInboundMessage(tx, log, {
      channel: "evolution",
      externalId: "evo-abc",
      phone: "+351912345678",
      text: "olá",
    });
    const dup = await recordInboundMessage(tx, log, {
      channel: "evolution",
      externalId: "evo-abc",
      phone: "+351912345678",
      text: "olá",
    });
    expect(first?.created).toBe(true);
    expect(dup?.created).toBe(false);
    expect(dup?.messageId).toBe(first?.messageId);
    expect(messages).toHaveLength(1);
    // Outro canal com o mesmo id NÃO colide — a unique é (canal, externalId).
    const otherChannel = await recordInboundMessage(tx, log, {
      channel: "sms",
      externalId: "evo-abc",
      phone: "+351912345678",
      text: "olá",
    });
    expect(otherChannel?.created).toBe(true);
    expect(messages).toHaveLength(2);
  });

  it("nunca recua as datas da conversa — mensagem recuperada fora de ordem", async () => {
    // Regressão Devin #167: um retry tardio da fila gravava o createdAt
    // antigo e recuava lastInboundAt/lastMessageAt, escondendo a
    // conversa do filtro "Sem resposta".
    const { tx } = fakePrisma();
    const t0 = new Date("2026-01-01T10:00:00.000Z");
    const t2 = new Date("2026-01-01T10:10:00.000Z");
    await recordInboundMessage(tx, log, {
      at: t0,
      channel: "whatsapp",
      externalId: "m-old",
      phone: "+351912345678",
      text: "primeira",
    });
    await recordInboundMessage(tx, log, {
      at: t2,
      channel: "whatsapp",
      externalId: "m-new",
      phone: "+351912345678",
      text: "segunda",
    });
    // Chega agora mas com createdAt antigo (retry da fila da Cloud).
    await recordInboundMessage(tx, log, {
      at: t0,
      channel: "whatsapp",
      externalId: "m-recovered",
      phone: "+351912345678",
      text: "recuperada",
    });
    const conv = await (
      tx as never as {
        inboxConversation: {
          findUnique: (a: { where: { conversationKey: string } }) => Promise<{
            lastInboundAt?: Date | null;
            lastMessageAt?: Date | null;
          } | null>;
        };
      }
    ).inboxConversation.findUnique({
      where: { conversationKey: "whatsapp:351912345678" },
    });
    expect(conv?.lastInboundAt?.getTime()).toBe(t2.getTime());
    expect(conv?.lastMessageAt?.getTime()).toBe(t2.getTime());
  });

  it("define lastInboundAt na primeira mensagem de uma conversa iniciada pela loja", async () => {
    // Regressão Devin (#167 r3): o filtro real é OR equals:null|lt — sem
    // o ramo null, o 1.º inbound de uma conversa outbound-first nunca
    // marcava lastInboundAt (fora do "Sem resposta" e da janela de 24 h).
    const { tx } = fakePrisma();
    await recordOutboundMessage(tx, log, {
      channel: "whatsapp",
      handledBy: "STAFF",
      phone: "+351912345678",
      text: "contactámos sobre o aparelho",
    });
    await recordInboundMessage(tx, log, {
      channel: "whatsapp",
      externalId: "wamid-first",
      phone: "+351912345678",
      text: "sim, digam",
    });
    const txx = tx as unknown as {
      inboxConversation: {
        findUnique: (o: {
          where: { conversationKey: string };
        }) => Promise<{ lastInboundAt?: Date | null } | null>;
      };
    };
    const conv = await txx.inboxConversation.findUnique({
      where: { conversationKey: "whatsapp:351912345678" },
    });
    expect(conv?.lastInboundAt).toBeInstanceOf(Date);
  });

  it("nota interna atualiza lastMessageAt sem tocar em lastOutboundAt", async () => {
    const { tx } = fakePrisma();
    const outboundAt = new Date("2026-12-01T10:00:00.000Z");
    const noteAt = new Date("2026-12-01T10:05:00.000Z");
    const first = await recordOutboundMessage(tx, log, {
      at: outboundAt,
      channel: "whatsapp",
      handledBy: "SYSTEM",
      phone: "+351912345678",
      text: "Orçamento aceite ✅",
    });
    await recordOutboundMessage(tx, log, {
      at: noteAt,
      channel: "whatsapp",
      direction: "NOTE",
      handledBy: "SYSTEM",
      phone: "+351912345678",
      text: "Orçamento aprovado pelo cliente (resposta automática)",
    });
    const conv = await (
      tx as never as {
        inboxConversation: {
          findUnique: (a: { where: { id: string } }) => Promise<{
            lastMessageAt?: Date | null;
            lastOutboundAt?: Date | null;
          } | null>;
        };
      }
    ).inboxConversation.findUnique({
      where: { id: first?.conversationId as string },
    });

    expect(conv?.lastOutboundAt?.getTime()).toBe(outboundAt.getTime());
    expect(conv?.lastMessageAt?.getTime()).toBe(noteAt.getTime());
  });

  it("falha outbound fica visível sem contar como resposta ao cliente", async () => {
    const { tx } = fakePrisma();
    const at = new Date("2026-12-01T10:00:00.000Z");
    const out = await recordOutboundMessage(tx, log, {
      at,
      channel: "whatsapp",
      deliveryStatus: "FAILED",
      externalId: "draft:fail-visible",
      handledBy: "STAFF",
      phone: "+351912345678",
      text: "resposta que não saiu",
    });
    const conv = await (
      tx as never as {
        inboxConversation: {
          findUnique: (a: { where: { id: string } }) => Promise<{
            lastMessageAt?: Date | null;
            lastOutboundAt?: Date | null;
          } | null>;
        };
      }
    ).inboxConversation.findUnique({
      where: { id: out?.conversationId as string },
    });

    expect(conv?.lastMessageAt?.getTime()).toBe(at.getTime());
    expect(conv?.lastOutboundAt ?? null).toBeNull();
  });

  it("propagates an inbox write error to the owning transaction", async () => {
    const error = new Error("message insert failed");
    const tx = {
      shopSettings: { findUnique: vi.fn().mockResolvedValue(null) },
      inboxConversation: {
        upsert: vi.fn().mockResolvedValue({ id: "conv-1" }),
      },
      businessMessage: {
        create: vi.fn().mockRejectedValue(error),
        findFirst: vi.fn().mockResolvedValue(null),
      },
      $queryRaw: vi.fn().mockResolvedValue([]),
      $transaction: vi.fn(),
    };

    await expect(
      recordOutboundMessage(tx as never, log, {
        channel: "whatsapp",
        deliveryStatus: "FAILED",
        externalId: "outbox:entry-fake",
        handledBy: "SYSTEM",
        inTransaction: true,
        phone: "+351912345678",
        text: "mensagem de serviço",
      })
    ).rejects.toBe(error);
    expect(tx.$transaction).not.toHaveBeenCalled();
  });

  it("reconciliação atrasada não faz regressar um reenvio com sucesso", async () => {
    const { tx, messages } = fakePrisma();
    const base = {
      businessMessageId: "msg-outbox-fake",
      channel: "whatsapp",
      externalId: "outbox:entry-fake",
      handledBy: "SYSTEM",
      phone: "+351912345678",
      text: "mensagem de serviço",
    };
    await recordOutboundMessage(tx, log, {
      ...base,
      deliveryStatus: "SENT",
      waMessageId: "wamid.fake.sent",
    });

    const reconciled = await recordOutboundMessage(tx, log, {
      ...base,
      deliveryStatus: "FAILED",
      waErrorCategory: "recipient_not_on_whatsapp",
      waErrorFbtraceId: "trace-fake",
    });

    expect(reconciled?.created).toBe(false);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      deliveryStatus: "SENT",
      id: "msg-outbox-fake",
      waErrorCategory: null,
      waErrorFbtraceId: null,
      waMessageId: "wamid.fake.sent",
    });
  });

  it("retry falhado atualiza diagnóstico; retry com sucesso limpa-o e conta resposta", async () => {
    const { tx, messages } = fakePrisma();
    const firstAt = new Date("2026-12-01T10:00:00.000Z");
    const secondAt = new Date("2026-12-01T10:05:00.000Z");
    const sentAt = new Date("2026-12-01T10:10:00.000Z");
    const base = {
      channel: "whatsapp",
      externalId: "draft:retry-diagnostics",
      handledBy: "STAFF",
      phone: "+351912345678",
      text: "resposta",
    };
    const first = await recordOutboundMessage(tx, log, {
      ...base,
      at: firstAt,
      deliveryStatus: "FAILED",
      waErrorCategory: "token_invalid",
      waErrorFbtraceId: "trace-old",
    });
    await recordOutboundMessage(tx, log, {
      ...base,
      at: secondAt,
      deliveryStatus: "FAILED",
      waErrorCategory: "rate_limited",
      waErrorFbtraceId: "trace-new",
    });

    let message = messages.find((m) => m.externalId === base.externalId);
    expect(messages).toHaveLength(1);
    expect(message?.waErrorCategory).toBe("rate_limited");
    expect(message?.waErrorFbtraceId).toBe("trace-new");

    await recordOutboundMessage(tx, log, {
      ...base,
      at: sentAt,
      deliveryStatus: "SENT",
      waMessageId: "wamid.fake.retry",
    });
    message = messages.find((m) => m.externalId === base.externalId);
    const conv = await (
      tx as never as {
        inboxConversation: {
          findUnique: (a: {
            where: { id: string };
          }) => Promise<{ lastOutboundAt?: Date | null } | null>;
        };
      }
    ).inboxConversation.findUnique({
      where: { id: first?.conversationId as string },
    });

    expect(message?.deliveryStatus).toBe("SENT");
    expect(
      (message as { receivedAt?: Date } | undefined)?.receivedAt?.getTime()
    ).toBe(sentAt.getTime());
    expect(message?.waMessageId).toBe("wamid.fake.retry");
    expect(message?.waErrorCategory).toBeNull();
    expect(message?.waErrorFbtraceId).toBeNull();
    expect(conv?.lastOutboundAt?.getTime()).toBe(sentAt.getTime());
  });

  it("falha na liquidação atómica do retry não devolve a mensagem como gravada", async () => {
    const { tx, messages } = fakePrisma();
    const base = {
      channel: "whatsapp",
      externalId: "draft:retry-settlement",
      handledBy: "STAFF",
      phone: "+351912345678",
      text: "resposta",
    };
    await recordOutboundMessage(tx, log, {
      ...base,
      deliveryStatus: "FAILED",
    });
    (
      tx as never as {
        $transaction: (arg: unknown) => Promise<unknown>;
      }
    ).$transaction = () => Promise.reject(new Error("db down"));

    const retry = await recordOutboundMessage(tx, log, {
      ...base,
      deliveryStatus: "SENT",
      waMessageId: "wamid.fake.retry",
    });

    expect(retry).toBeNull();
    expect(
      messages.find((m) => m.externalId === base.externalId)?.deliveryStatus
    ).toBe("FAILED");
  });

  it("mensagem existente passa a FAILED sem reescrever o texto", async () => {
    const { tx, messages } = fakePrisma();
    await recordOutboundMessage(tx, log, {
      businessMessageId: "msg-crash",
      channel: "whatsapp",
      deliveryStatus: "PENDING",
      handledBy: "SYSTEM",
      phone: "+351912345678",
      text: "texto original da notificação",
    });
    const originalBody = messages[0]?.body;

    const updated = await updateExistingOutboundFailure(tx, {
      businessMessageId: "msg-crash",
      waErrorCategory: "recipient_not_on_whatsapp",
      waErrorFbtraceId: "trace-fake",
    });

    expect(updated).toBe(1);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      body: originalBody,
      deliveryStatus: "FAILED",
      id: "msg-crash",
      waErrorCategory: "recipient_not_on_whatsapp",
      waErrorFbtraceId: "trace-fake",
    });
  });

  it("mensagem apagada não é recriada pela atualização de falha", async () => {
    const { tx, messages } = fakePrisma();

    const updated = await updateExistingOutboundFailure(tx, {
      businessMessageId: "msg-apagada",
      waErrorCategory: "recipient_not_on_whatsapp",
      waErrorFbtraceId: "trace-fake",
    });

    expect(updated).toBe(0);
    expect(messages).toHaveLength(0);
    expect(
      (tx as never as { businessMessage: { create: ReturnType<typeof vi.fn> } })
        .businessMessage.create
    ).not.toHaveBeenCalled();
  });

  it("conversa de outro cliente com o mesmo telefone não é tocada", async () => {
    const { tx, messages } = fakePrisma();
    messages.push(
      {
        body: "mensagem do cliente alvo",
        channel: "whatsapp",
        conversationId: "conv-cliente-alvo",
        correspondent: "351912345678",
        customerId: "customer-alvo",
        deliveryStatus: "PENDING",
        direction: "OUTBOUND",
        id: "msg-target",
      },
      {
        body: "mensagem de outro cliente",
        channel: "whatsapp",
        conversationId: "conv-outro-cliente",
        correspondent: "351912345678",
        customerId: "customer-outro",
        deliveryStatus: "PENDING",
        direction: "OUTBOUND",
        id: "msg-other",
      }
    );

    const updated = await updateExistingOutboundFailure(tx, {
      businessMessageId: "msg-target",
      waErrorCategory: "recipient_not_on_whatsapp",
      waErrorFbtraceId: "trace-fake",
    });

    expect(updated).toBe(1);
    expect(messages.find((m) => m.id === "msg-target")).toMatchObject({
      deliveryStatus: "FAILED",
      waErrorCategory: "recipient_not_on_whatsapp",
      waErrorFbtraceId: "trace-fake",
    });
    const other = messages.find((m) => m.id === "msg-other");
    expect(other).toMatchObject({
      body: "mensagem de outro cliente",
      deliveryStatus: "PENDING",
    });
    expect(other?.waErrorCategory).toBeUndefined();
    expect(other?.waErrorFbtraceId).toBeUndefined();
  });

  it("metadados ausentes na entrada preservam o diagnóstico existente", async () => {
    const { tx, messages } = fakePrisma();
    messages.push({
      body: "mensagem com diagnóstico",
      channel: "whatsapp",
      conversationId: "conv-1",
      correspondent: "351912345678",
      customerId: "customer-1",
      deliveryStatus: "PENDING",
      direction: "OUTBOUND",
      id: "msg-keep-diagnostics",
      waErrorCategory: "categoria-existente",
      waErrorFbtraceId: "trace-existente",
    });

    const updated = await updateExistingOutboundFailure(tx, {
      businessMessageId: "msg-keep-diagnostics",
      waErrorCategory: null,
      waErrorFbtraceId: null,
    });

    expect(updated).toBe(1);
    expect(messages[0]).toMatchObject({
      deliveryStatus: "FAILED",
      waErrorCategory: "categoria-existente",
      waErrorFbtraceId: "trace-existente",
    });
  });

  it("mensagem já SENT não regressa a FAILED", async () => {
    const { tx, messages } = fakePrisma();
    messages.push({
      body: "mensagem entregue",
      channel: "whatsapp",
      conversationId: "conv-1",
      correspondent: "351912345678",
      customerId: "customer-1",
      deliveryStatus: "SENT",
      direction: "OUTBOUND",
      id: "msg-sent",
      waErrorFbtraceId: null,
      waMessageId: "wamid.fake.sent",
    });

    const updated = await updateExistingOutboundFailure(tx, {
      businessMessageId: "msg-sent",
      waErrorCategory: "recipient_not_on_whatsapp",
      waErrorFbtraceId: "trace-fake",
    });

    expect(updated).toBe(0);
    expect(messages[0]).toMatchObject({
      deliveryStatus: "SENT",
      waErrorFbtraceId: null,
      waMessageId: "wamid.fake.sent",
    });
  });

  it("markConversationRead zera não-lidas e marca readAt nas inbound", async () => {
    const { tx } = fakePrisma();
    const rec = await recordInboundMessage(tx, log, {
      channel: "sms",
      phone: "+351912345678",
      text: "lê-me",
    });
    await markConversationRead(tx, rec?.conversationId as string);
    const conv = await (
      tx as never as {
        inboxConversation: {
          findUnique: (a: {
            where: { id: string };
          }) => Promise<Record<string, unknown>>;
        };
      }
    ).inboxConversation.findUnique({
      where: { id: rec?.conversationId as string },
    });
    expect(conv.unreadCount).toBe(0);
  });

  it("recordOutbound grava resposta com handledBy e não soma não-lidas", async () => {
    const { tx, messages } = fakePrisma();
    await recordInboundMessage(tx, log, {
      channel: "whatsapp",
      externalId: "in-1",
      phone: "+351912345678",
      text: "pergunta",
    });
    const out = await recordOutboundMessage(tx, log, {
      channel: "whatsapp",
      handledBy: "BOT",
      phone: "+351912345678",
      text: "resposta",
    });
    expect(out?.created).toBe(true);
    const outbound = messages.find((m) => m.direction === "OUTBOUND");
    expect(outbound?.handledBy).toBe("BOT");
    expect(outbound?.deliveryStatus).toBe("SENT");
    // A outbound da loja partilha a conversa do inbound.
    const inbound = messages.find((m) => m.direction === "INBOUND");
    expect(outbound?.conversationId).toBe(inbound?.conversationId);
  });

  it("reply por conversationId fica na conversa certa — número intl curto (loja US)", async () => {
    // Regressão Devin: o phone guardado (dígitos intl, sem "+") era
    // renormalizado ao gravar a resposta e ganhava o indicativo da loja
    // — "3547712345" com loja US virava "13547712345" e a resposta era
    // arquivada noutra conversa.
    const { tx, messages } = fakePrisma();
    const txx = tx as never as {
      inboxConversation: {
        findUnique: (o: {
          where: { id: string };
        }) => Promise<{ phone: string } | null>;
      };
      shopSettings: { findUnique: unknown };
    };
    txx.shopSettings.findUnique = vi.fn(async () => ({
      countryCode: "US",
    }));
    const inbound = await recordInboundMessage(tx, log, {
      channel: "sms",
      externalId: "in-us-1",
      phone: "+3547712345",
      text: "olá",
    });
    const conv = await txx.inboxConversation.findUnique({
      where: { id: inbound?.conversationId as string },
    });
    expect(conv?.phone).toBe("3547712345");
    const out = await recordOutboundMessage(tx, log, {
      channel: "sms",
      conversationId: inbound?.conversationId,
      handledBy: "STAFF",
      phone: conv?.phone as string,
      text: "resposta",
    });
    expect(out?.conversationId).toBe(inbound?.conversationId);
    const outbound = messages.find((m) => m.direction === "OUTBOUND");
    expect(outbound?.conversationKey).toBe("sms:3547712345");
  });

  it("conversationKey normaliza o telefone para dígitos", () => {
    expect(inboxConversationKey("sms", "+351912345678")).toBe(
      inboxConversationKey("sms", "351912345678")
    );
    // Local ↔ internacional convergem na mesma conversa (país da loja).
    expect(inboxConversationKey("sms", "912345678")).toBe(
      inboxConversationKey("sms", "+351912345678")
    );
    expect(inboxConversationKey("sms", "00351912345678")).toBe(
      inboxConversationKey("sms", "+351912345678")
    );
    expect(inboxConversationKey("sms", "351912345678")).not.toBe(
      inboxConversationKey("whatsapp", "351912345678")
    );
    // GB com trunk zero e equivalente internacional convergem no destino
    // canonical E.164 usado pela resposta diferida.
    expect(inboxConversationKey("sms", "07911123456", "GB")).toBe(
      "sms:447911123456"
    );
    expect(inboxConversationKey("sms", "+447911123456", "GB")).toBe(
      "sms:447911123456"
    );
  });
});

describe("findConversationIdForOutboundFailure + recordDeferredOutboundFailure (#330/#333/#335)", () => {
  const seedConversation = (
    conversations: Map<string, Record<string, unknown>>,
    overrides: Record<string, unknown> = {}
  ) => {
    const conv = {
      conversationKey: "whatsapp:351912345678",
      customerId: "cust-1",
      id: "conv-frozen",
      lastMessageAt: new Date("2026-12-01T10:00:00.000Z"),
      phone: "351912345678",
      ...overrides,
    };
    conversations.set(conv.conversationKey, conv);
    return conv;
  };

  const deferredInput = {
    at: new Date("2026-12-01T12:00:00.000Z"),
    businessMessageId: "msg-preassigned",
    channel: "whatsapp",
    conversationId: "conv-frozen",
    externalId: "outbox:out-1",
    text: "texto original congelado",
    waErrorCategory: "recipient_not_on_whatsapp",
    waErrorCode: 131_030,
    waErrorFbtraceId: null,
    waErrorRetryable: false,
    waErrorSubcode: null,
  };

  it("congela o id da conversa existente para o telefone do momento da falha", async () => {
    const { conversations, tx } = fakePrisma();
    seedConversation(conversations);

    await expect(
      findConversationIdForOutboundFailure(tx, "whatsapp", "912345678")
    ).resolves.toBe("conv-frozen");
    await expect(
      findConversationIdForOutboundFailure(tx, "whatsapp", "930000000")
    ).resolves.toBeNull();
  });

  it("insere só na conversa congelada — dados guardados, nunca rederiva identidade (#330)", async () => {
    const { conversations, messages, tx } = fakePrisma();
    seedConversation(conversations);

    const result = await recordDeferredOutboundFailure(tx, deferredInput);

    expect(result).toBe("inserted");
    expect(messages).toHaveLength(1);
    const msg = messages[0];
    expect(msg).toMatchObject({
      body: "texto original congelado",
      conversationId: "conv-frozen",
      conversationKey: "whatsapp:351912345678",
      correspondent: "351912345678",
      customerId: "cust-1",
      deliveryStatus: "FAILED",
      direction: "OUTBOUND",
      externalId: "outbox:out-1",
      handledBy: "SYSTEM",
      id: "msg-preassigned",
    });
    // Não houve procura de cliente por telefone — a identidade vem toda da
    // conversa congelada.
    const queryRaw = (tx as unknown as { $queryRaw: unknown }).$queryRaw;
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it("data da mensagem e da conversa são as da falha — retenção não estendida (#333)", async () => {
    const { conversations, messages, tx } = fakePrisma();
    const conv = seedConversation(conversations);
    const before = conv.lastMessageAt as Date;

    await recordDeferredOutboundFailure(tx, deferredInput);

    expect(messages[0]?.receivedAt).toEqual(deferredInput.at);
    // lastMessageAt avança no máximo até à data da falha — nunca para
    // "agora", o que estenderia a retenção para lá da gravação inicial.
    expect(conv.lastMessageAt).toEqual(deferredInput.at);
    expect((conv.lastMessageAt as Date).getTime()).toBeLessThan(Date.now());
    expect(before.getTime()).toBeLessThan(
      (conv.lastMessageAt as Date).getTime()
    );
  });

  it("conversa com atividade mais recente que a falha não recua", async () => {
    const { conversations, tx } = fakePrisma();
    const later = new Date("2026-12-02T10:00:00.000Z");
    const conv = seedConversation(conversations, { lastMessageAt: later });

    await recordDeferredOutboundFailure(tx, deferredInput);

    expect(conv.lastMessageAt).toEqual(later);
  });

  it("conversa eliminada entretanto: não cria conversa nem mensagem", async () => {
    const { conversations, messages, tx } = fakePrisma();

    const result = await recordDeferredOutboundFailure(tx, deferredInput);

    expect(result).toBe("missing-conversation");
    expect(messages).toHaveLength(0);
    expect(conversations.size).toBe(0);
  });

  it("repetição não duplica — nem por externalId nem por id pré-atribuído", async () => {
    const { conversations, messages, tx } = fakePrisma();
    seedConversation(conversations);

    await recordDeferredOutboundFailure(tx, deferredInput);
    const again = await recordDeferredOutboundFailure(tx, deferredInput);

    expect(again).toBe("already-recorded");
    expect(messages).toHaveLength(1);
    // Uma mensagem com o mesmo externalId mas id diferente (ex.: crash a
    // meio da gravação inicial) também impede duplicado.
    messages.length = 0;
    messages.push({
      channel: "whatsapp",
      externalId: "outbox:out-1",
      id: "msg-other",
    });
    const byExternalId = await recordDeferredOutboundFailure(tx, deferredInput);
    expect(byExternalId).toBe("already-recorded");
    expect(messages).toHaveLength(1);
  });
});
