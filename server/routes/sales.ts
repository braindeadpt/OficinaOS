import { AppError } from "@shared/errors/app-error.js";
import { createCreditNoteSchema } from "@shared/schemas/credit-note.schema";
import { issueInvoiceSchema } from "@shared/schemas/job.schema";
import {
  createSaleSchema,
  listSalesQuerySchema,
} from "@shared/schemas/sale.schema";
import type { FastifyPluginAsync } from "fastify";
import { resolveUrls } from "../config/env.js";
import {
  documentLocaleQuerystringSchema,
  parseDocumentLocaleQuery,
} from "../lib/document-locale.js";
import { requirePermission } from "../middlewares/rbac.js";
import { findShopSettingsUnique } from "../repositories/settings.repository.js";
import {
  createCreditNoteForSale,
  listCreditNotesForEntity,
} from "../services/credit-note.service.js";
import {
  buildSaleReceiptEscPos,
  sendEscPos,
} from "../services/escpos.service.js";
import {
  isSaleInvoiceOutcomeUnknown,
  issueInvoiceForSale,
} from "../services/invoicing.service.js";
import { saleMargin } from "../services/margin.service.js";
import { renderSaleReceiptHtml } from "../services/receipt.service.js";
import {
  create as createSale,
  getById as getSaleById,
  list as listSales,
} from "../services/sale.service.js";
import { isModuleEnabled } from "../utils/modules.js";
import { getRole, getUserId } from "../utils/request.js";
import { resolveZodErrors } from "../utils/resolve-validation-messages.js";

function withInvoiceOutcomeState<
  T extends { id: string; invoiceDocId?: string | null },
>(sale: T): T & { invoiceOutcomeUnknown: boolean } {
  return {
    ...sale,
    invoiceOutcomeUnknown:
      !sale.invoiceDocId && isSaleInvoiceOutcomeUnknown(sale.id),
  };
}

// biome-ignore lint/suspicious/useAwait: FastifyPluginAsync requires async
export const saleRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", requirePermission({ sales: ["view"] }));

  app.get(
    "/",
    {
      schema: {
        tags: ["sales"],
        summary: "List counter sales",
        querystring: { type: "object", additionalProperties: true },
      },
    },
    async (req, reply) => {
      const parsed = listSalesQuerySchema.safeParse(req.query ?? {});
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            req.locale
          ),
        });
      }
      if (parsed.data.invoiced) {
        const settings = await app.prisma.shopSettings.findUnique({
          select: {
            cloudEntitlements: true,
            cloudSyncedAt: true,
            invoicingEnabled: true,
          },
          where: { id: "default" },
        });
        if (
          !(
            settings?.invoicingEnabled && isModuleEnabled(settings, "invoicing")
          )
        ) {
          return reply.send({
            invoicingInactive: true,
            nextCursor: null,
            sales: [],
          });
        }
      }
      const result = await listSales(app.prisma, parsed.data);
      return reply.send({
        ...result,
        sales: result.sales.map(withInvoiceOutcomeState),
      });
    }
  );

  app.post(
    "/",
    {
      schema: {
        tags: ["sales"],
        summary: "Create a counter sale (POS checkout)",
        body: { type: "object", additionalProperties: true },
      },
      preHandler: [requirePermission({ sales: ["create"] })],
    },
    async (req, reply) => {
      const parsed = createSaleSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            req.locale
          ),
        });
      }
      const userId = getUserId(req);
      const pricePerm = await app.auth.api.userHasPermission({
        body: {
          role: getRole(req),
          permissions: { parts: ["overridePrice"] },
        },
      });
      const sale = await createSale(app.prisma, app, parsed.data, userId, {
        canOverridePrice: Boolean(pricePerm.success),
      });
      return reply.status(201).send(sale);
    }
  );

  app.get(
    "/:id",
    {
      schema: {
        tags: ["sales"],
        summary: "Get a counter sale by ID",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const sale = await getSaleById(app.prisma, id);
      if (!sale) {
        throw new AppError("SALE_NOT_FOUND");
      }
      const costPerm = await app.auth.api.userHasPermission({
        body: {
          role: getRole(req),
          permissions: { parts: ["viewCost"] },
        },
      });
      const saleWithState = withInvoiceOutcomeState(sale);
      if (!costPerm.success) {
        return reply.send({
          ...saleWithState,
          items: saleWithState.items.map(
            ({ unitCostAtUse: _cost, ...item }) => item
          ),
        });
      }
      const margin = await saleMargin(app.prisma, sale);
      return reply.send({ ...saleWithState, margin });
    }
  );

  app.get(
    "/:id/receipt",
    {
      schema: {
        tags: ["sales"],
        summary: "Get POS sale receipt HTML",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        querystring: documentLocaleQuerystringSchema,
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const sale = await getSaleById(app.prisma, id);
      if (!sale) {
        throw new AppError("SALE_NOT_FOUND");
      }

      const { appUrl: baseUrl } = resolveUrls();
      if (!baseUrl) {
        app.log.warn("APP_URL is not set — sale receipt QR will not work");
      }

      const html = await renderSaleReceiptHtml(
        app.prisma,
        sale as unknown as Parameters<typeof renderSaleReceiptHtml>[1],
        baseUrl,
        { locale: parseDocumentLocaleQuery(req.query) }
      );

      return reply
        .header("Content-Type", "text/html; charset=utf-8")
        .send(html);
    }
  );

  app.post(
    "/:id/invoice",
    {
      schema: {
        tags: ["sales"],
        summary:
          "Issue the fiscal document (InvoiceXpress) for a completed sale",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
      preHandler: [requirePermission({ sales: ["create"] })],
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = issueInvoiceSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR");
      }
      const issued = await issueInvoiceForSale(
        app.prisma,
        id,
        app.log,
        parsed.data
      );
      return reply.status(201).send(issued);
    }
  );

  // Notas de crédito sobre o documento emitido: a seleção de linhas e o
  // motivo vêm do pedido, os valores fiscais derivam sempre do original no
  // serviço de faturação. Os efeitos locais (stock e caixa) registam-se uma
  // única vez na confirmação; a reconciliação fiscal segue pela referência.
  app.post(
    "/:id/credit-note",
    {
      schema: {
        tags: ["sales"],
        summary: "Issue a credit note over the entity's fiscal document",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
      preHandler: [requirePermission({ payments: ["create"] })],
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = createCreditNoteSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            req.locale
          ),
        });
      }
      if (parsed.data.returnStock) {
        // A devolução física altera o inventário — pagamentos:create sozinha
        // não pode escrever stock através da nota de crédito.
        await requirePermission({ parts: ["manageCatalog"] })(req, reply);
      }
      const result = await createCreditNoteForSale(
        app.prisma,
        id,
        parsed.data,
        getUserId(req),
        app.log
      );
      return reply.status(201).send(result.note);
    }
  );

  app.get(
    "/:id/credit-notes",
    {
      schema: {
        tags: ["sales"],
        summary: "List credit notes linked to the entity's fiscal document",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
      preHandler: [requirePermission({ payments: ["view"] })],
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const result = await listCreditNotesForEntity(app.prisma, {
        saleId: id,
      } as never);
      return reply.send(result);
    }
  );

  app.post(
    "/:id/print-receipt",
    {
      schema: {
        tags: ["sales"],
        summary: "Print sale receipt on the configured ESC/POS network printer",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        querystring: documentLocaleQuerystringSchema,
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const sale = await getSaleById(app.prisma, id);
      if (!sale) {
        throw new AppError("SALE_NOT_FOUND");
      }
      const settings = await findShopSettingsUnique(app.prisma);
      const data = buildSaleReceiptEscPos(
        settings,
        sale as unknown as Parameters<typeof buildSaleReceiptEscPos>[1],
        { locale: parseDocumentLocaleQuery(req.query) }
      );
      await sendEscPos(settings, data);
      return reply.send({ ok: true });
    }
  );
};
