import { AuditAction, Prisma } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import {
  IMPORT_ENTITIES,
  type ImportEntity,
  type ImportOptions,
  type ImportSummary,
  importConfirmSchema,
  importPreviewChunkSchema,
  importRowsSchema,
} from "@shared/schemas/data-io.schema";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { DEMO_IMPORT_MAX_ROWS, isDemoMode } from "../lib/demo.js";
import { requirePermission } from "../middlewares/rbac.js";
import type { DbClient } from "../repositories/types.js";
import { createAuditLog } from "../services/audit.service.js";
import {
  exportJobsCsv,
  exportPartsCsv,
  exportRepairsCsv,
  previewImport,
  runImport,
} from "../services/data-io.service.js";
import {
  cancelPreview,
  claimPreview,
  completePreviewAudit,
  discardPreview,
  failPreviewAudit,
  finishPreviewWrite,
  markPreviewReady,
  stagePreviewChunk,
} from "../services/import-preview-store.js";
import { importDecisionFingerprint } from "../services/import-utils.js";
import { getUserId } from "../utils/request.js";
import { resolveZodErrors } from "../utils/resolve-validation-messages.js";

// Bulk import/export moves personal data in both directions — OWNER only.
const dataIoPermission = requirePermission({ settings: ["edit"] });

// Import bodies stay chunked (≤500 rows of JSON per request); 5 MB is the cap.
const IMPORT_BODY_LIMIT = 5 * 1024 * 1024;

const entitySchema = z.enum(IMPORT_ENTITIES);

function csvReply(reply: FastifyReply, name: string, csv: string) {
  return reply
    .header("Content-Disposition", `attachment; filename="${name}.csv"`)
    .type("text/csv; charset=utf-8")
    .send(csv);
}

function parseEntity(req: FastifyRequest): ImportEntity {
  const parsed = entitySchema.safeParse(
    (req.params as { entity?: unknown }).entity
  );
  if (!parsed.success) {
    throw new AppError("NOT_FOUND");
  }
  return parsed.data;
}

function parseWithSchema<T extends z.ZodType>(
  schema: T,
  req: FastifyRequest
): z.infer<T> {
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    throw new AppError("VALIDATION_ERROR", {
      errors: resolveZodErrors(parsed.error.flatten().fieldErrors, req.locale),
    });
  }
  return parsed.data;
}

function assertDemoRows(rows: unknown[]) {
  if (isDemoMode() && rows.length > DEMO_IMPORT_MAX_ROWS) {
    throw new AppError("DEMO_DISABLED");
  }
}

function usesCustomerIdentity(entity: ImportEntity): boolean {
  return (
    entity === "customers" ||
    entity === "jobs-open" ||
    entity === "jobs-history"
  );
}

function isTransactionConflict(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const err = error as { code?: unknown; meta?: { code?: unknown } };
  return (
    err.code === "P2034" ||
    err.meta?.code === "40001" ||
    err.meta?.code === "40P01"
  );
}

async function assertPreviewCurrent(
  prisma: DbClient,
  entity: ImportEntity,
  rows: unknown[],
  options: ImportOptions,
  userId: string,
  locale: string,
  expectedFingerprint: string | undefined
) {
  if (!expectedFingerprint) {
    return;
  }
  const currentPreview = await previewImport(
    prisma,
    entity,
    rows,
    options,
    userId,
    locale
  );
  if (importDecisionFingerprint(currentPreview) !== expectedFingerprint) {
    throw new AppError("IMPORT_PREVIEW_STALE");
  }
}

function handleImportWriteError(error: unknown, previewId?: string): never {
  if (previewId) {
    discardPreview(previewId);
  }
  if (isTransactionConflict(error)) {
    throw new AppError("IMPORT_PREVIEW_STALE");
  }
  throw error;
}

async function runConfirmedImport(
  app: Parameters<FastifyPluginAsync>[0],
  entity: ImportEntity,
  rows: unknown[],
  options: ImportOptions,
  userId: string,
  locale: string,
  previewId: string | undefined,
  expectedFingerprint: string | undefined
): Promise<ImportSummary> {
  if (previewId && usesCustomerIdentity(entity)) {
    // Customer identity decides both deduplication and public tracking
    // access. Revalidate and write inside one serializable transaction so
    // an intervening customer/job write cannot replace the reviewed
    // destination between the check and the mutation.
    return await app.prisma.$transaction(
      async (tx) => {
        const txDb = tx as unknown as DbClient;
        await assertPreviewCurrent(
          txDb,
          entity,
          rows,
          options,
          userId,
          locale,
          expectedFingerprint
        );
        return await runImport(
          txDb,
          entity,
          rows,
          options,
          userId,
          locale,
          true
        );
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        // A confirmed batch can contain 20k rows; the default 5s interactive
        // transaction timeout would abort large migrations just before commit.
        timeout: 120_000,
      }
    );
  }
  await assertPreviewCurrent(
    app.prisma,
    entity,
    rows,
    options,
    userId,
    locale,
    expectedFingerprint
  );
  return await runImport(app.prisma, entity, rows, options, userId, locale);
}

async function auditImport(
  app: Parameters<FastifyPluginAsync>[0],
  userId: string,
  entity: ImportEntity,
  summary: {
    created: number;
    errors: unknown[];
    review?: number;
    skipped: number;
    updated: number;
  }
) {
  await createAuditLog(app.prisma, {
    action: AuditAction.DATA_IMPORTED,
    jobId: null,
    metadata: {
      entity,
      created: summary.created,
      updated: summary.updated,
      skipped: summary.skipped,
      review: summary.review ?? 0,
      errors: summary.errors.length,
    },
    userId,
  });
}

// Import/export em massa — CSV/XLSX (o XLSX é convertido no cliente para
// JSON antes do POST; o servidor só aceita o payload validado).
// biome-ignore lint/suspicious/useAwait: FastifyPluginAsync requires async
export const dataIoRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    "/export/jobs.csv",
    { preHandler: dataIoPermission },
    async (req, reply) => {
      const { csv, rows } = await exportJobsCsv(app.prisma);
      await createAuditLog(app.prisma, {
        action: AuditAction.DATA_EXPORTED,
        jobId: null,
        metadata: { entity: "jobs", rows },
        userId: getUserId(req),
      });
      return csvReply(reply, "reparacoes", csv);
    }
  );

  app.get(
    "/export/parts.csv",
    { preHandler: dataIoPermission },
    async (req, reply) => {
      const { csv, rows } = await exportPartsCsv(app.prisma);
      await createAuditLog(app.prisma, {
        action: AuditAction.DATA_EXPORTED,
        jobId: null,
        metadata: { entity: "parts", rows },
        userId: getUserId(req),
      });
      return csvReply(reply, "pecas", csv);
    }
  );

  app.get(
    "/export/repairs.csv",
    { preHandler: dataIoPermission },
    async (req, reply) => {
      const { csv, rows } = await exportRepairsCsv(app.prisma);
      await createAuditLog(app.prisma, {
        action: AuditAction.DATA_EXPORTED,
        jobId: null,
        metadata: { entity: "repairs", rows },
        userId: getUserId(req),
      });
      return csvReply(reply, "servicos", csv);
    }
  );

  app.post(
    "/import/:entity/preview",
    { bodyLimit: IMPORT_BODY_LIMIT, preHandler: dataIoPermission },
    async (req, reply) => {
      const entity = parseEntity(req);
      const body = parseWithSchema(importPreviewChunkSchema, req);
      assertDemoRows(body.rows);
      const options = body.options ?? {};
      const staged = stagePreviewChunk({
        chunkIndex: body.chunkIndex,
        entity,
        options,
        previewId: body.previewId,
        rows: body.rows,
        totalChunks: body.totalChunks,
      });
      if (!staged.complete) {
        return reply.send({ complete: false, previewId: body.previewId });
      }
      try {
        assertDemoRows(staged.rows);
        const result = await previewImport(
          app.prisma,
          entity,
          staged.rows,
          options,
          getUserId(req),
          req.locale
        );
        markPreviewReady(
          body.previewId,
          entity,
          staged.generation,
          importDecisionFingerprint(result)
        );
        return reply.send({
          complete: true,
          previewId: body.previewId,
          previewToken: staged.generation,
          result,
        });
      } catch (error) {
        discardPreview(body.previewId, staged.generation);
        throw error;
      }
    }
  );

  app.delete(
    "/import/:entity/preview/:previewId",
    { preHandler: dataIoPermission },
    (req, reply) => {
      const entity = parseEntity(req);
      const params = z
        .object({ previewId: z.string().trim().min(8).max(80) })
        .safeParse(req.params);
      if (!params.success) {
        throw new AppError("VALIDATION_ERROR");
      }
      cancelPreview(params.data.previewId, entity);
      return reply.send({ ok: true });
    }
  );

  app.post(
    "/import/:entity",
    { bodyLimit: IMPORT_BODY_LIMIT, preHandler: dataIoPermission },
    async (req, reply) => {
      const entity = parseEntity(req);
      const body = parseWithSchema(importConfirmSchema, req);
      let rows: unknown[];
      let options = {};
      let previewId: string | undefined;
      let expectedFingerprint: string | undefined;
      if ("previewId" in body) {
        const claimed = claimPreview(body.previewId, entity, body.previewToken);
        previewId = body.previewId;
        if (claimed.status === "completed") {
          return reply.send(claimed.result);
        }
        if (claimed.status === "audit") {
          try {
            await auditImport(app, claimed.userId, entity, claimed.result);
            completePreviewAudit(previewId);
            return reply.send(claimed.result);
          } catch (error) {
            failPreviewAudit(previewId);
            throw error;
          }
        }
        rows = claimed.rows;
        options = claimed.options;
        expectedFingerprint = claimed.decisionFingerprint;
      } else {
        // A direct rows payload is the confirmed write used by scripts/tests;
        // the UI always goes through the preview first.
        const direct = parseWithSchema(importRowsSchema, req);
        rows = direct.rows;
        options = direct.options ?? {};
      }
      assertDemoRows(rows);
      let summary: ImportSummary;
      const userId = getUserId(req);
      try {
        summary = await runConfirmedImport(
          app,
          entity,
          rows,
          options,
          userId,
          req.locale,
          previewId,
          expectedFingerprint
        );
      } catch (error) {
        handleImportWriteError(error, previewId);
      }
      if (!previewId) {
        await auditImport(app, userId, entity, summary);
        return reply.send(summary);
      }
      finishPreviewWrite(previewId, summary, userId);
      try {
        await auditImport(app, userId, entity, summary);
        completePreviewAudit(previewId);
      } catch (error) {
        failPreviewAudit(previewId);
        throw error;
      }
      return reply.send(summary);
    }
  );
};
