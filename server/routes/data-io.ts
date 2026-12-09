import { AuditAction, Prisma } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import {
  IMPORT_ENTITIES,
  type ImportEntity,
  type ImportOptions,
  type ImportSummary,
  importColumnMappingWriteSchema,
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
import { undoImportBatch } from "../services/import-batches.service.js";
import {
  createImportBatch,
  failImportBatch,
  failInterruptedImportBatches,
  finalizeImportBatch,
  ImportLineageCollector,
} from "../services/import-lineage.js";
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
import { isImportTransactionConflict } from "../services/import-transaction.js";
import { importDecisionFingerprint } from "../services/import-utils.js";
import { canViewCustomerPersonalData } from "../utils/customer-personal-data.js";
import { getUserId } from "../utils/request.js";
import { resolveZodErrors } from "../utils/resolve-validation-messages.js";

// Bulk import/export moves personal data in both directions — OWNER only.
const dataIoPermission = requirePermission({ settings: ["edit"] });

// Import bodies stay chunked (≤500 rows of JSON per request); 5 MB is the cap.
const IMPORT_BODY_LIMIT = 5 * 1024 * 1024;
// A demo partilha a mesma identidade OWNER entre visitantes: nomes/hashes de
// ficheiros reais podem revelar dados do negócio, por isso a lista pública
// mantém as contagens mas redige esses metadados.
const DEMO_BATCH_FILE_HASH = "0".repeat(64);
const DEMO_BATCH_FILE_NAME = "demo-import.csv";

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
  if (isImportTransactionConflict(error)) {
    throw new AppError("IMPORT_PREVIEW_STALE");
  }
  throw error;
}

function validatedPhysicalRowNumbers(
  lines: number[] | undefined,
  rowCount: number
): number[] | undefined {
  if (lines && lines.length !== rowCount) {
    throw new AppError("VALIDATION_ERROR");
  }
  return lines;
}

async function runConfirmedImport(
  app: Parameters<FastifyPluginAsync>[0],
  entity: ImportEntity,
  rows: unknown[],
  options: ImportOptions,
  userId: string,
  locale: string,
  previewId: string | undefined,
  expectedFingerprint: string | undefined,
  fileMetadata: { fileHash?: string; fileName?: string },
  physicalRowNumbers?: number[]
): Promise<ImportSummary> {
  const batch = await createImportBatch(app.prisma, {
    entity,
    fileHash: fileMetadata.fileHash,
    fileName: fileMetadata.fileName,
    userId,
  });
  try {
    if (previewId) {
      // Revalidate and write inside one serializable transaction so an
      // intervening write cannot replace a reviewed destination between the
      // check and the mutation, for customer identities and catalogue targets.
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
          const collector = new ImportLineageCollector();
          const written = await runImport(
            txDb,
            entity,
            rows,
            options,
            userId,
            locale,
            true,
            collector
          );
          return await finalizeImportBatch(
            txDb,
            batch.id,
            collector,
            written,
            rows,
            physicalRowNumbers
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
        const collector = new ImportLineageCollector();
        const written = await runImport(
          txDb,
          entity,
          rows,
          options,
          userId,
          locale,
          true,
          collector,
          false
        );
        return await finalizeImportBatch(
          txDb,
          batch.id,
          collector,
          written,
          rows,
          physicalRowNumbers
        );
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        timeout: 120_000,
      }
    );
  } catch (error) {
    await failImportBatch(app.prisma, batch.id).catch(() => undefined);
    throw error;
  }
}

async function auditImport(
  app: Parameters<FastifyPluginAsync>[0],
  userId: string,
  entity: ImportEntity,
  summary: {
    batchId?: string;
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
      batchId: summary.batchId,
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
export const dataIoRoutes: FastifyPluginAsync = async (app) => {
  await failInterruptedImportBatches(app.prisma).catch((error: unknown) => {
    app.log.warn({ err: error }, "import batches: interrupted cleanup failed");
  });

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

  app.get("/import/mappings", { preHandler: dataIoPermission }, async (req) => {
    const query = z
      .object({ entity: z.enum(IMPORT_ENTITIES).optional() })
      .safeParse(req.query);
    if (!query.success) {
      throw new AppError("VALIDATION_ERROR");
    }
    return await app.prisma.importColumnMapping.findMany({
      orderBy: [{ entity: "asc" }, { name: "asc" }],
      select: {
        entity: true,
        id: true,
        mapping: true,
        name: true,
        updatedAt: true,
        valueMapping: true,
      },
      where: query.data.entity ? { entity: query.data.entity } : {},
    });
  });

  app.post(
    "/import/mappings",
    { preHandler: dataIoPermission },
    async (req, reply) => {
      const body = parseWithSchema(importColumnMappingWriteSchema, req);
      const saved = await app.prisma.importColumnMapping.upsert({
        create: {
          createdById: getUserId(req),
          entity: body.entity,
          mapping: body.mapping,
          name: body.name,
          valueMapping: body.valueMapping ?? undefined,
        },
        select: {
          entity: true,
          id: true,
          mapping: true,
          name: true,
          updatedAt: true,
          valueMapping: true,
        },
        update: {
          mapping: body.mapping,
          valueMapping: body.valueMapping ?? Prisma.JsonNull,
        },
        where: {
          entity_name: { entity: body.entity, name: body.name },
        },
      });
      return reply.status(201).send(saved);
    }
  );

  app.get("/import/batches", { preHandler: dataIoPermission }, async (req) => {
    const query = z
      .object({
        entity: z.enum(IMPORT_ENTITIES).optional(),
        offset: z.coerce.number().int().min(0).max(100_000).default(0),
      })
      .safeParse(req.query);
    if (!query.success) {
      throw new AppError("VALIDATION_ERROR");
    }
    const take = 20;
    const batches = await app.prisma.importBatch.findMany({
      orderBy: { createdAt: "desc" },
      select: {
        createdAt: true,
        createdCount: true,
        entity: true,
        errorCount: true,
        fileHash: true,
        fileName: true,
        id: true,
        reconciliation: true,
        reviewCount: true,
        skippedCount: true,
        status: true,
        totalRows: true,
        undoneAt: true,
        updatedCount: true,
      },
      skip: query.data.offset,
      take: take + 1,
      where: query.data.entity ? { entity: query.data.entity } : {},
    });
    const items = batches.slice(0, take).map((batch) =>
      isDemoMode()
        ? {
            ...batch,
            fileHash: DEMO_BATCH_FILE_HASH,
            fileName: DEMO_BATCH_FILE_NAME,
          }
        : batch
    );
    return {
      items,
      nextOffset: batches.length > take ? query.data.offset + take : null,
    };
  });

  app.post(
    "/import/batches/:batchId/undo",
    { preHandler: dataIoPermission },
    async (req) => {
      const params = z
        .object({ batchId: z.string().trim().min(1).max(80) })
        .safeParse(req.params);
      if (!params.success) {
        throw new AppError("VALIDATION_ERROR");
      }
      return await undoImportBatch(
        app.prisma as unknown as DbClient,
        params.data.batchId,
        getUserId(req)
      );
    }
  );

  app.post(
    "/import/:entity/preview",
    { bodyLimit: IMPORT_BODY_LIMIT, preHandler: dataIoPermission },
    async (req, reply) => {
      const entity = parseEntity(req);
      const body = parseWithSchema(importPreviewChunkSchema, req);
      assertDemoRows(body.rows);
      const options = {
        ...(body.options ?? {}),
        canWriteCustomerPersonalData: await canViewCustomerPersonalData(req),
      };
      const staged = stagePreviewChunk({
        chunkIndex: body.chunkIndex,
        entity,
        fileHash: body.fileHash,
        fileName: body.fileName,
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
      let fileMetadata: { fileHash?: string; fileName?: string } = {};
      let physicalRowNumbers: number[] | undefined;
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
        physicalRowNumbers = validatedPhysicalRowNumbers(
          body.lines,
          rows.length
        );
        options = claimed.options;
        expectedFingerprint = claimed.decisionFingerprint;
        fileMetadata = {
          fileHash: claimed.fileHash,
          fileName: claimed.fileName,
        };
      } else {
        // A direct rows payload is the confirmed write used by scripts/tests;
        // the UI always goes through the preview first.
        const direct = parseWithSchema(importRowsSchema, req);
        rows = direct.rows;
        options = {
          ...(direct.options ?? {}),
          canWriteCustomerPersonalData: await canViewCustomerPersonalData(req),
        };
        fileMetadata = {
          fileHash: direct.fileHash,
          fileName: direct.fileName,
        };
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
          expectedFingerprint,
          fileMetadata,
          physicalRowNumbers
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
