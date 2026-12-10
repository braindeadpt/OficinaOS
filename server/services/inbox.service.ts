import type { Prisma } from "@generated/client";
import {
  inboxConversationKey,
  internationalPhoneDigits,
  legacyInboxConversationKey,
} from "@shared/utils/phone.js";
import type { DbClient } from "../repositories/types.js";
import { findCustomersByPhone } from "./bot-intents.js";

/** Logger mínimo — fastify request log e o pino partilhado servem. */
export interface InboxLogger {
  info: (obj: unknown, msg: string) => void;
  warn: (obj: unknown, msg: string) => void;
}

/**
 * Caixa de entrada unificada (§G, módulo Pro "ai-inbox").
 *
 * Cada conversa corresponde a um par (canal + telefone do cliente):
 * conversationKey = "<canal>:<telefone normalizado>". As mensagens
 * individuais vivem em BusinessMessage — o registo manual continua a
 * servir documentos internos; as mensagens dos canais WhatsApp/SMS/
 * Evolution passam todas por aqui para a inbox mostrar tudo.
 *
 * O estado mutável da conversa (status, atribuição, escalada, não-lidas)
 * fica em InboxConversation — nunca espalhado pelas mensagens.
 *
 * A gravação é gated no chamador por isModuleEnabled(settings,
 * "ai-inbox"): o módulo Pro é o entitlement Cloud, não uma flag local.
 */

export const INBOX_CHANNEL_WHATSAPP = "whatsapp";
export const INBOX_CHANNEL_EVOLUTION = "evolution";
export const INBOX_CHANNEL_SMS = "sms";

export const INBOX_HANDLED_BOT = "BOT";
export const INBOX_HANDLED_STAFF = "STAFF";
export const INBOX_HANDLED_SYSTEM = "SYSTEM";

export const INBOX_STATUS_OPEN = "OPEN";
export const INBOX_STATUS_PENDING = "PENDING";
export const INBOX_STATUS_CLOSED = "CLOSED";

const CHANNEL_SUBJECT: Record<string, string> = {
  evolution: "WhatsApp (Evolution)",
  sms: "SMS",
  whatsapp: "WhatsApp",
};

// A normalização telefónica vive em shared/utils/phone.js para ser
// partilhada pela inbox e pela espera da IA sem dependências circulares.

/** Indicativo do país da loja para a chave de conversa (uma query). */
async function shopCountryCode(prisma: DbClient): Promise<string> {
  const row = await prisma.shopSettings.findUnique({
    select: { countryCode: true },
    where: { id: "default" },
  });
  return row?.countryCode ?? "PT";
}

interface RecordBase {
  /** Momento do envio/receção; default now(). */
  at?: Date;
  channel: string;
  customerId?: string | null;
  /** RECEIVED por defeito; FAILED na reconciliação de falha de persistência. */
  deliveryStatus?: string;
  /** OUTBOUND por defeito no recordOutbound; "NOTE" para notas internas da
   *  equipa — visíveis na inbox mas nunca enviadas ao cliente nem incluídas
   *  no histórico que vai para a Cloud. */
  direction?: string;
  /** Id do gateway/Cloud para dedup — null grava sempre. */
  externalId?: string | null;
  phone: string;
  text: string;
  /** Diagnóstico estruturado de uma rejeição síncrona da Meta. */
  waErrorCategory?: string | null;
  waErrorCode?: number | null;
  waErrorFbtraceId?: string | null;
  waErrorRetryable?: boolean | null;
  waErrorSubcode?: number | null;
  /** wamid devolvido pela Meta num envio WhatsApp oficial. */
  waMessageId?: string | null;
}

export interface RecordedMessage {
  conversationId: string;
  created: boolean;
  messageId: string;
}

/** Casa o telefone com clientes (mesma regra do bot: sufixo só em PT). */
async function matchCustomer(
  prisma: DbClient,
  phone: string
): Promise<string | null> {
  const customers = await findCustomersByPhone(prisma, phone);
  return customers[0]?.id ?? null;
}

function subjectFor(channel: string): string {
  return CHANNEL_SUBJECT[channel] ?? channel;
}

function laterDate(a: Date | null, b: Date | null): Date | null {
  if (!a) {
    return b;
  }
  if (!b) {
    return a;
  }
  return a.getTime() >= b.getTime() ? a : b;
}

/** Funde uma conversa criada antes da normalização de trunk zeros na chave
 *  canónica. As mensagens/rascunhos mudam de conversa dentro da mesma
 *  transação do inbound; quando a chave canónica ainda não existia, o estado
 *  operacional da conversa legada vem junto em vez de se perder. */
async function mergeLegacyConversationKey(
  tx: Prisma.TransactionClient,
  args: {
    canonicalExisted: boolean;
    conversation: {
      aiPausedAt: Date | null;
      aiReplyCount: number;
      aiReplyWindowStart: Date | null;
      assignedToId: string | null;
      customerId: string | null;
      escalatedAt: Date | null;
      handoffSummary: string | null;
      id: string;
      lastInboundAt: Date | null;
      lastMessageAt: Date;
      lastOutboundAt: Date | null;
      status: string;
    };
    key: string;
    legacyKey: string;
  }
): Promise<void> {
  const { canonicalExisted, conversation, key, legacyKey } = args;
  if (legacyKey === key) {
    return;
  }
  const legacy = await tx.inboxConversation.findUnique({
    where: { conversationKey: legacyKey },
  });
  if (!legacy || legacy.id === conversation.id) {
    return;
  }
  await tx.businessMessage.updateMany({
    data: { conversationId: conversation.id, conversationKey: key },
    where: { conversationId: legacy.id },
  });
  await tx.inboxDraft.updateMany({
    data: { conversationId: conversation.id },
    where: { conversationId: legacy.id },
  });
  await tx.botAiReplySequence.updateMany({
    data: { inboxConversationKey: key },
    where: { inboxConversationKey: legacyKey },
  });
  await tx.inboxConversation.update({
    data: {
      customerId: conversation.customerId ?? legacy.customerId,
      lastInboundAt: laterDate(
        conversation.lastInboundAt,
        legacy.lastInboundAt
      ),
      lastMessageAt:
        conversation.lastMessageAt.getTime() >= legacy.lastMessageAt.getTime()
          ? conversation.lastMessageAt
          : legacy.lastMessageAt,
      lastOutboundAt: laterDate(
        conversation.lastOutboundAt,
        legacy.lastOutboundAt
      ),
      unreadCount: { increment: legacy.unreadCount },
      ...(canonicalExisted
        ? {
            assignedToId: conversation.assignedToId ?? legacy.assignedToId,
            aiPausedAt: conversation.aiPausedAt ?? legacy.aiPausedAt,
            escalatedAt: conversation.escalatedAt ?? legacy.escalatedAt,
            handoffSummary:
              conversation.handoffSummary ?? legacy.handoffSummary,
          }
        : {
            aiPausedAt: legacy.aiPausedAt,
            aiReplyCount: legacy.aiReplyCount,
            aiReplyWindowStart: legacy.aiReplyWindowStart,
            assignedToId: legacy.assignedToId,
            escalatedAt: legacy.escalatedAt,
            handoffSummary: legacy.handoffSummary,
            status: legacy.status,
          }),
    },
    where: { id: conversation.id },
  });
  await tx.inboxConversation.delete({ where: { id: legacy.id } });
}

/**
 * Grava uma mensagem inbound na conversa (canal+telefone). Idempotente:
 * externalId repetido devolve a mensagem existente sem duplicar nem
 * incrementar não-lidas.
 */
export async function recordInboundMessage(
  prisma: DbClient,
  log: InboxLogger,
  opts: RecordBase
): Promise<RecordedMessage | null> {
  const at = opts.at ?? new Date();
  const countryCode = await shopCountryCode(prisma);
  const key = inboxConversationKey(opts.channel, opts.phone, countryCode);
  const legacyKey = legacyInboxConversationKey(
    opts.channel,
    opts.phone,
    countryCode
  );
  // O phone guardado vai em dígitos internacionais (mesma regra da key)
  // — um número local como "912345678" gravado cru fazia o reply staff
  // enviar para "+912345678", entrega falhada.
  const intlPhone = internationalPhoneDigits(opts.phone, countryCode);
  if (opts.externalId) {
    const existing = await prisma.businessMessage.findFirst({
      where: { channel: opts.channel, externalId: opts.externalId },
      select: { deliveryStatus: true, id: true, conversationId: true },
    });
    if (existing?.conversationId) {
      // Recuperação após falha de persistência: o registo FAILED vira
      // RECEIVED quando a mensagem é finalmente processada (BUG #167 r10).
      if (existing.deliveryStatus === "FAILED") {
        await prisma.businessMessage
          .update({
            data: { deliveryStatus: "RECEIVED" },
            where: { id: existing.id },
          })
          .catch(() => undefined);
      }
      return {
        conversationId: existing.conversationId,
        created: false,
        messageId: existing.id,
      };
    }
  }
  const customerId =
    opts.customerId ?? (await matchCustomer(prisma, opts.phone));
  try {
    const [conversation, message] = await prisma.$transaction(async (tx) => {
      const canonicalExisted = Boolean(
        await tx.inboxConversation.findUnique({
          select: { id: true },
          where: { conversationKey: key },
        })
      );
      const conv = await tx.inboxConversation.upsert({
        create: {
          channel: opts.channel,
          conversationKey: key,
          customerId,
          escalatedAt: null,
          lastInboundAt: at,
          lastMessageAt: at,
          phone: intlPhone,
          unreadCount: 1,
        },
        update: {
          ...(customerId ? { customerId } : {}),
          phone: intlPhone,
          unreadCount: { increment: 1 },
        },
        where: { conversationKey: key },
      });
      await mergeLegacyConversationKey(tx, {
        canonicalExisted,
        conversation: conv,
        key,
        legacyKey,
      });
      // Mensagens recuperadas da fila chegam fora de ordem: as datas da
      // conversa nunca recuam — um retry antigo escondia conversas do
      // filtro "Sem resposta" (BUG #167 r9).
      await tx.inboxConversation.updateMany({
        where: {
          id: conv.id,
          OR: [
            { lastInboundAt: { equals: null } },
            { lastInboundAt: { lt: at } },
          ],
        },
        data: { lastInboundAt: at },
      });
      await tx.inboxConversation.updateMany({
        where: { id: conv.id, lastMessageAt: { lt: at } },
        data: { lastMessageAt: at },
      });
      const msg = await tx.businessMessage.create({
        data: {
          body: opts.text,
          channel: opts.channel,
          conversationId: conv.id,
          conversationKey: key,
          correspondent: intlPhone,
          customerId,
          deliveryStatus: opts.deliveryStatus ?? "RECEIVED",
          direction: "INBOUND",
          externalId: opts.externalId ?? null,
          subject: subjectFor(opts.channel),
        },
      });
      return [conv, msg] as const;
    });
    return {
      conversationId: conversation.id,
      created: true,
      messageId: message.id,
    };
  } catch (err) {
    // Corrida na unique (channel, externalId): a mensagem já existe —
    // idempotente por desenho, não erro.
    if (opts.externalId) {
      const existing = await prisma.businessMessage.findFirst({
        where: { channel: opts.channel, externalId: opts.externalId },
        select: { id: true, conversationId: true },
      });
      if (existing?.conversationId) {
        return {
          conversationId: existing.conversationId,
          created: false,
          messageId: existing.id,
        };
      }
    }
    log.warn({ err }, "inbox: recordInbound falhou");
    return null;
  }
}

async function touchConversationForOutbound(
  prisma: DbClient,
  conversationId: string,
  at: Date,
  successful: boolean
): Promise<void> {
  await Promise.all([
    prisma.inboxConversation.updateMany({
      data: { lastMessageAt: at },
      where: { id: conversationId, lastMessageAt: { lt: at } },
    }),
    successful
      ? prisma.inboxConversation.updateMany({
          data: { lastOutboundAt: at },
          where: {
            id: conversationId,
            OR: [
              { lastOutboundAt: { equals: null } },
              { lastOutboundAt: { lt: at } },
            ],
          },
        })
      : Promise.resolve({ count: 0 }),
  ]);
}

async function markFailedOutboundSent(
  prisma: DbClient,
  log: InboxLogger,
  existing: {
    conversationId: string | null;
    deliveryStatus: string;
    id: string;
  },
  opts: {
    at?: Date;
    deliveryStatus?: string;
    inTransaction?: boolean;
    text: string;
    waMessageId?: string | null;
  }
): Promise<boolean> {
  if (
    existing.deliveryStatus !== "FAILED" ||
    (opts.deliveryStatus ?? "SENT") !== "SENT"
  ) {
    return true;
  }
  try {
    const sentAt = opts.at ?? new Date();
    const markSent = async (tx: DbClient) => {
      await tx.businessMessage.update({
        data: {
          body: opts.text,
          deliveryStatus: "SENT",
          receivedAt: sentAt,
          waErrorCategory: null,
          waErrorCode: null,
          waErrorFbtraceId: null,
          waErrorRetryable: null,
          waErrorSubcode: null,
          ...(opts.waMessageId ? { waMessageId: opts.waMessageId } : {}),
        },
        where: { id: existing.id },
      });
      if (existing.conversationId) {
        await tx.inboxConversation.updateMany({
          data: { lastMessageAt: sentAt },
          where: { id: existing.conversationId, lastMessageAt: { lt: sentAt } },
        });
        await tx.inboxConversation.updateMany({
          data: { lastOutboundAt: sentAt },
          where: {
            id: existing.conversationId,
            OR: [
              { lastOutboundAt: { equals: null } },
              { lastOutboundAt: { lt: sentAt } },
            ],
          },
        });
      }
    };
    if (opts.inTransaction) {
      await markSent(prisma);
    } else {
      await prisma.$transaction(markSent);
    }
    return true;
  } catch (err) {
    if (opts.inTransaction) {
      throw err;
    }
    log.warn({ err }, "inbox: atualização do outbound falhou");
    return false;
  }
}

async function refreshFailedOutbound(
  prisma: DbClient,
  log: InboxLogger,
  existing: {
    conversationId: string | null;
    deliveryStatus: string;
    id: string;
  },
  opts: OutboundRecordOptions
): Promise<boolean> {
  if (
    existing.deliveryStatus !== "FAILED" ||
    opts.deliveryStatus !== "FAILED"
  ) {
    return false;
  }
  try {
    await prisma.businessMessage.update({
      data: {
        body: opts.text,
        waErrorCategory: opts.waErrorCategory ?? null,
        waErrorCode: opts.waErrorCode ?? null,
        waErrorFbtraceId: opts.waErrorFbtraceId ?? null,
        waErrorRetryable: opts.waErrorRetryable ?? null,
        waErrorSubcode: opts.waErrorSubcode ?? null,
        ...(opts.waMessageId ? { waMessageId: opts.waMessageId } : {}),
      },
      where: { id: existing.id },
    });
    if (existing.conversationId) {
      await touchConversationForOutbound(
        prisma,
        existing.conversationId,
        opts.at ?? new Date(),
        false
      );
    }
    return true;
  } catch (err) {
    if (opts.inTransaction) {
      throw err;
    }
    log.warn({ err }, "inbox: atualização da falha outbound falhou");
    return true;
  }
}

type OutboundRecordOptions = RecordBase & {
  /** Id local pré-atribuído, quando fornecido pelo chamador. */
  businessMessageId?: string | null;
  conversationId?: string | null;
  createdById?: string | null;
  deliveryStatus?: string;
  handledBy: string;
  /** The caller owns the transaction and must see write errors. */
  inTransaction?: boolean;
};

interface ExistingOutboundFailureOptions {
  businessMessageId: string;
  waErrorCategory?: string | null;
  waErrorCode?: number | null;
  waErrorFbtraceId?: string | null;
  waErrorRetryable?: boolean | null;
  waErrorSubcode?: number | null;
}

/** Atualiza apenas uma mensagem outbound já existente com os metadados de
 * uma falha terminal. Não cria conversas/mensagens, não escreve corpo nem
 * procura destinatários; null nos metadados significa "preservar o que lá está".
 * Mensagens já SENT não são feitas regressar a FAILED. */
export async function updateExistingOutboundFailure(
  prisma: DbClient,
  opts: ExistingOutboundFailureOptions
): Promise<number> {
  const result = await prisma.businessMessage.updateMany({
    data: {
      deliveryStatus: "FAILED",
      waErrorCategory: opts.waErrorCategory ?? undefined,
      waErrorCode: opts.waErrorCode ?? undefined,
      waErrorFbtraceId: opts.waErrorFbtraceId ?? undefined,
      waErrorRetryable: opts.waErrorRetryable ?? undefined,
      waErrorSubcode: opts.waErrorSubcode ?? undefined,
    },
    where: {
      deliveryStatus: { not: "SENT" },
      direction: "OUTBOUND",
      id: opts.businessMessageId,
    },
  });
  return result.count;
}

/** Procura a conversa existente para este destinatário no momento da falha
 * terminal — o resultado é congelado no outbox (failureConversationId) para
 * que a liquidação adiada nunca rederive a identidade a partir do telefone
 * ou da configuração atual (#330). Não cria nada. */
export async function findConversationIdForOutboundFailure(
  prisma: DbClient,
  channel: string,
  phone: string
): Promise<string | null> {
  const countryCode = await shopCountryCode(prisma);
  const key = inboxConversationKey(channel, phone, countryCode);
  const conv = await prisma.inboxConversation.findUnique({
    select: { id: true },
    where: { conversationKey: key },
  });
  return conv?.id ?? null;
}

export type DeferredOutboundFailureResult =
  | "already-recorded"
  | "inserted"
  | "missing-conversation";

/** Liquidação adiada de uma recusa terminal (#335): insere a mensagem de
 * falha APENAS numa conversa que ainda existe (identificada pelo id
 * congelado no momento da falha — nunca cria conversas nem rederiva a
 * identidade). Idempotente: se a mensagem já existir (por id ou por
 * externalId) não duplica. O corpo é o texto original congelado; a data é a
 * da falha, não a da liquidação, para não estender a retenção da conversa
 * para lá do que a gravação inicial teria estendido (#333). */
export async function recordDeferredOutboundFailure(
  prisma: DbClient,
  opts: {
    at: Date;
    businessMessageId: string;
    channel: string;
    conversationId: string;
    externalId: string;
    text: string;
    waErrorCategory?: string | null;
    waErrorCode?: number | null;
    waErrorFbtraceId?: string | null;
    waErrorRetryable?: boolean | null;
    waErrorSubcode?: number | null;
  }
): Promise<DeferredOutboundFailureResult> {
  const conv = await prisma.inboxConversation.findUnique({
    select: {
      conversationKey: true,
      customerId: true,
      id: true,
      phone: true,
    },
    where: { id: opts.conversationId },
  });
  if (!conv) {
    return "missing-conversation";
  }
  const existing = await prisma.businessMessage.findFirst({
    select: { id: true },
    where: {
      channel: opts.channel,
      OR: [{ externalId: opts.externalId }, { id: opts.businessMessageId }],
    },
  });
  if (existing) {
    return "already-recorded";
  }
  await prisma.$transaction(async (tx) => {
    await tx.businessMessage.create({
      data: {
        body: opts.text,
        channel: opts.channel,
        conversationId: conv.id,
        conversationKey: conv.conversationKey,
        correspondent: conv.phone,
        customerId: conv.customerId,
        deliveryStatus: "FAILED",
        direction: "OUTBOUND",
        externalId: opts.externalId,
        handledBy: "SYSTEM",
        id: opts.businessMessageId,
        receivedAt: opts.at,
        subject: subjectFor(opts.channel),
        waErrorCategory: opts.waErrorCategory ?? null,
        waErrorCode: opts.waErrorCode ?? null,
        waErrorFbtraceId: opts.waErrorFbtraceId ?? null,
        waErrorRetryable: opts.waErrorRetryable ?? null,
        waErrorSubcode: opts.waErrorSubcode ?? null,
      },
    });
    await touchConversationForOutbound(tx, conv.id, opts.at, false);
  });
  return "inserted";
}

async function reconcileExistingOutbound(
  prisma: DbClient,
  log: InboxLogger,
  opts: OutboundRecordOptions
): Promise<RecordedMessage | null> {
  if (!opts.externalId) {
    return null;
  }
  const existing = await prisma.businessMessage.findFirst({
    where: { channel: opts.channel, externalId: opts.externalId },
    select: { deliveryStatus: true, id: true, conversationId: true },
  });
  if (!existing?.conversationId) {
    return null;
  }
  if (!(await refreshFailedOutbound(prisma, log, existing, opts))) {
    const settled = await markFailedOutboundSent(prisma, log, existing, opts);
    if (!settled) {
      return null;
    }
  }
  return {
    conversationId: existing.conversationId,
    created: false,
    messageId: existing.id,
  };
}

/**
 * Grava uma mensagem outbound (bot, staff ou sistema/notificações) na
 * conversa. deliveryStatus: SENT | FAILED | PENDING.
 */
export async function recordOutboundMessage(
  prisma: DbClient,
  log: InboxLogger,
  opts: OutboundRecordOptions
): Promise<RecordedMessage | null> {
  const at = opts.at ?? new Date();
  // Com conversationId conhecido (rascunho aprovado, reply staff) usa-se
  // a key/phone JÁ guardados — renormalizar o phone guardado (dígitos
  // internacionais sem "+") podia voltar a meter o indicativo da loja e
  // arquivar a resposta noutra conversa (ex.: "3547712345" numa loja US
  // → "13547712345"). A conversa certa é a que o staff abriu.
  let intlPhone: string;
  let key: string;
  const conv = opts.conversationId
    ? await prisma.inboxConversation.findUnique({
        select: { conversationKey: true, phone: true },
        where: { id: opts.conversationId },
      })
    : null;
  if (conv) {
    intlPhone = conv.phone;
    key = conv.conversationKey;
  } else {
    const countryCode = await shopCountryCode(prisma);
    intlPhone = internationalPhoneDigits(opts.phone, countryCode);
    key = inboxConversationKey(opts.channel, opts.phone, countryCode);
  }
  const existing = await reconcileExistingOutbound(prisma, log, opts);
  if (existing) {
    return existing;
  }
  const customerId =
    opts.customerId ?? (await matchCustomer(prisma, opts.phone));
  const customerFacing =
    (opts.direction ?? "OUTBOUND") !== "NOTE" &&
    opts.deliveryStatus !== "FAILED";
  const write = async (tx: DbClient): Promise<RecordedMessage> => {
    const conv = await tx.inboxConversation.upsert({
      create: {
        channel: opts.channel,
        conversationKey: key,
        customerId,
        lastMessageAt: at,
        ...(customerFacing ? { lastOutboundAt: at } : {}),
        phone: intlPhone,
      },
      update: {
        ...(customerId ? { customerId } : {}),
        lastMessageAt: at,
        ...(customerFacing ? { lastOutboundAt: at } : {}),
        phone: intlPhone,
      },
      where: { conversationKey: key },
    });
    const msg = await tx.businessMessage.create({
      data: {
        ...(opts.businessMessageId ? { id: opts.businessMessageId } : {}),
        body: opts.text,
        channel: opts.channel,
        conversationId: conv.id,
        conversationKey: key,
        correspondent: intlPhone,
        createdById: opts.createdById ?? null,
        customerId,
        deliveryStatus: opts.deliveryStatus ?? "SENT",
        direction: opts.direction ?? "OUTBOUND",
        externalId: opts.externalId ?? null,
        handledBy: opts.handledBy,
        subject: subjectFor(opts.channel),
        waMessageId: opts.waMessageId ?? null,
        waErrorCategory: opts.waErrorCategory ?? null,
        waErrorCode: opts.waErrorCode ?? null,
        waErrorFbtraceId: opts.waErrorFbtraceId ?? null,
        waErrorRetryable: opts.waErrorRetryable ?? null,
        waErrorSubcode: opts.waErrorSubcode ?? null,
      },
    });
    return { conversationId: conv.id, created: true, messageId: msg.id };
  };
  // With a caller-owned transaction, a failed write must abort that transaction.
  if (opts.inTransaction) {
    return await write(prisma);
  }
  try {
    return await prisma.$transaction(write);
  } catch (err) {
    const existing = await reconcileExistingOutbound(prisma, log, opts);
    if (existing) {
      return existing;
    }
    log.warn({ err }, "inbox: recordOutbound falhou");
    return null;
  }
}

export interface WhatsAppDeliveryStatusUpdate {
  createdAt?: string | null;
  errorCategory?: string | null;
  errorCode?: number | null;
  errorRetryable?: boolean | null;
  errorSubcode?: number | null;
  fbtraceId?: string | null;
  status: string;
  statusAt?: string | null;
  waMessageId: string;
}

const WA_DELIVERY_RANK: Record<string, number> = {
  SENT: 1,
  DELIVERED: 2,
  READ: 3,
  FAILED: 4,
};
const UNMATCHED_STATUS_RETRY_WINDOW_MS = 5 * 60 * 1000;
const unmatchedStatusFirstSeen = new Map<string, number>();

function isRecentUnmatchedStatus(
  update: WhatsAppDeliveryStatusUpdate
): boolean {
  const occurredAt = Date.parse(update.createdAt ?? update.statusAt ?? "");
  if (Number.isFinite(occurredAt)) {
    return Date.now() - occurredAt < UNMATCHED_STATUS_RETRY_WINDOW_MS;
  }
  // Sem timestamp do produtor não há prova de idade. A primeira observação
  // local passa a ser o limite — caso contrário um estado permanentemente
  // sem correspondência nunca era consumido.
  const firstSeen =
    unmatchedStatusFirstSeen.get(update.waMessageId) ?? Date.now();
  unmatchedStatusFirstSeen.set(update.waMessageId, firstSeen);
  return Date.now() - firstSeen < UNMATCHED_STATUS_RETRY_WINDOW_MS;
}

function waStatusErrorData(
  failed: boolean,
  update: WhatsAppDeliveryStatusUpdate
) {
  if (!failed) {
    return {
      waErrorCategory: null,
      waErrorCode: null,
      waErrorFbtraceId: null,
      waErrorRetryable: null,
      waErrorSubcode: null,
    };
  }
  return {
    waErrorCategory: update.errorCategory ?? "unknown",
    waErrorCode: update.errorCode ?? null,
    waErrorFbtraceId: update.fbtraceId ?? null,
    waErrorRetryable: update.errorRetryable ?? null,
    waErrorSubcode: update.errorSubcode ?? null,
  };
}

async function reconcileConversationOutboundAfterFailure(
  prisma: DbClient,
  conversationId: string | null,
  failedMessageAt: Date
): Promise<void> {
  if (!conversationId) {
    return;
  }
  const lastSuccessful = await prisma.businessMessage.findFirst({
    orderBy: { receivedAt: "desc" },
    select: { receivedAt: true },
    where: {
      conversationId,
      deliveryStatus: "SENT",
      direction: "OUTBOUND",
      OR: [
        { waDeliveryStatus: { equals: null } },
        { waDeliveryStatus: { not: "FAILED" } },
      ],
    },
  });
  await prisma.inboxConversation.updateMany({
    data: { lastOutboundAt: lastSuccessful?.receivedAt ?? null },
    where: {
      id: conversationId,
      OR: [
        { lastOutboundAt: { equals: null } },
        // Uma resposta mais recente que este envio falhado nunca pode ser
        // substituída por uma reconciliação que ainda não a tinha lido.
        { lastOutboundAt: { lte: failedMessageAt } },
      ],
    },
  });
}

/** Aplica um callback de estado do WhatsApp oficial à mensagem ligada pelo
 *  wamid. Estados fora de ordem nunca fazem o valor andar para trás
 *  (`delivered` depois de `read` é ignorado). Devolve false em falha de
 *  infraestrutura ou numa corrida recente de wamid ainda não gravado — a
 *  fila Cloud pode então reentregar o estado. */
export async function applyWhatsAppDeliveryStatus(
  prisma: DbClient,
  log: InboxLogger,
  update: WhatsAppDeliveryStatusUpdate
): Promise<boolean> {
  if (
    typeof update.status !== "string" ||
    typeof update.waMessageId !== "string"
  ) {
    // Payload incompatível não é recuperável por retry — consome sem
    // bloquear a fila nem atrasar PARAR/STOP.
    return true;
  }
  const status = update.status.toUpperCase();
  const nextRank = WA_DELIVERY_RANK[status];
  if (!nextRank) {
    return true;
  }
  try {
    const message = await prisma.businessMessage.findUnique({
      select: {
        conversationId: true,
        id: true,
        receivedAt: true,
        waDeliveryStatus: true,
      },
      where: { waMessageId: update.waMessageId },
    });
    if (!message) {
      if (isRecentUnmatchedStatus(update)) {
        // O envio pode já ter sido aceite pela Cloud mas ainda não ter
        // gravado o wamid local. Sem retenção curta este estado final
        // perdia-se; ao fim da janela assume-se envio legado e consome.
        return false;
      }
      unmatchedStatusFirstSeen.delete(update.waMessageId);
      log.warn(
        { waMessageIdSuffix: update.waMessageId.slice(-6) },
        "inbox: estado WhatsApp sem mensagem local"
      );
      return true;
    }
    unmatchedStatusFirstSeen.delete(update.waMessageId);
    const currentRank = WA_DELIVERY_RANK[message.waDeliveryStatus ?? ""] ?? 0;
    if (currentRank >= nextRank) {
      if (status === "FAILED" && message.waDeliveryStatus === "FAILED") {
        // Se uma tentativa anterior gravou FAILED mas falhou a meio da
        // reconciliação, esta reentrega completa-a antes de consumir o estado.
        await reconcileConversationOutboundAfterFailure(
          prisma,
          message.conversationId,
          message.receivedAt
        );
      }
      return true;
    }
    const parsedAt = update.statusAt ? Date.parse(update.statusAt) : Number.NaN;
    const failed = status === "FAILED";
    await prisma.businessMessage.update({
      data: {
        waDeliveryAt: Number.isFinite(parsedAt)
          ? new Date(parsedAt)
          : new Date(),
        waDeliveryStatus: status,
        ...waStatusErrorData(failed, update),
      },
      where: { id: message.id },
    });
    if (failed) {
      await reconcileConversationOutboundAfterFailure(
        prisma,
        message.conversationId,
        message.receivedAt
      );
    }
    return true;
  } catch (err) {
    log.warn({ err }, "inbox: estado WhatsApp falhou");
    return false;
  }
}

/** Marca a conversa como escalada para humano (pedido de ajuda, IA sem resposta). */
export async function escalateConversation(
  prisma: DbClient,
  conversationId: string,
  handoffSummary?: string
): Promise<void> {
  await prisma.inboxConversation.update({
    data: {
      escalatedAt: new Date(),
      ...(handoffSummary === undefined ? {} : { handoffSummary }),
      status: INBOX_STATUS_OPEN,
    },
    where: { id: conversationId },
  });
}

/** Zera não-lidas e marca readAt nas mensagens inbound por ler. */
export async function markConversationRead(
  prisma: DbClient,
  conversationId: string
): Promise<void> {
  const now = new Date();
  await prisma.$transaction([
    prisma.inboxConversation.update({
      data: { unreadCount: 0 },
      where: { id: conversationId },
    }),
    prisma.businessMessage.updateMany({
      data: { readAt: now },
      where: {
        conversationId,
        direction: "INBOUND",
        readAt: null,
      },
    }),
  ]);
}

export function redactHistoryLinks(text: string): string {
  return text.replace(/https?:\/\/\S+|www\.\S+/gi, "[link]");
}

/**
 * Últimas mensagens da conversa para o contexto da IA (§G.4): o bot
 * deixa de transportar histórico na request e lê a conversa persistida.
 * inbound → "user", outbound → "assistant".
 */
export async function getConversationHistory(
  prisma: DbClient,
  conversationId: string,
  limit = 6,
  excludeMessageId?: string | string[]
): Promise<{ role: "assistant" | "user"; content: string }[]> {
  let excludeIds: string[] = [];
  if (Array.isArray(excludeMessageId)) {
    excludeIds = excludeMessageId;
  } else if (excludeMessageId) {
    excludeIds = [excludeMessageId];
  }
  const rows = await prisma.businessMessage.findMany({
    orderBy: { receivedAt: "desc" },
    select: { body: true, direction: true },
    take: limit,
    where: {
      conversationId,
      // Só mensagens que existiram mesmo na conversa com o cliente:
      // notas internas da equipa (direction NOTE — ex.: o registo de
      // decisão de orçamento do AT2b) ficam na inbox para a equipa mas
      // NUNCA saem para o fornecedor de IA como contexto.
      direction: { in: ["INBOUND", "OUTBOUND"] },
      ...(excludeIds.length > 0 ? { id: { notIn: excludeIds } } : {}),
    },
  });
  return rows.reverse().map((r) => ({
    // URLs (links de assinatura, portal) nunca vão para o fornecedor de
    // IA — o histórico é contexto de conversa, não um arquivo de links.
    content: redactHistoryLinks(r.body),
    role: (r.direction === "INBOUND" ? "user" : "assistant") as
      | "assistant"
      | "user",
  }));
}

/** Retenção dos recibos operacionais do bot: não guardam texto nem
 *  telefone, mas envelhecem com a mesma cadência da inbox para a tabela
 *  não crescer para sempre. */
export async function cleanupBotInboundReceipts(
  prisma: DbClient,
  log: InboxLogger
): Promise<number> {
  const settings = await prisma.shopSettings.findUnique({
    select: { inboxRetentionDays: true },
    where: { id: "default" },
  });
  const days = settings?.inboxRetentionDays ?? 365;
  const cutoff = new Date(Date.now() - days * 24 * 3600 * 1000);
  const removed = await prisma.botInboundReceipt.deleteMany({
    where: { createdAt: { lt: cutoff } },
  });
  // Nas sequências concluídas, o telefone, a chave e o eventual texto
  // arquivado para reconciliação envelhecem com a retenção da inbox.
  const removedSequences = await prisma.botAiReplySequence.deleteMany({
    where: {
      processedAt: { lt: cutoff },
      status: { in: ["DONE", "FAILED", "UNCERTAIN"] },
    },
  });
  if (removedSequences.count > 0) {
    log.info(
      { days, removed: removedSequences.count },
      "bot: retenção de sequências da IA aplicada"
    );
  }
  if (removed.count > 0) {
    log.info(
      { days, removed: removed.count },
      "bot: retenção de recibos aplicada"
    );
  }
  return removed.count;
}

/**
 * Retenção configurável (§G.1): apaga conversas fechadas/velhas cujo
 * lastMessageAt excede inboxRetentionDays. Mensagens ligadas por
 * conversationId ficam órfãs (SetNull) — o documento manual preserva-se;
 * só as mensagens com conversationKey (as da inbox) são apagadas, já que
 * são dados de trânsito, não registos comerciais.
 */
export async function cleanupInboxRetention(
  prisma: DbClient,
  log: InboxLogger
): Promise<number> {
  const settings = await prisma.shopSettings.findUnique({
    select: { inboxRetentionDays: true },
    where: { id: "default" },
  });
  const days = settings?.inboxRetentionDays ?? 365;
  const cutoff = new Date(Date.now() - days * 24 * 3600 * 1000);
  // Uma só transação: SELECT FOR UPDATE (ordenado por id — ordem
  // determinista, mesma ordem em que as escritas tocam a conversa pelo
  // upsert) seguido do delete. Fora da tx uma mensagem nova podia entrar
  // entre a seleção e o delete e ficar órfã/ser apagada a meio.
  const removed = await prisma.$transaction(async (tx) => {
    const stale = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "inbox_conversations"
      WHERE "lastMessageAt" < ${cutoff}
      ORDER BY "id"
      FOR UPDATE`;
    if (stale.length === 0) {
      return 0;
    }
    const ids = stale.map((s) => s.id);
    // Filhos primeiro — mesma ordem de lock das escritas (mensagem
    // referencia a conversa), evita deadlock com o record*.
    await tx.businessMessage.deleteMany({
      where: { conversationId: { in: ids } },
    });
    await tx.inboxConversation.deleteMany({ where: { id: { in: ids } } });
    return stale.length;
  });
  if (removed > 0) {
    log.info({ days, removed }, "inbox: retenção aplicada");
  }
  return removed;
}
