import { AuditAction } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import {
  IMPORT_ENTITIES,
  type ImportEntity,
  importConfirmSchema,
  importPreviewChunkSchema,
  importRowsSchema,
} from "@shared/schemas/data-io.schema";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { DEMO_IMPORT_MAX_ROWS, isDemoMode } from "../lib/demo.js";
import { requirePermission } from "../middlewares/rbac.js";
import { createAuditLog } from "../services/audit.service.js";
import {
  exportJobsCsv,
  exportPartsCsv,
  exportRepairsCsv,
  previewImport,
  runImport,
} from "../services/data-io.service.js";
import {
  discardPreview,
  getPreviewRows,
  stagePreviewChunk,
} from "../services/import-preview-store.js";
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

async function auditImport(
  app: Parameters<FastifyPluginAsync>[0],
  req: FastifyRequest,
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
    userId: getUserId(req),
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
      assertDemoRows(staged.rows);
      const result = await previewImport(
        app.prisma,
        entity,
        staged.rows,
        options,
        getUserId(req),
        req.locale
      );
      return reply.send({ complete: true, previewId: body.previewId, result });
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
      if ("previewId" in body) {
        const staged = getPreviewRows(body.previewId, entity);
        rows = staged.rows;
        options = staged.options;
        previewId = body.previewId;
      } else {
        // A direct rows payload is the confirmed write used by scripts/tests;
        // the UI always goes through the preview first.
        const direct = parseWithSchema(importRowsSchema, req);
        rows = direct.rows;
        options = direct.options ?? {};
      }
      assertDemoRows(rows);
      const summary = await runImport(
        app.prisma,
        entity,
        rows,
        options,
        getUserId(req),
        req.locale
      );
      if (previewId) {
        discardPreview(previewId);
      }
      await auditImport(app, req, entity, summary);
      return reply.send(summary);
    }
  );
};
