import { createHash, randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@generated/client";
import {
  inboxConversationKey,
  internationalPhoneDigits,
  legacyInboxConversationKey,
} from "@shared/utils/phone.js";

/** Teto total da espera — uma sequência nunca fica mais de 60 s aberta. */
export const BOT_AI_SEQUENCE_MAX_WAIT_MS = 60_000;
const STALE_PROCESSING_MS = 120_000;

export interface BotAiReplyRoute {
  account: string;
  transport: string;
}

/** Fingerprint estável da conta de envio — compara identidade sem guardar
 *  URL/host internos nem ids do provider em claro na fila. */
export function botAiReplyAccountKey(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex");
}

/** Fingerprint da pairing Cloud que classificou a sequência. Não usa o
 *  token — endpoint+shopId identificam a loja sem persistir segredos. */
export function botAiCloudPairingAccount(
  apiUrl: string,
  shopId: string
): string {
  return botAiReplyAccountKey("ai_cloud", apiUrl, shopId);
}

function botAiLegacySequenceConversationKey(
  conversationKey: string,
  route?: BotAiReplyRoute
): string {
  const routeKey = botAiReplyAccountKey(
    route?.transport ?? "none",
    route?.account ?? ""
  );
  return `${conversationKey}#bot-ai-route:${routeKey}`;
}

/** Uma sequência é por conversa, rota de receção E pairing Cloud que
 *  classificou o texto. O sufixo é só um fingerprint estável — não contém
 *  URL/host internos, ids do provider nem segredos em claro na fila. */
export function botAiSequenceConversationKey(
  conversationKey: string,
  route?: BotAiReplyRoute,
  aiCloudAccount?: string | null
): string {
  const routeKey = botAiReplyAccountKey(
    route?.transport ?? "none",
    route?.account ?? "",
    aiCloudAccount ?? ""
  );
  return `${conversationKey}#bot-ai-route:${routeKey}`;
}

/** PARAR/STOP é uma revogação transversal de contacto automático: cancela
 *  a fila do mesmo número em todos os canais do bot, não só na rota por
 *  onde a última mensagem chegou. */
function cancellationConversationKeys(
  _channel: string,
  phone: string,
  countryCode: string
): string[] {
  return [
    ...new Set(
      ["evolution", "sms", "whatsapp"].flatMap((channel) => {
        const current = inboxConversationKey(channel, phone, countryCode);
        const legacy = legacyInboxConversationKey(channel, phone, countryCode);
        return current === legacy ? [current] : [current, legacy];
      })
    ),
  ];
}

function botAiConversationKeysWhere(conversationKeys: string[]) {
  return {
    OR: conversationKeys.flatMap((conversationKey) => [
      { conversationKey },
      { inboxConversationKey: conversationKey },
    ]),
  };
}

async function findLegacySequenceForRoute(
  tx: Prisma.TransactionClient,
  input: BotAiSequenceEnqueueInput,
  baseConversationKey: string
) {
  const legacyRouteKey = botAiLegacySequenceConversationKey(
    baseConversationKey,
    input.replyRoute
  );
  const legacy = await tx.botAiReplySequence.findFirst({
    where: {
      conversationKey: { in: [baseConversationKey, legacyRouteKey] },
      status: { in: ["PENDING", "PROCESSING"] },
    },
  });
  if (!legacy) {
    return null;
  }
  const sameTransportRoute =
    botAiLegacySequenceConversationKey(baseConversationKey, {
      account: legacy.replyAccount ?? "",
      transport: legacy.replyTransport ?? "none",
    }) === legacyRouteKey;
  const sameAiPairing =
    (legacy.aiCloudAccount ?? null) === (input.aiCloudAccount ?? null);
  return sameTransportRoute && sameAiPairing ? legacy : null;
}

async function currentConversationCancelVersion(
  tx: Prisma.TransactionClient,
  input: BotAiSequenceEnqueueInput
): Promise<number> {
  const rows = await tx.botAiReplySequence.findMany({
    where: botAiConversationKeysWhere(
      cancellationConversationKeys(
        input.channel,
        input.phone,
        input.countryCode ?? "PT"
      )
    ),
    select: { cancelVersion: true },
  });
  return rows.reduce((max, row) => Math.max(max, row.cancelVersion), 0);
}

export interface BotAiSequenceEnqueueInput {
  aiCloudAccount?: string | null;
  cancelVersion: number;
  channel: string;
  countryCode?: string;
  debounceSeconds: number;
  externalId: string;
  inboxMessageId?: string;
  messageCreatedAt: Date;
  now?: Date;
  phone: string;
  replyRoute?: BotAiReplyRoute;
  text: string;
}

export async function readCancellationVersion(
  prisma: PrismaClient,
  channel: string,
  phone: string,
  countryCode: string
): Promise<number> {
  const conversationKeys = cancellationConversationKeys(
    channel,
    phone,
    countryCode
  );
  const rows = await prisma.botAiReplySequence.findMany({
    where: botAiConversationKeysWhere(conversationKeys),
    select: { cancelVersion: true },
  });
  return rows.reduce((max, row) => Math.max(max, row.cancelVersion), 0);
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "P2002"
  );
}

function replyRouteCreateColumns(route?: BotAiReplyRoute) {
  return {
    replyAccount: route?.account ?? null,
    replyTransport: route?.transport ?? null,
  };
}

function replyRouteUpdateColumns(route?: BotAiReplyRoute) {
  if (!route) {
    return {};
  }
  return {
    replyAccount: route.account,
    replyTransport: route.transport,
  };
}

function dueAtFor(
  now: Date,
  debounceSeconds: number,
  maxWaitUntil: Date
): Date {
  return new Date(
    Math.min(now.getTime() + debounceSeconds * 1000, maxWaitUntil.getTime())
  );
}

/**
 * Junta uma mensagem à sequência pendente da conversa. A unicidade por
 * (canal, externalId) torna a reentrega do transporte inócua; a geração
 * invalida um processamento que esteja a decorrer quando chega texto novo.
 */
function supersededAiSlotState(sequence: {
  aiReplySlotClaimedAt: Date | null;
  generation: number;
  pendingAiReplySlotClaimedAt: Date | null;
  pendingAiReplySlotGeneration: number | null;
}): {
  aiReplySlotClaimedAt: Date | null;
  pendingAiReplySlotClaimedAt: Date | null;
  pendingAiReplySlotGeneration: number | null;
} {
  if (sequence.aiReplySlotClaimedAt != null) {
    return {
      aiReplySlotClaimedAt: null,
      pendingAiReplySlotClaimedAt: sequence.aiReplySlotClaimedAt,
      pendingAiReplySlotGeneration: sequence.generation,
    };
  }
  return {
    aiReplySlotClaimedAt: null,
    pendingAiReplySlotClaimedAt: sequence.pendingAiReplySlotClaimedAt,
    pendingAiReplySlotGeneration: sequence.pendingAiReplySlotGeneration,
  };
}

async function sequenceRefreshRouteData(
  tx: Prisma.TransactionClient,
  sequence: NonNullable<
    Awaited<
      ReturnType<Prisma.TransactionClient["botAiReplySequence"]["findUnique"]>
    >
  >,
  input: BotAiSequenceEnqueueInput,
  active: boolean
): Promise<Record<string, unknown>> {
  const supersededReceipt = await tx.botInboundReceipt.findUnique({
    select: { replySubmittedAt: true },
    where: {
      channel_externalId: {
        channel: input.channel,
        externalId: `bot-ai-sequence:${sequence.id}:${sequence.generation}`,
      },
    },
  });
  // Sem submissão da geração anterior o transporte ainda não foi chamado:
  // a reserva AT2 passa para a geração substituta. A marcação de submissão
  // é escrita com o lock da sequência, por isso esta leitura é linearizável;
  // uma submissão registada é entrega incerta/aceite e consome a reserva.
  const transferSlot = supersededReceipt?.replySubmittedAt == null;
  return {
    ...(transferSlot
      ? {
          aiReplySlotClaimedAt: sequence.aiReplySlotClaimedAt,
          pendingAiReplySlotClaimedAt: null,
          pendingAiReplySlotGeneration: null,
        }
      : supersededAiSlotState(sequence)),
    ...(active ? {} : { aiCloudAccount: input.aiCloudAccount ?? null }),
  };
}

async function enqueueInTransaction(
  tx: Prisma.TransactionClient,
  input: BotAiSequenceEnqueueInput,
  now: Date,
  phone: string,
  baseConversationKey: string,
  sequenceConversationKey: string
): Promise<"duplicate" | "enqueued"> {
  const key = { channel: input.channel, externalId: input.externalId };
  // Also serializes creation of a parent that does not exist yet.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${baseConversationKey}, 0))`;
  const receipt = await tx.botInboundReceipt.findUnique({
    where: { channel_externalId: key },
    select: { replyDoneAt: true },
  });
  if (receipt?.replyDoneAt) {
    return "duplicate";
  }
  const done = { replyDoneAt: now, silentReply: true };
  await tx.botInboundReceipt.upsert({
    where: { channel_externalId: key },
    create: { ...key, ...done },
    update: done,
  });

  const existing = await tx.botAiReplySequenceMessage.findUnique({
    select: { id: true },
    where: {
      channel_externalId: {
        channel: input.channel,
        externalId: input.externalId,
      },
    },
  });
  if (existing) {
    return "duplicate";
  }

  const conversationCancelVersion = await currentConversationCancelVersion(
    tx,
    input
  );
  if (input.cancelVersion !== conversationCancelVersion) {
    return "duplicate";
  }

  let sequence = await tx.botAiReplySequence.findUnique({
    where: { conversationKey: sequenceConversationKey },
  });
  sequence ??= await findLegacySequenceForRoute(tx, input, baseConversationKey);
  if (sequence) {
    // Serializa writers concorrentes da mesma conversa antes de reler.
    await tx.$executeRaw`SELECT "id" FROM "bot_ai_reply_sequences" WHERE "id" = ${sequence.id} FOR UPDATE`;
    sequence = await tx.botAiReplySequence.findUniqueOrThrow({
      where: { id: sequence.id },
    });
  }

  const active =
    sequence?.status === "PENDING" || sequence?.status === "PROCESSING";
  const firstMessageAt =
    active && sequence ? sequence.firstMessageAt : input.messageCreatedAt;
  const maxWaitUntil =
    active && sequence
      ? sequence.maxWaitUntil
      : new Date(
          input.messageCreatedAt.getTime() + BOT_AI_SEQUENCE_MAX_WAIT_MS
        );
  const dueAt = dueAtFor(now, input.debounceSeconds, maxWaitUntil);

  if (sequence) {
    sequence = await tx.botAiReplySequence.update({
      data: {
        ...(await sequenceRefreshRouteData(tx, sequence, input, active)),
        attemptCount: 0,
        conversationKey: sequenceConversationKey,
        reservedGeneration: null,
        reservedReply: null,
        ...replyRouteUpdateColumns(input.replyRoute),
        dueAt,
        firstMessageAt,
        generation: { increment: 1 },
        lastMessageAt: input.messageCreatedAt,
        maxWaitUntil,
        phone,
        processedAt: null,
        processingStartedAt:
          sequence.status === "PROCESSING"
            ? sequence.processingStartedAt
            : null,
        status: sequence.status === "PROCESSING" ? "PROCESSING" : "PENDING",
      },
      where: { id: sequence.id },
    });
  } else {
    sequence = await tx.botAiReplySequence.create({
      data: {
        aiCloudAccount: input.aiCloudAccount ?? null,
        cancelVersion: conversationCancelVersion,
        channel: input.channel,
        conversationKey: sequenceConversationKey,
        inboxConversationKey: baseConversationKey,
        dueAt,
        firstMessageAt,
        lastMessageAt: input.messageCreatedAt,
        maxWaitUntil,
        phone,
        ...replyRouteCreateColumns(input.replyRoute),
        status: "PENDING",
      },
    });
  }

  await tx.botAiReplySequenceMessage.create({
    data: {
      channel: input.channel,
      externalId: input.externalId,
      inboxMessageId: input.inboxMessageId,
      messageCreatedAt: input.messageCreatedAt,
      senderPhone: input.phone,
      sequenceGeneration: sequence.generation,
      sequenceId: sequence.id,
      text: input.text,
    },
  });
  return "enqueued";
}

/**
 * Junta uma mensagem à sequência pendente da conversa. A unicidade por
 * (canal, externalId) torna a reentrega do transporte inócua; a geração
 * invalida um processamento que esteja a decorrer quando chega texto novo.
 */
export async function enqueueBotAiSequenceMessage(
  prisma: PrismaClient,
  input: BotAiSequenceEnqueueInput
): Promise<"duplicate" | "enqueued"> {
  const now = input.now ?? new Date();
  const phone = internationalPhoneDigits(
    input.phone,
    input.countryCode ?? "PT"
  );
  const baseConversationKey = inboxConversationKey(
    input.channel,
    input.phone,
    input.countryCode ?? "PT"
  );
  const sequenceConversationKey = botAiSequenceConversationKey(
    baseConversationKey,
    input.replyRoute,
    input.aiCloudAccount
  );

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await prisma.$transaction((tx) =>
        enqueueInTransaction(
          tx,
          input,
          now,
          phone,
          baseConversationKey,
          sequenceConversationKey
        )
      );
    } catch (error) {
      if (attempt === 0 && isUniqueViolation(error)) {
        continue;
      }
      throw error;
    }
  }
  return "duplicate";
}

export interface CancelBotAiSequenceInput {
  channel: string;
  countryCode?: string;
  externalId?: string;
  phone: string;
}

/** Cancela a espera dentro de uma transação chamadora. Usado pelo opt-out
 *  legal para commitar revogação e cancelamento como uma só unidade. */
export async function cancelBotAiSequenceInTransaction(
  tx: Prisma.TransactionClient,
  input: CancelBotAiSequenceInput,
  now = new Date()
): Promise<void> {
  const countryCode = input.countryCode ?? "PT";
  const conversationKeys = cancellationConversationKeys(
    input.channel,
    input.phone,
    countryCode
  ).sort();
  const phone = internationalPhoneDigits(input.phone, countryCode);
  for (const conversationKey of conversationKeys) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${conversationKey}, 0))`;
  }
  if (input.externalId) {
    const receiptKey = {
      channel: input.channel,
      externalId: input.externalId,
    };
    const receipt = await tx.botInboundReceipt.findUnique({
      select: { sequenceCancelledAt: true },
      where: { channel_externalId: receiptKey },
    });
    if (receipt?.sequenceCancelledAt) {
      return;
    }
  }
  const sequences = await tx.botAiReplySequence.findMany({
    select: { cancelVersion: true, conversationKey: true, id: true },
    where: botAiConversationKeysWhere(conversationKeys),
  });
  const nextCancelVersion =
    sequences.reduce((max, row) => Math.max(max, row.cancelVersion), 0) + 1;
  const ids = sequences.map((sequence) => sequence.id);
  if (ids.length > 0) {
    await tx.botAiReplySequence.updateMany({
      data: {
        aiReplySlotClaimedAt: null,
        pendingAiReplySlotClaimedAt: null,
        pendingAiReplySlotGeneration: null,
        cancelVersion: nextCancelVersion,
        generation: { increment: 1 },
        claimToken: null,
        reservedGeneration: null,
        reservedReply: null,
        processedAt: now,
        processingStartedAt: null,
        status: "DONE",
      },
      where: { id: { in: ids } },
    });
    await tx.botAiReplySequenceMessage.deleteMany({
      where: { sequenceId: { in: ids } },
    });
  }
  if (ids.length === 0) {
    for (const conversationKey of conversationKeys) {
      // Tumba da conversa: conserva o cancelVersion mesmo antes de existir
      // qualquer grupo de rota. A chave sem sufixo fica reservada a este
      // marcador; sequências reais usam sempre o sufixo da rota.
      await tx.botAiReplySequence.create({
        data: {
          cancelVersion: nextCancelVersion,
          channel: conversationKey.split(":", 1)[0] ?? input.channel,
          conversationKey,
          inboxConversationKey: conversationKey,
          phone,
          firstMessageAt: now,
          lastMessageAt: now,
          dueAt: now,
          maxWaitUntil: now,
          processedAt: now,
          status: "DONE",
        },
      });
    }
  }
  if (input.externalId) {
    const receiptKey = {
      channel: input.channel,
      externalId: input.externalId,
    };
    await tx.botInboundReceipt.upsert({
      create: { ...receiptKey, sequenceCancelledAt: now },
      update: { sequenceCancelledAt: now },
      where: { channel_externalId: receiptKey },
    });
  }
}

/** Cancela a espera (PARAR ou conversa assumida) e invalida processamento em curso. */
export async function cancelBotAiSequence(
  prisma: PrismaClient,
  input: CancelBotAiSequenceInput
): Promise<void> {
  await prisma.$transaction(async (tx) =>
    cancelBotAiSequenceInTransaction(tx, input)
  );
}

export type ClaimedBotAiSequence = NonNullable<
  Awaited<ReturnType<typeof claimDueBotAiSequences>>
>[number];

/** Recolhe sequências vencidas com claim atómico — dois pollers não processam a mesma geração. */
export async function claimDueBotAiSequences(
  prisma: PrismaClient,
  now = new Date(),
  limit = 10
) {
  await prisma.botAiReplySequence.updateMany({
    data: { claimToken: null, processingStartedAt: null, status: "PENDING" },
    where: {
      processingStartedAt: {
        lt: new Date(now.getTime() - STALE_PROCESSING_MS),
      },
      status: "PROCESSING",
    },
  });

  const rows = await prisma.botAiReplySequence.findMany({
    include: {
      messages: {
        orderBy: [
          { messageCreatedAt: "asc" },
          { createdAt: "asc" },
          { id: "asc" },
        ],
      },
    },
    orderBy: { dueAt: "asc" },
    take: limit,
    where: { dueAt: { lte: now }, status: "PENDING" },
  });

  const claimed: ((typeof rows)[number] & {
    claimToken: string;
    processingStartedAt: Date;
  })[] = [];
  for (const row of rows) {
    const claimToken = randomUUID();
    const processingStartedAt = new Date();
    const result = await prisma.botAiReplySequence.updateMany({
      data: {
        attemptCount: { increment: 1 },
        claimToken,
        processingStartedAt,
        status: "PROCESSING",
      },
      where: {
        generation: row.generation,
        attemptCount: row.attemptCount,
        dueAt: row.dueAt,
        id: row.id,
        status: "PENDING",
      },
    });
    if (result.count === 1) {
      claimed.push({
        ...row,
        claimToken,
        processingStartedAt,
        status: "PROCESSING",
        attemptCount: row.attemptCount + 1,
      });
    }
  }
  return claimed;
}

/**
 * Fecha uma sequência enviada. Se chegou texto novo durante o processamento,
 * remove só as mensagens já respondidas e reabre a espera com as restantes.
 */
export async function finishBotAiSequenceSuccess(
  prisma: PrismaClient,
  input: {
    claimToken: string;
    generation: number;
    failed?: boolean;
    now?: Date;
    processedMessageIds: string[];
    sequenceId: string;
  }
): Promise<void> {
  const now = input.now ?? new Date();
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT "id" FROM "bot_ai_reply_sequences" WHERE "id" = ${input.sequenceId} FOR UPDATE`;
    const fresh = await tx.botAiReplySequence.findUnique({
      select: { id: true, status: true, generation: true, claimToken: true },
      where: { id: input.sequenceId },
    });
    if (
      !fresh ||
      fresh.status !== "PROCESSING" ||
      fresh.claimToken !== input.claimToken
    ) {
      return;
    }

    if (fresh.generation !== input.generation) {
      if (!input.failed) {
        await tx.botAiReplySequenceMessage.deleteMany({
          where: {
            id: { in: input.processedMessageIds },
            sequenceId: fresh.id,
          },
        });
      }
      await tx.botAiReplySequence.update({
        data: {
          claimToken: null,
          processingStartedAt: null,
          status: "PENDING",
        },
        where: { id: fresh.id },
      });
      return;
    }

    await tx.botAiReplySequenceMessage.deleteMany({
      where: {
        OR: [
          { id: { in: input.processedMessageIds } },
          { submittedGeneration: { not: null } },
        ],
        sequenceId: fresh.id,
      },
    });
    const remaining = await tx.botAiReplySequenceMessage.count({
      where: { sequenceId: fresh.id },
    });
    await tx.botAiReplySequence.update({
      data: {
        aiReplySlotClaimedAt: null,
        pendingAiReplySlotClaimedAt: null,
        pendingAiReplySlotGeneration: null,
        reservedGeneration: null,
        reservedReply: null,
        claimToken: null,
        processedAt: remaining === 0 ? now : null,
        processingStartedAt: null,
        status: remaining === 0 ? "DONE" : "PENDING",
      },
      where: { id: fresh.id },
    });
  });
}

/**
 * Esgota o orçamento de retries da geração atual sem a deixar imediatamente
 * elegível outra vez. Todas as mensagens do snapshot reclamado saem da fila —
 * são o trabalho que já falhou vezes suficientes; só mensagens chegadas depois
 * desse snapshot podem continuar, agora com uma geração/orçamento próprios.
 * Sem trabalho novo por cobrir, a sequência fica terminal FAILED para
 * reconciliação/limpeza.
 */
export async function exhaustBotAiSequenceGeneration(
  prisma: PrismaClient,
  input: {
    claimToken: string;
    generation: number;
    now?: Date;
    exhaustedMessageIds: string[];
    sequenceId: string;
  }
): Promise<void> {
  const now = input.now ?? new Date();
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT "id" FROM "bot_ai_reply_sequences" WHERE "id" = ${input.sequenceId} FOR UPDATE`;
    const fresh = await tx.botAiReplySequence.findUnique({
      select: { id: true, status: true, generation: true, claimToken: true },
      where: { id: input.sequenceId },
    });
    if (
      !fresh ||
      fresh.status !== "PROCESSING" ||
      fresh.claimToken !== input.claimToken
    ) {
      return;
    }

    if (fresh.generation !== input.generation) {
      // Texto novo já substituiu esta geração e tem o seu próprio orçamento;
      // apenas larga o claim velho sem apagar cobertura ambígua.
      await tx.botAiReplySequence.update({
        data: {
          claimToken: null,
          processingStartedAt: null,
          status: "PENDING",
        },
        where: { id: fresh.id },
      });
      return;
    }

    const rejectedBeforeRetry = await tx.botAiReplySequenceMessage.findMany({
      select: {
        id: true,
        submissionRejectedAt: true,
        submissionRecoveryAt: true,
      },
      where: {
        sequenceId: fresh.id,
        submissionRejectedAt: { not: null },
        submittedExternalId: null,
        submittedGeneration: null,
      },
    });
    const recoverableRejections = rejectedBeforeRetry.filter(
      (message) => message.submissionRecoveryAt == null
    );
    await tx.botAiReplySequenceMessage.deleteMany({
      where: {
        OR: [
          {
            id: { in: input.exhaustedMessageIds },
            submissionRejectedAt: null,
          },
          {
            id: { in: input.exhaustedMessageIds },
            submissionRecoveryAt: { not: null },
          },
          {
            submissionRejectedAt: null,
            submittedGeneration: { not: null },
          },
        ],
        sequenceId: fresh.id,
      },
    });
    const remaining = await tx.botAiReplySequenceMessage.count({
      where: { sequenceId: fresh.id },
    });
    if (remaining === 0) {
      await tx.botAiReplySequence.update({
        data: {
          aiReplySlotClaimedAt: null,
          pendingAiReplySlotClaimedAt: null,
          pendingAiReplySlotGeneration: null,
          reservedGeneration: null,
          reservedReply: null,
          claimToken: null,
          processedAt: now,
          processingStartedAt: null,
          status: "FAILED",
        },
        where: { id: fresh.id },
      });
      return;
    }

    // Apenas trabalho distinto continua elegível. Não herda o orçamento já
    // gasto: a geração interna nova recomeça em backoff e a resposta é
    // recomposta. A rejeição que justificou esta nova tentativa é consumida
    // na mesma transação em que o orçamento é concedido; uma mensagem só
    // recebe esta recuperação extra uma vez, mesmo que o provider continue
    // a rejeitá-la definitivamente.
    for (const message of recoverableRejections) {
      if (!message.submissionRejectedAt) {
        continue;
      }
      await tx.botAiReplySequenceMessage.updateMany({
        data: {
          submissionRejectedAt: null,
          submissionRecoveryAt: now,
        },
        where: {
          id: message.id,
          sequenceId: fresh.id,
          submissionRejectedAt: message.submissionRejectedAt,
          submissionRecoveryAt: null,
        },
      });
    }
    await tx.botAiReplySequence.update({
      data: {
        attemptCount: 0,
        dueAt: new Date(now.getTime() + 30_000),
        generation: { increment: 1 },
        reservedGeneration: null,
        reservedReply: null,
        claimToken: null,
        processingStartedAt: null,
        status: "PENDING",
      },
      where: { id: fresh.id },
    });
  });
}

/**
 * Fecha uma submissão incerta sem a reenviar. O texto da resposta fica
 * arquivado para reconciliação humana mesmo quando a gravação na inbox falha
 * ou o módulo está desligado; as mensagens transitórias saem como no sucesso.
 */
export async function completeUncertainBotAiSequence(
  prisma: PrismaClient,
  input: {
    claimToken: string;
    generation: number;
    now?: Date;
    processedMessageIds: string[];
    sequenceId: string;
    uncertainReply: string;
  }
): Promise<void> {
  const now = input.now ?? new Date();
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT "id" FROM "bot_ai_reply_sequences" WHERE "id" = ${input.sequenceId} FOR UPDATE`;
    const fresh = await tx.botAiReplySequence.findUnique({
      select: { id: true, status: true, generation: true, claimToken: true },
      where: { id: input.sequenceId },
    });
    if (
      !fresh ||
      fresh.status !== "PROCESSING" ||
      fresh.claimToken !== input.claimToken
    ) {
      return;
    }

    const reconciliation = {
      uncertainReply: input.uncertainReply,
      uncertainReplyAt: now,
    };
    if (fresh.generation !== input.generation) {
      await tx.botAiReplySequenceMessage.deleteMany({
        where: {
          id: { in: input.processedMessageIds },
          sequenceId: fresh.id,
        },
      });
      await tx.botAiReplySequence.update({
        data: {
          ...reconciliation,
          claimToken: null,
          processingStartedAt: null,
          status: "PENDING",
        },
        where: { id: fresh.id },
      });
      return;
    }

    await tx.botAiReplySequenceMessage.deleteMany({
      where: {
        OR: [
          { id: { in: input.processedMessageIds } },
          { submittedGeneration: { not: null } },
        ],
        sequenceId: fresh.id,
      },
    });
    const remaining = await tx.botAiReplySequenceMessage.count({
      where: { sequenceId: fresh.id },
    });
    await tx.botAiReplySequence.update({
      data: {
        ...reconciliation,
        aiReplySlotClaimedAt: null,
        pendingAiReplySlotClaimedAt: null,
        pendingAiReplySlotGeneration: null,
        reservedGeneration: null,
        reservedReply: null,
        claimToken: null,
        processedAt: remaining === 0 ? now : null,
        processingStartedAt: null,
        status: remaining === 0 ? "UNCERTAIN" : "PENDING",
      },
      where: { id: fresh.id },
    });
  });
}

/** Processamento invalidado por texto novo antes do envio: reabre sem apagar nada. */
export async function requeueInterruptedBotAiSequence(
  prisma: PrismaClient,
  sequenceId: string,
  claimToken: string
): Promise<void> {
  await prisma.botAiReplySequence.updateMany({
    data: { claimToken: null, processingStartedAt: null, status: "PENDING" },
    where: { id: sequenceId, claimToken, status: "PROCESSING" },
  });
}

/** Espera por um handoff anterior: não houve tentativa de resposta ao
 *  cliente nesta passagem, por isso o orçamento de tentativas é reposto e a
 *  sequência volta a PENDING em backoff. */
export async function requeueBotAiSequenceAwaitingHandoff(
  prisma: PrismaClient,
  input: {
    claimToken: string;
    generation: number;
    retryAt: Date;
    sequenceId: string;
  }
): Promise<void> {
  const updated = await prisma.botAiReplySequence.updateMany({
    data: {
      attemptCount: 0,
      claimToken: null,
      dueAt: input.retryAt,
      processingStartedAt: null,
      status: "PENDING",
    },
    where: {
      generation: input.generation,
      claimToken: input.claimToken,
      id: input.sequenceId,
      status: "PROCESSING",
    },
  });
  if (updated.count === 0) {
    // Texto novo pode ter avançado a geração mantendo o mesmo claim: sem
    // libertar esse token a pergunta nova esperava pelo reset de 120 s.
    await requeueInterruptedBotAiSequence(
      prisma,
      input.sequenceId,
      input.claimToken
    );
  }
}

/** Falha transitória: volta a PENDING para nova tentativa sem perder a sequência. */
export async function requeueBotAiSequence(
  prisma: PrismaClient,
  input: {
    claimToken: string;
    generation: number;
    retryAt: Date;
    sequenceId: string;
  }
): Promise<void> {
  const released = await prisma.botAiReplySequence.updateMany({
    data: {
      claimToken: null,
      dueAt: input.retryAt,
      processingStartedAt: null,
      status: "PENDING",
    },
    where: {
      generation: input.generation,
      claimToken: input.claimToken,
      id: input.sequenceId,
      status: "PROCESSING",
    },
  });
  if (!released.count) {
    await requeueInterruptedBotAiSequence(
      prisma,
      input.sequenceId,
      input.claimToken
    );
  }
}
