import { AppError } from "@shared/errors/app-error.js";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requirePermission } from "../middlewares/rbac.js";
import {
  fetchDocumentPdf,
  invoicingEmailAvailable,
  recheckDocumentSettlement,
  sendDocumentEmail,
} from "../services/invoicing.service.js";
import { isModuleEnabled } from "../utils/modules.js";

/** O documento só se serve se estiver ligado a uma reparação ou venda
 * desta loja — o id do provider é sequencial e adivinhável. */
async function assertLocalDocument(
  prisma: {
    job: { findFirst: (a: never) => Promise<unknown> };
    sale: { findFirst: (a: never) => Promise<unknown> };
  },
  docId: string
): Promise<void> {
  const [job, sale] = await Promise.all([
    prisma.job.findFirst({
      select: { id: true },
      where: { invoiceDocId: docId },
    } as never),
    prisma.sale.findFirst({
      select: { id: true },
      where: { invoiceDocId: docId },
    } as never),
  ]);
  if (!(job || sale)) {
    throw new AppError("NOT_FOUND");
  }
}

const docParams = z.object({
  // ids do InvoiceXpress são alfanuméricos — separadores (/, ., ?, #, %)
  // mudariam o path/query do pedido autenticado ao provider.
  docId: z.string().regex(/^[A-Za-z0-9_-]+$/),
  docType: z.enum(["FS", "FR"]),
});

// Lightweight capability probe for POS/job UIs — staff roles have no
// `settings` permission, so they cannot read /api/settings/invoicing to
// know whether the "Emitir fatura" action should render. Reveals only
// booleans, never credentials.
// biome-ignore lint/suspicious/useAwait: FastifyPluginAsync requires async
export const invoicingRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    "/status",
    {
      schema: {
        tags: ["invoicing"],
        summary: "Whether invoicing is enabled and ready to issue documents",
      },
      preHandler: [requirePermission({ sales: ["view"] })],
    },
    async (_req, reply) => {
      const row = await app.prisma.shopSettings.findUnique({
        where: { id: "default" },
      });
      return reply.send({
        emailAvailable: await invoicingEmailAvailable(app.prisma),
        enabled: Boolean(row?.invoicingEnabled),
        module: isModuleEnabled(row, "invoicing"),
      });
    }
  );

  // Envia o documento emitido por email ao cliente (InvoiceXpress
  // email-document). Só faz sentido quando o cliente tem email — a UI
  // esconde a opção caso contrário.
  app.post(
    "/documents/:docType/:docId/email",
    {
      schema: {
        body: {
          properties: {
            email: { format: "email", type: "string" },
            name: { type: "string" },
          },
          required: ["email"],
          type: "object",
        },
        tags: ["invoicing"],
      },
      preHandler: [requirePermission({ payments: ["create"] })],
    },
    async (req, reply) => {
      const params = docParams.parse(req.params);
      await assertLocalDocument(app.prisma, params.docId);
      const body = req.body as { email: string; name?: string };
      await sendDocumentEmail(app.prisma, {
        docId: params.docId,
        docType: params.docType,
        email: body.email,
        name: body.name ?? "",
      });
      return reply.status(204).send();
    }
  );

  // Re-verificação explícita de uma FS cuja liquidação ficou incógnita.
  // Não emite nada: lê primeiro e só liquida o documento já ligado à venda
  // ou reparação local.
  app.post(
    "/documents/:docType/:docId/settle",
    {
      schema: { tags: ["invoicing"] },
      preHandler: [requirePermission({ payments: ["create"] })],
    },
    async (req, reply) => {
      const params = docParams.parse(req.params);
      await assertLocalDocument(app.prisma, params.docId);
      const result = await recheckDocumentSettlement(
        app.prisma,
        params.docId,
        params.docType
      );
      return reply.send({ pending: !result.settled, settled: result.settled });
    }
  );

  // PDF pedido ao InvoiceXpress na hora — o link público temporário nunca
  // é gravado nem exposto; só os bytes chegam ao operador.
  app.get(
    "/documents/:docType/:docId/pdf",
    {
      schema: { tags: ["invoicing"] },
      preHandler: [requirePermission({ payments: ["create"] })],
    },
    async (req, reply) => {
      const params = docParams.parse(req.params);
      await assertLocalDocument(app.prisma, params.docId);
      const pdf = await fetchDocumentPdf(
        app.prisma,
        params.docId,
        params.docType
      );
      return reply
        .header("content-disposition", 'inline; filename="documento.pdf"')
        .type("application/pdf")
        .send(pdf);
    }
  );
};
