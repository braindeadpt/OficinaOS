import type { Prisma, PrismaClient } from "@generated/client";
import {
  inboxConversationKey,
  internationalPhoneDigits,
} from "@shared/utils/phone.js";

/** Teto total da espera — uma sequência nunca fica mais de 60 s aberta. */
export const BOT_AI_SEQUENCE_MAX_WAIT_MS = 60_000;
const STALE_PROCESSING_MS = 120_000;

export interface BotAiSequenceEnqueueInput {
  channel: string;
  countryCode?: string;
  debounceSeconds: number;
  externalId: string;
  inboxMessageId?: string;
  messageCreatedAt: Date;
  now?: Date;
  phone: string;
  text: string;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "P2002"
  );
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
        attemptCount: active ? sequence.attemptCount : 0,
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

/** Cancela a espera (PARAR ou conversa assumida) e invalida processamento em curso. */
export async function cancelBotAiSequence(
  prisma: PrismaClient,
  input: { channel: string; countryCode?: string; phone: string }
): Promise<void> {
  const conversationKey = inboxConversationKey(
    input.channel,
    input.phone,
    input.countryCode ?? "PT"
  );
  const sequence = await prisma.botAiReplySequence.findUnique({
    select: { id: true },
    where: { conversationKey },
  });
  if (!sequence) {
    return;
  }
  await prisma.$transaction(async (tx) => {
    await tx.botAiReplySequenceMessage.deleteMany({
      where: { sequenceId: sequence.id },
    });
    await tx.botAiReplySequence.update({
      data: {
        generation: { increment: 1 },
        processedAt: new Date(),
        processingStartedAt: null,
        status: "DONE",
      },
      where: { id: sequence.id },
    });
  });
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
    data: { processingStartedAt: null, status: "PENDING" },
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

  const claimed: typeof rows = [];
  for (const row of rows) {
    const result = await prisma.botAiReplySequence.updateMany({
      data: {
        attemptCount: { increment: 1 },
        processingStartedAt: now,
        status: "PROCESSING",
      },
      where: { generation: row.generation, id: row.id, status: "PENDING" },
    });
    if (result.count === 1) {
      claimed.push({ ...row, attemptCount: row.attemptCount + 1 });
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
    generation: number;
    now?: Date;
    processedMessageIds: string[];
    sequenceId: string;
  }
): Promise<void> {
  const now = input.now ?? new Date();
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT "id" FROM "bot_ai_reply_sequences" WHERE "id" = ${input.sequenceId} FOR UPDATE`;
    const fresh = await tx.botAiReplySequence.findUnique({
      include: { messages: true },
      where: { id: input.sequenceId },
    });
    if (!fresh) {
      return;
    }

    if (
      fresh.generation !== input.generation &&
      fresh.status === "PROCESSING"
    ) {
      await tx.botAiReplySequenceMessage.deleteMany({
        where: { id: { in: input.processedMessageIds }, sequenceId: fresh.id },
      });
      await tx.botAiReplySequence.update({
        data: { processingStartedAt: null, status: "PENDING" },
        where: { id: fresh.id },
      });
      return;
    }

    if (fresh.generation === input.generation) {
      await tx.botAiReplySequenceMessage.deleteMany({
        where: { sequenceId: fresh.id },
      });
      await tx.botAiReplySequence.update({
        data: {
          processedAt: now,
          processingStartedAt: null,
          status: "DONE",
        },
        where: { id: fresh.id },
      });
    }
  });
}

/** Processamento invalidado por texto novo antes do envio: reabre sem apagar nada. */
export async function requeueInterruptedBotAiSequence(
  prisma: PrismaClient,
  sequenceId: string
): Promise<void> {
  await prisma.botAiReplySequence.updateMany({
    data: { processingStartedAt: null, status: "PENDING" },
    where: { id: sequenceId, status: "PROCESSING" },
  });
}

/** Falha transitória: volta a PENDING para nova tentativa sem perder a sequência. */
export async function requeueBotAiSequence(
  prisma: PrismaClient,
  input: {
    generation: number;
    retryAt: Date;
    sequenceId: string;
  }
): Promise<void> {
  await prisma.botAiReplySequence.updateMany({
    data: {
      dueAt: input.retryAt,
      processingStartedAt: null,
      status: "PENDING",
    },
    where: {
      generation: input.generation,
      id: input.sequenceId,
      status: "PROCESSING",
    },
  });
}
