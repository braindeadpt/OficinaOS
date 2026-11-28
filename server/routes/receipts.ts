import { AppError } from "@shared/errors/app-error.js";
import { jobIdParamSchema } from "@shared/schemas/receipt.schema";
import type { FastifyPluginAsync } from "fastify";
import { resolveUrls } from "../config/env.js";
import {
  documentLocaleQuerystringSchema,
  parseDocumentLocaleQuery,
} from "../lib/document-locale.js";
import { requirePermission } from "../middlewares/rbac.js";
import { findShopSettingsUnique } from "../repositories/settings.repository.js";
import {
  buildJobReceiptEscPos,
  sendEscPos,
} from "../services/escpos.service.js";
import { getById as getJobById } from "../services/job.service.js";
import {
  renderLabelHtml,
  renderLoanerAgreementHtml,
  renderReceiptHtml,
} from "../services/receipt.service.js";
import { getRole } from "../utils/request.js";

// biome-ignore lint/suspicious/useAwait: FastifyPluginAsync requires async
export const receiptRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    "/:id/receipt",
    {
      preHandler: [requirePermission({ jobs: ["view"] })],
      schema: {
        tags: ["receipts"],
        summary: "Get receipt HTML",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        querystring: documentLocaleQuerystringSchema,
      },
    },
    async (req, reply) => {
      const paramParsed = jobIdParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        throw new AppError("VALIDATION_ERROR");
      }
      const { id } = paramParsed.data;
      const job = await getJobById(app.prisma, id);
      if (!job) {
        throw new AppError("JOB_NOT_FOUND");
      }

      const { appUrl: baseUrl } = resolveUrls();
      if (!baseUrl) {
        app.log.warn(
          "APP_URL is not set — receipt QR and tracking link will not work"
        );
      }

      const costPerm = await req.server.auth.api.userHasPermission({
        body: {
          role: getRole(req),
          permissions: { parts: ["viewCost"] },
        },
      });
      const locale = parseDocumentLocaleQuery(req.query);
      const html = await renderReceiptHtml(
        app.prisma,
        job as unknown as Parameters<typeof renderReceiptHtml>[1],
        baseUrl,
        {
          hideCosts: !costPerm.success,
          locale,
        }
      );

      return reply
        .header("Content-Type", "text/html; charset=utf-8")
        .send(html);
    }
  );

  app.post(
    "/:id/print",
    {
      preHandler: [requirePermission({ jobs: ["view"] })],
      schema: {
        tags: ["receipts"],
        summary: "Print receipt on the configured ESC/POS network printer",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        querystring: documentLocaleQuerystringSchema,
      },
    },
    async (req, reply) => {
      const paramParsed = jobIdParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        throw new AppError("VALIDATION_ERROR");
      }
      const { id } = paramParsed.data;
      const job = await getJobById(app.prisma, id);
      if (!job) {
        throw new AppError("JOB_NOT_FOUND");
      }

      const { appUrl: baseUrl } = resolveUrls();
      const [settings, deliveredLog, costPerm] = await Promise.all([
        findShopSettingsUnique(app.prisma),
        app.prisma.auditLog.findFirst({
          where: {
            action: "STATUS_CHANGED",
            jobId: job.id,
            toValue: "DELIVERED",
          },
          orderBy: { createdAt: "asc" },
          select: { createdAt: true },
        }),
        req.server.auth.api.userHasPermission({
          body: {
            role: getRole(req),
            permissions: { parts: ["viewCost"] },
          },
        }),
      ]);

      const locale = parseDocumentLocaleQuery(req.query);
      const data = await buildJobReceiptEscPos(
        settings,
        job as unknown as Parameters<typeof buildJobReceiptEscPos>[1],
        baseUrl,
        {
          deliveredAt: deliveredLog?.createdAt ?? null,
          hideCosts: !costPerm.success,
          locale,
        }
      );
      await sendEscPos(settings, data);
      return reply.send({ ok: true });
    }
  );

  // Standalone A4 responsibility term for the loaned device — the document
  // the customer signs at intake when a loaner goes out.
  app.get(
    "/:id/loaner-agreement",
    {
      preHandler: [requirePermission({ jobs: ["view"] })],
      schema: {
        tags: ["receipts"],
        summary: "Loaner device responsibility term (A4 HTML)",
        description:
          "Optional locale chooses the language before signing; after signing, reprints stay frozen in the language the customer signed.",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        querystring: documentLocaleQuerystringSchema,
      },
    },
    async (req, reply) => {
      const paramParsed = jobIdParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        throw new AppError("VALIDATION_ERROR");
      }
      const { id } = paramParsed.data;
      const job = await getJobById(app.prisma, id);
      if (!job?.hasLoanerDevice) {
        throw new AppError("JOB_NOT_FOUND");
      }

      const html = await renderLoanerAgreementHtml(
        app.prisma,
        job as unknown as Parameters<typeof renderLoanerAgreementHtml>[1],
        { locale: parseDocumentLocaleQuery(req.query) }
      );
      return reply
        .header("Content-Type", "text/html; charset=utf-8")
        .send(html);
    }
  );

  app.get(
    "/:id/label",
    {
      preHandler: [requirePermission({ jobs: ["view"] })],
      schema: {
        tags: ["receipts"],
        summary: "Get label HTML",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        querystring: {
          type: "object",
          properties: {
            locale: documentLocaleQuerystringSchema.properties.locale,
            preview: { type: "string" },
          },
        },
      },
    },
    async (req, reply) => {
      const paramParsed = jobIdParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        throw new AppError("VALIDATION_ERROR");
      }
      const { id } = paramParsed.data;
      const job = await getJobById(app.prisma, id);
      if (!job) {
        throw new AppError("JOB_NOT_FOUND");
      }

      const { appUrl: baseUrl } = resolveUrls();
      if (!baseUrl) {
        app.log.warn(
          "APP_URL is not set — label QR and tracking link will not work"
        );
      }

      const costPerm = await req.server.auth.api.userHasPermission({
        body: {
          role: getRole(req),
          permissions: { parts: ["viewCost"] },
        },
      });
      const isPreview = (req.query as { preview?: string }).preview === "1";
      const html = await renderLabelHtml(
        app.prisma,
        job as unknown as Parameters<typeof renderLabelHtml>[1],
        baseUrl,
        {
          hideCosts: !costPerm.success,
          locale: parseDocumentLocaleQuery(req.query),
          noAutoPrint: isPreview,
        }
      );

      const cspDirectives = [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self'",
        "connect-src 'self'",
        isPreview ? "frame-ancestors 'self'" : "frame-ancestors 'none'",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join("; ");

      return reply
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Content-Security-Policy", cspDirectives)
        .send(html);
    }
  );
};
