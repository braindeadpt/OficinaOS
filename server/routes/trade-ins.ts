import { AppError, isAppError } from "@shared/errors/app-error.js";
import {
  createTradeInSchema,
  tradeInStatusSchema,
  updateTradeInSchema,
} from "@shared/schemas/trade-in.schema";
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyRequest,
} from "fastify";
import {
  documentLocaleQuerystringSchema,
  parseDocumentLocaleQuery,
} from "../lib/document-locale.js";
import { requirePermission } from "../middlewares/rbac.js";
import { renderTradeInReceiptHtml } from "../services/receipt.service.js";
import {
  createTradeIn,
  getTradeIn,
  getTradeInMarginReport,
  listTradeIns,
  projectTradeIn,
  transitionTradeIn,
  updateTradeIn,
} from "../services/trade-in.service.js";
import { renderTradeInDeclarationPdf } from "../services/trade-in-declaration.service.js";
import {
  deleteTradeInDocument,
  listTradeInDocuments,
  MAX_DOCUMENT_BYTES,
  readTradeInDocument,
  saveTradeInDocument,
} from "../services/trade-in-documents.service.js";
import { getRole, getUserId } from "../utils/request.js";
import { resolveZodErrors } from "../utils/resolve-validation-messages.js";

async function tradeInAccess(
  app: FastifyInstance,
  req: FastifyRequest
): Promise<{ canViewCost: boolean; canViewPersonal: boolean }> {
  const [personal, cost] = await Promise.all([
    app.auth.api.userHasPermission({
      body: {
        role: getRole(req),
        permissions: { tradeins: ["viewPersonal"] },
      },
    }),
    app.auth.api.userHasPermission({
      body: {
        role: getRole(req),
        permissions: { parts: ["viewCost"] },
      },
    }),
  ]);
  return {
    canViewCost: Boolean(cost.success),
    canViewPersonal: Boolean(personal.success),
  };
}

// biome-ignore lint/suspicious/useAwait: FastifyPluginAsync requires async
export const tradeInsRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    "/",
    {
      preHandler: [requirePermission({ tradeins: ["view"] })],
      schema: {
        querystring: {
          properties: {
            limit: { type: "string" },
            page: { type: "string" },
            status: { type: "string" },
          },
          type: "object",
        },
        summary: "List trade-ins",
        tags: ["trade-ins"],
      },
    },
    async (req, reply) => {
      const q = req.query as {
        limit?: string;
        page?: string;
        status?: string;
      };
      if (q.status) {
        const parsed = tradeInStatusSchema.safeParse(q.status);
        if (!parsed.success) {
          throw new AppError("VALIDATION_ERROR");
        }
      }
      const limit = Math.min(Math.max(1, Number(q.limit) || 20), 100);
      const page = Math.max(1, Number(q.page) || 1);
      const result = await listTradeIns(app.prisma, {
        limit,
        page,
        status: q.status,
      });
      const access = await tradeInAccess(app, req);
      return reply.send({
        ...result,
        items: result.items.map((item) => projectTradeIn(item, access)),
      });
    }
  );

  app.post(
    "/",
    {
      preHandler: [requirePermission({ tradeins: ["create"] })],
      schema: {
        body: { type: "object", additionalProperties: true },
        summary: "Create trade-in (buy used device from customer)",
        tags: ["trade-ins"],
      },
    },
    async (req, reply) => {
      const parsed = createTradeInSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            req.locale
          ),
        });
      }
      const tradeIn = await createTradeIn(
        app.prisma,
        parsed.data,
        getUserId(req)
      );
      return reply
        .status(201)
        .send(projectTradeIn(tradeIn, await tradeInAccess(app, req)));
    }
  );

  app.get(
    "/margins",
    {
      preHandler: [requirePermission({ parts: ["viewCost"] })],
      schema: {
        querystring: {
          properties: {
            from: { type: "string" },
            to: { type: "string" },
          },
          type: "object",
        },
        summary: "Margin-scheme VAT report for sold trade-ins",
        tags: ["trade-ins"],
      },
    },
    async (req, reply) => {
      const q = req.query as { from?: string; to?: string };
      return reply.send(
        await getTradeInMarginReport(app.prisma, { from: q.from, to: q.to })
      );
    }
  );

  app.get(
    "/:id",
    {
      preHandler: [requirePermission({ tradeins: ["view"] })],
      schema: {
        params: {
          properties: { id: { type: "string" } },
          required: ["id"],
          type: "object",
        },
        summary: "Get trade-in",
        tags: ["trade-ins"],
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const tradeIn = await getTradeIn(app.prisma, id);
      return reply.send(projectTradeIn(tradeIn, await tradeInAccess(app, req)));
    }
  );

  app.patch(
    "/:id",
    {
      preHandler: [requirePermission({ tradeins: ["edit"] })],
      schema: {
        body: { type: "object", additionalProperties: true },
        params: {
          properties: { id: { type: "string" } },
          required: ["id"],
          type: "object",
        },
        summary: "Update trade-in (OFFERED only)",
        tags: ["trade-ins"],
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = updateTradeInSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            req.locale
          ),
        });
      }
      const tradeIn = await updateTradeIn(app.prisma, id, parsed.data);
      return reply.send(projectTradeIn(tradeIn, await tradeInAccess(app, req)));
    }
  );

  app.post(
    "/:id/transition",
    {
      preHandler: [requirePermission({ tradeins: ["edit"] })],
      schema: {
        body: {
          properties: { status: { type: "string" } },
          required: ["status"],
          type: "object",
        },
        params: {
          properties: { id: { type: "string" } },
          required: ["id"],
          type: "object",
        },
        summary: "Transition trade-in status",
        tags: ["trade-ins"],
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = tradeInStatusSchema.safeParse(
        (req.body as { status?: unknown })?.status
      );
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR");
      }
      const tradeIn = await transitionTradeIn(app.prisma, id, parsed.data);
      return reply.send(projectTradeIn(tradeIn, await tradeInAccess(app, req)));
    }
  );

  app.get(
    "/:id/documents",
    {
      preHandler: [requirePermission({ tradeins: ["viewDocuments"] })],
      schema: {
        params: {
          properties: { id: { type: "string" } },
          required: ["id"],
          type: "object",
        },
        summary: "List trade-in document metadata",
        tags: ["trade-ins"],
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      return reply.send(await listTradeInDocuments(app.prisma, id));
    }
  );

  app.post(
    "/:id/documents",
    {
      preHandler: [requirePermission({ tradeins: ["viewDocuments"] })],
      schema: {
        consumes: ["multipart/form-data"],
        params: {
          properties: { id: { type: "string" } },
          required: ["id"],
          type: "object",
        },
        summary: "Upload encrypted trade-in document",
        tags: ["trade-ins"],
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const data = await req.file({ limits: { fileSize: MAX_DOCUMENT_BYTES } });
      if (!data) {
        throw new AppError("NO_FILE_UPLOADED");
      }
      const buffer = await data.toBuffer();
      const kind =
        (data.fields.kind as { value?: string } | undefined)?.value ??
        "ID_DOCUMENT";
      const result = await saveTradeInDocument(
        app.prisma,
        id,
        {
          buffer,
          fileName: data.filename,
          kind,
          mimeType: data.mimetype,
        },
        getUserId(req)
      );
      return reply.status(201).send(result);
    }
  );

  app.get(
    "/:id/documents/:documentId/content",
    {
      preHandler: [requirePermission({ tradeins: ["viewDocuments"] })],
      schema: {
        params: {
          properties: {
            documentId: { type: "string" },
            id: { type: "string" },
          },
          required: ["id", "documentId"],
          type: "object",
        },
        summary: "Download encrypted trade-in document",
        tags: ["trade-ins"],
      },
    },
    async (req, reply) => {
      const { documentId, id } = req.params as {
        documentId: string;
        id: string;
      };
      let doc: Awaited<ReturnType<typeof readTradeInDocument>>;
      try {
        doc = await readTradeInDocument(
          app.prisma,
          documentId,
          getUserId(req),
          id
        );
      } catch (error) {
        if (
          isAppError(error) &&
          error.code === "TRADE_IN_DOCUMENT_UNREADABLE"
        ) {
          return reply.status(error.status).send({
            code: error.code,
            message: "Anexo ilegível ou corrompido",
          });
        }
        throw error;
      }
      const asciiName = doc.fileName
        .replace(/[^\x20-\x7E]/g, "_")
        .replace(/"/g, "_");
      return reply
        .header(
          "content-disposition",
          `${doc.safeInline ? "inline" : "attachment"}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(doc.fileName)}`
        )
        .header("cache-control", "no-store")
        .type(doc.mimeType)
        .send(doc.buffer);
    }
  );

  app.delete(
    "/:id/documents/:documentId",
    {
      preHandler: [requirePermission({ tradeins: ["viewDocuments"] })],
      schema: {
        params: {
          properties: {
            documentId: { type: "string" },
            id: { type: "string" },
          },
          required: ["id", "documentId"],
          type: "object",
        },
        summary: "Delete trade-in document",
        tags: ["trade-ins"],
      },
    },
    async (req, reply) => {
      const { documentId, id } = req.params as {
        documentId: string;
        id: string;
      };
      return reply.send(
        await deleteTradeInDocument(app.prisma, documentId, getUserId(req), id)
      );
    }
  );

  app.get(
    "/:id/declaration.pdf",
    {
      // A declaração leva a morada e o nº do documento do vendedor —
      // sem este gate, a projeção dos campos pessoais era contornável.
      preHandler: [requirePermission({ tradeins: ["viewPersonal"] })],
      schema: {
        params: {
          properties: { id: { type: "string" } },
          required: ["id"],
          type: "object",
        },
        querystring: documentLocaleQuerystringSchema,
        summary: "Printable trade-in purchase declaration PDF",
        tags: ["trade-ins"],
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const tradeIn = await getTradeIn(app.prisma, id);
      const pdf = await renderTradeInDeclarationPdf(
        app.prisma,
        tradeIn,
        parseDocumentLocaleQuery(req.query)
      );
      return reply
        .header(
          "content-disposition",
          `inline; filename="${tradeIn.code}-declaracao-compra.pdf"`
        )
        .header("cache-control", "no-store")
        .type("application/pdf")
        .send(pdf);
    }
  );

  // Receipt — the legal purchase record (seller ID + signed declaration).
  app.get(
    "/:id/receipt",
    {
      preHandler: [requirePermission({ tradeins: ["viewPersonal"] })],
      schema: {
        params: {
          properties: { id: { type: "string" } },
          required: ["id"],
          type: "object",
        },
        querystring: documentLocaleQuerystringSchema,
        summary: "Trade-in receipt HTML",
        tags: ["trade-ins"],
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const tradeIn = await getTradeIn(app.prisma, id);
      const html = await renderTradeInReceiptHtml(app.prisma, tradeIn, {
        locale: parseDocumentLocaleQuery(req.query),
      });
      return reply.type("text/html").send(html);
    }
  );
};
