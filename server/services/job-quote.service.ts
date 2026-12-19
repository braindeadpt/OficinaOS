import { randomBytes, timingSafeEqual } from "node:crypto";
import type { JobQuote, PrismaClient } from "@generated/client";
import { AuditAction } from "@generated/client";
import { QuoteStatus } from "@shared/constants/quote-statuses";
import { Role } from "@shared/constants/roles";
import { AppError } from "@shared/errors/app-error.js";
import type { SendQuoteInput } from "@shared/schemas/quote.schema";
import {
  createQuote,
  findJobByTrackingCode,
  findJobForQuote,
  findLatestQuote,
  findManyQuotes,
  findQuoteForJob,
  recordQuoteResponse,
  supersedeSentQuotes,
} from "../repositories/job-quote.repository.js";
import type { DbClient } from "../repositories/types.js";
import { logger } from "../utils/logger.js";
import { createAuditLog } from "./audit.service.js";
import type { NotifyContext } from "./job.service.js";
import { notify } from "./notification-dispatch.js";

/** Cryptographically random single-use token for public quote replies. */
export function generateRespondToken(): string {
  return randomBytes(24).toString("base64url");
}

export async function listQuotes(prisma: DbClient, jobId: string) {
  const job = await findJobForQuote(prisma, jobId);
  if (!job) {
    return null;
  }
  return findManyQuotes(prisma, jobId);
}

export async function createAndSendQuote(
  prisma: DbClient,
  jobId: string,
  input: SendQuoteInput,
  userId: string,
  notifyCtx: NotifyContext
): Promise<JobQuote | null> {
  const job = await findJobForQuote(prisma, jobId);
  if (!job) {
    return null;
  }

  // Without an explicit amount the quote falls back to the intake estimate —
  // which may be empty ("por orçamentar"), so an amount is then required.
  const amount = input.amount ?? job.estimatedCost;
  if (amount === null || amount === undefined) {
    throw new AppError("QUOTE_AMOUNT_REQUIRED");
  }

  const quote = await prisma.$transaction(async (tx) => {
    // Resend flow: a new quote retires the currently-pending one so the
    // customer can only ever answer the latest version.
    await supersedeSentQuotes(tx, jobId);
    const latest = await findLatestQuote(tx, jobId);
    return createQuote(tx, {
      job: { connect: { id: jobId } },
      version: (latest?.version ?? 0) + 1,
      amount,
      note: input.note ?? null,
      status: QuoteStatus.SENT,
      respondToken: generateRespondToken(),
    });
  });

  await createAuditLog(prisma, {
    action: AuditAction.QUOTE_SENT,
    jobId,
    toValue: `v${quote.version} — ${quote.amount}`,
    metadata: { quoteId: quote.id, version: quote.version },
    userId,
  });

  // The whole point of sending a quote is that the customer learns about
  // it — consent-gated WhatsApp carries the tracking deep link when the
  // shop has a public base URL configured.
  notify(notifyCtx, {
    context: {
      customerName: job.customer?.name,
      jobCode: job.jobCode,
      // pt-PT decimals ("120,00"); the currency code is appended by the
      // template via {{currency}}.
      quoteAmount: new Intl.NumberFormat("pt-PT", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(quote.amount.toNumber()),
      recipientPhone: job.customer?.phone,
      // Carried only in the customer deep link — never via public lookup.
      respondToken: quote.respondToken ?? undefined,
    },
    eventName: "quote_sent",
    jobId,
    recipients: { role: Role.OWNER },
  }).catch((err) => {
    logger.warn(
      { err, eventName: "quote_sent", jobId },
      "notify dispatch failed"
    );
  });

  return quote;
}

export interface QuoteRespondInput {
  code: string;
  decision: "approve" | "reject";
  /** Id da mensagem inbound que originou a decisão — gravado na auditoria
   *  para que o retry dessa mesma mensagem nunca possa decidir outro
   *  orçamento (a decisão compromete dinheiro do cliente). Ausente nos
   *  caminhos que não nascem de uma mensagem (portal, página pública). */
  inboundMessageId?: string;
  note?: string;
  phone4: string;
  quoteId: string;
  /**
   * Single-use capability token from the customer deep link. Required for
   * the public reply path whenever the quote still has a live token.
   * Trusted internal callers (bot/portal) set `trustStoredRespondToken`
   * instead of supplying this value.
   */
  respondToken?: string;
  /** Posse da geração diferida no momento da gravação. A decisão só é
   *  commitada se a sequência ainda pertencer ao worker que a compôs. */
  sequenceAuthority?: {
    cancelVersion: number;
    claimToken: string;
    generation: number;
    sequenceId: string;
  };
  /**
   * Explicit trusted-path flag for authenticated/internal callers that
   * already proved identity (WhatsApp bot, cloud portal sync). Never set
   * this from the public HTTP quote-respond route.
   */
  trustStoredRespondToken?: boolean;
}

function respondTokenMatches(stored: string, provided: string): boolean {
  const a = Buffer.from(stored);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface QuoteRespondResult {
  error?:
    | "PHONE_MISMATCH"
    | "QUOTE_NOT_FOUND"
    | "QUOTE_SUPERSEDED"
    | "QUOTE_ALREADY_RESPONDED"
    | "QUOTE_TOKEN_INVALID";
  jobExists: boolean;
  quote?: JobQuote;
  /** A geração diferida perdeu autoridade antes da gravação; nada foi aplicado. */
  sequenceAuthorityLost?: boolean;
}

/** Validates phone4 / status / respondToken before the transactional write. */
function validateQuoteReply(
  quote: JobQuote,
  input: QuoteRespondInput
): QuoteRespondResult["error"] | undefined {
  if (quote.status === QuoteStatus.SUPERSEDED) {
    return "QUOTE_SUPERSEDED";
  }
  if (quote.status !== QuoteStatus.SENT) {
    return "QUOTE_ALREADY_RESPONDED";
  }
  const storedToken = quote.respondToken ?? null;
  // Trusted bot/portal path: identity already proved; consume stored token.
  if (input.trustStoredRespondToken) {
    return;
  }
  if (storedToken !== null) {
    // Public path: respondToken is mandatory and must match (timing-safe).
    // Omitting it must never succeed — undefined is not a match.
    if (
      !(
        typeof input.respondToken === "string" &&
        respondTokenMatches(storedToken, input.respondToken)
      )
    ) {
      return "QUOTE_TOKEN_INVALID";
    }
    return;
  }
  // Legacy row without a token — a client-supplied token cannot match.
  if (input.respondToken) {
    return "QUOTE_TOKEN_INVALID";
  }
}

function resolveFailedReply(
  current: JobQuote | null,
  consumeToken: string | null
): QuoteRespondResult["error"] {
  if (current?.status === QuoteStatus.SUPERSEDED) {
    return "QUOTE_SUPERSEDED";
  }
  if (current?.status === QuoteStatus.SENT && consumeToken) {
    return "QUOTE_TOKEN_INVALID";
  }
  return "QUOTE_ALREADY_RESPONDED";
}

export async function respondToQuote(
  prisma: PrismaClient,
  input: QuoteRespondInput,
  notifyCtx: NotifyContext
): Promise<QuoteRespondResult> {
  const job = await findJobByTrackingCode(prisma, input.code);
  if (!job) {
    return { jobExists: false };
  }

  // Same identity proof as /api/jobs/lookup: the last four digits of the
  // customer's stored phone. A miss must stay indistinguishable from an
  // unknown job code — the route maps both to JOB_NOT_FOUND.
  const storedPhone = job.customer.phone;
  const normalized = storedPhone ? storedPhone.replace(/\D/g, "") : "";
  if (normalized.length < 4 || normalized.slice(-4) !== input.phone4) {
    return { error: "PHONE_MISMATCH", jobExists: true };
  }

  const quote = await findQuoteForJob(prisma, job.id, input.quoteId);
  if (!quote) {
    return { error: "QUOTE_NOT_FOUND", jobExists: true };
  }
  const validationError = validateQuoteReply(quote, input);
  if (validationError) {
    return { error: validationError, jobExists: true };
  }

  const newStatus =
    input.decision === "approve" ? QuoteStatus.APPROVED : QuoteStatus.REJECTED;

  // Token to pin in the CAS where-clause: trusted callers consume the
  // stored value; the public path always pins the client-supplied token.
  const storedToken = quote.respondToken ?? null;
  const consumeToken = input.trustStoredRespondToken
    ? storedToken
    : (input.respondToken ?? null);

  // Guard against a concurrent resend/response: only flip the row if it is
  // still SENT with the expected respondToken. A zero count means we lost
  // the race — re-read to report the real outcome instead of double-
  // recording. Update + re-read + audit são UMA transação.
  const txResult = await prisma.$transaction(async (tx) => {
    if (input.sequenceAuthority) {
      const authority = input.sequenceAuthority;
      await tx.$executeRaw`SELECT "id" FROM "bot_ai_reply_sequences" WHERE "id" = ${authority.sequenceId} FOR UPDATE`;
      const sequence = await tx.botAiReplySequence.findUnique({
        select: { claimToken: true, generation: true, status: true },
        where: { id: authority.sequenceId },
      });
      if (
        !sequence ||
        sequence.status !== "PROCESSING" ||
        sequence.claimToken !== authority.claimToken ||
        sequence.generation !== authority.generation
      ) {
        return {
          applied: false as const,
          sequenceAuthorityLost: true as const,
        };
      }
    }
    const { count } = await recordQuoteResponse(
      tx,
      quote.id,
      newStatus,
      input.note ?? null,
      consumeToken
    );
    if (count === 0) {
      return { applied: false as const };
    }
    const updatedQuote = (await findQuoteForJob(tx, job.id, quote.id)) ?? quote;
    await createAuditLog(tx, {
      action: AuditAction.QUOTE_RESPONDED,
      jobId: job.id,
      toValue: newStatus,
      note: input.note,
      metadata: {
        quoteId: quote.id,
        version: quote.version,
        decision: input.decision,
        ...(input.inboundMessageId
          ? { inboundMessageId: input.inboundMessageId }
          : {}),
        ...(input.sequenceAuthority
          ? {
              botAiSequenceCancelVersion: input.sequenceAuthority.cancelVersion,
              botAiSequenceGeneration: input.sequenceAuthority.generation,
              botAiSequenceId: input.sequenceAuthority.sequenceId,
            }
          : {}),
      },
      // The customer has no account; attribute the event to the job's creator
      // so the audit row still satisfies the required userId.
      userId: job.createdById,
    });
    return { applied: true as const, updatedQuote };
  });
  if (!txResult.applied) {
    if (txResult.sequenceAuthorityLost) {
      return { jobExists: true, sequenceAuthorityLost: true };
    }
    const current = await findQuoteForJob(prisma, job.id, quote.id);
    return {
      error: resolveFailedReply(current, consumeToken),
      jobExists: true,
    };
  }

  const updated = txResult.updatedQuote;

  notify(notifyCtx, {
    context: {
      customerName: job.customer.name,
      jobCode: job.jobCode,
      decision: input.decision,
    },
    eventName:
      input.decision === "approve" ? "quote_approved" : "quote_rejected",
    jobId: job.id,
    recipients: { userIds: [job.createdById] },
  }).catch((err) => {
    logger.warn(
      { err, eventName: `quote_${input.decision}`, jobId: job.id },
      "notify dispatch failed"
    );
  });

  return { jobExists: true, quote: updated };
}
