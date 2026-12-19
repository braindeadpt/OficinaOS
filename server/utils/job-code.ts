import crypto from "node:crypto";
import type { PrismaClient } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";

const MAX_SEQ = 999_999;

/**
 * Allocates the next job sequence for the year.
 *
 * The increment is conditional on the counter still being below the ceiling,
 * so an exhausted year refuses new codes without ever committing an
 * out-of-range value — the previous unconditional increment committed
 * 1_000_000 and then threw, leaving the counter permanently stuck above the
 * limit until someone fixed the row by hand.
 *
 * Safe under concurrency: the insert-or-increment is a single atomic
 * statement, and two callers can never be handed the same sequence.
 */
export async function generateJobCode(prisma: PrismaClient): Promise<{
  jobCode: string;
  accessCode: string;
}> {
  const year = new Date().getFullYear();
  // 128 bits: o token É a credencial do portal público e o formato está
  // documentado no llms.txt — entropia alta é a defesa contra enumeração.
  const accessCode = crypto.randomBytes(16).toString("hex");

  const rows = await prisma.$queryRaw<Array<{ lastSeq: number | string }>>`
    INSERT INTO "job_counters" ("year", "lastSeq")
    VALUES (${year}, 1)
    ON CONFLICT ("year")
    DO UPDATE SET "lastSeq" = "job_counters"."lastSeq" + 1
    WHERE "job_counters"."lastSeq" < ${MAX_SEQ}
    RETURNING "lastSeq"
  `;

  const allocated = rows[0]?.lastSeq;
  if (allocated === undefined) {
    throw new AppError("JOB_CODE_OVERFLOW");
  }

  const seq = String(
    typeof allocated === "string" ? Number.parseInt(allocated, 10) : allocated
  ).padStart(6, "0");
  // 8 hex chars (~32 bits) after the public year+sequence. Older codes used
  // a 3-char suffix; lookups still accept both via flexible JOB_CODE_RE.
  const suffix = crypto.randomBytes(4).toString("hex").toUpperCase();
  const jobCode = `REP-${year}-${seq}-${suffix}`;

  return { jobCode, accessCode };
}
