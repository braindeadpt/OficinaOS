import { createHash, randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@generated/client";
import {
  inboxConversationKey,
  internationalPhoneDigits,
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

export interface BotAiSequenceEnqueueInput {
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
  const sequence = await prisma.botAiReplySequence.findUnique({
    where: {
      conversationKey: inboxConversationKey(channel, phone, countryCode),
    },
    select: { cancelVersion: true },
  });
  return sequence?.cancelVersion ?? 0;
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
async function enqueueInTransaction(
  tx: Prisma.TransactionClient,
  input: BotAiSequenceEnqueueInput,
  now: Date,
  phone: string,
  conversationKey: string
): Promise<"duplicate" | "enqueued"> {
  const key = { channel: input.channel, externalId: input.externalId };
  // Also serializes creation of a parent that does not exist yet.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${conversationKey}, 0))`;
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

  let sequence = await tx.botAiReplySequence.findUnique({
    where: { conversationKey },
  });
  if (sequence) {
    // Serializa writers concorrentes da mesma conversa antes de reler.
    await tx.$executeRaw`SELECT "id" FROM "bot_ai_reply_sequences" WHERE "id" = ${sequence.id} FOR UPDATE`;
    sequence = await tx.botAiReplySequence.findUniqueOrThrow({
      where: { id: sequence.id },
    });
  }

  if (sequence && input.cancelVersion !== sequence.cancelVersion) {
    return "duplicate";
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
    sequence = await tx.botAiReplySequence.update({
      data: {
        aiReplySlotClaimedAt: transferSlot
          ? sequence.aiReplySlotClaimedAt
          : null,
        attemptCount: 0,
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
        channel: input.channel,
        conversationKey,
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
  const conversationKey = inboxConversationKey(
    input.channel,
    input.phone,
    input.countryCode ?? "PT"
  );

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await prisma.$transaction((tx) =>
        enqueueInTransaction(tx, input, now, phone, conversationKey)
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
  const conversationKey = inboxConversationKey(
    input.channel,
    input.phone,
    countryCode
  );
  const phone = internationalPhoneDigits(input.phone, countryCode);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${conversationKey}, 0))`;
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
  // ON CONFLICT ... DO UPDATE locks the parent before deleting its children.
  const sequence = await tx.botAiReplySequence.upsert({
    where: { conversationKey },
    update: {
      aiReplySlotClaimedAt: null,
      cancelVersion: { increment: 1 },
      generation: { increment: 1 },
      claimToken: null,
      reservedGeneration: null,
      reservedReply: null,
      processedAt: now,
      processingStartedAt: null,
      status: "DONE",
    },
    create: {
      channel: input.channel,
      phone,
      conversationKey,
      firstMessageAt: now,
      lastMessageAt: now,
      dueAt: now,
      maxWaitUntil: now,
      cancelVersion: 1,
      processedAt: now,
      status: "DONE",
    },
    select: { id: true },
  });
  await tx.botAiReplySequenceMessage.deleteMany({
    where: { sequenceId: sequence.id },
  });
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
      where: { sequenceId: fresh.id },
    });
    await tx.botAiReplySequence.update({
      data: {
        aiReplySlotClaimedAt: null,
        reservedGeneration: null,
        reservedReply: null,
        claimToken: null,
        processedAt: now,
        processingStartedAt: null,
        status: "DONE",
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
      where: { sequenceId: fresh.id },
    });
    await tx.botAiReplySequence.update({
      data: {
        ...reconciliation,
        aiReplySlotClaimedAt: null,
        reservedGeneration: null,
        reservedReply: null,
        claimToken: null,
        processedAt: now,
        processingStartedAt: null,
        status: "UNCERTAIN",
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
