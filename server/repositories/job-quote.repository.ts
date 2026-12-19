import type { Prisma, QuoteStatus } from "@generated/client";
import type { DbClient } from "./types.js";

export function findJobForQuote(prisma: DbClient, jobId: string) {
  return prisma.job.findUnique({
    where: { id: jobId },
    select: {
      id: true,
      jobCode: true,
      estimatedCost: true,
      customer: { select: { name: true, phone: true } },
    },
  });
}

export function findJobByTrackingCode(prisma: DbClient, jobCode: string) {
  return prisma.job.findFirst({
    where: { jobCode },
    select: {
      id: true,
      jobCode: true,
      createdById: true,
      customer: { select: { name: true, phone: true } },
    },
  });
}

export function findManyQuotes(prisma: DbClient, jobId: string) {
  return prisma.jobQuote.findMany({
    where: { jobId },
    orderBy: { version: "desc" },
  });
}

export function findLatestQuote(prisma: DbClient, jobId: string) {
  return prisma.jobQuote.findFirst({
    where: { jobId },
    orderBy: { version: "desc" },
  });
}

export function findQuoteForJob(prisma: DbClient, jobId: string, id: string) {
  return prisma.jobQuote.findFirst({ where: { id, jobId } });
}

export function supersedeSentQuotes(prisma: DbClient, jobId: string) {
  return prisma.jobQuote.updateMany({
    where: { jobId, status: "SENT" },
    // Invalidate any unused respondToken so an old deep-link cannot reply.
    data: { status: "SUPERSEDED", respondToken: null },
  });
}

export function createQuote(
  prisma: DbClient,
  data: Prisma.JobQuoteCreateInput
) {
  return prisma.jobQuote.create({ data });
}

// Conditional update: status must still be SENT and the single-use
// respondToken (when present) must match — first writer wins and clears the
// token so reuse fails even if status were somehow reset.
export function recordQuoteResponse(
  prisma: DbClient,
  quoteId: string,
  status: QuoteStatus,
  responseNote: string | null,
  respondToken: string | null
) {
  return prisma.jobQuote.updateMany({
    where: {
      id: quoteId,
      status: "SENT",
      ...(respondToken === null ? { respondToken: null } : { respondToken }),
    },
    data: {
      status,
      respondedAt: new Date(),
      responseNote,
      respondToken: null,
    },
  });
}
