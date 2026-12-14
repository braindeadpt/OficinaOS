import { AppError } from "@shared/errors/app-error.js";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requirePermission } from "../middlewares/rbac.js";
import {
  fetchDocumentCreditNotes,
  fetchDocumentDetail,
  fetchDocumentPdf,
  invoicingEmailAvailable,
  recheckDocumentSettlement,
  sendDocumentEmail,
  verifyDocumentTypeForReconciliation,
} from "../services/invoicing.service.js";
import { isModuleEnabled } from "../utils/modules.js";

/** O documento só se serve se estiver ligado a uma reparação ou venda
 * desta loja — o id do provider é sequencial e adivinhável. */
async function assertLocalDocument(
  prisma: {
    creditNote?: {
      findFirst: (a: never) => Promise<unknown>;
    };
    job: {
      findFirst: (a: never) => Promise<unknown>;
      updateMany: (a: never) => Promise<unknown>;
    };
    sale: {
      findFirst: (a: never) => Promise<unknown>;
      updateMany: (a: never) => Promise<unknown>;
    };
  },
  docId: string,
  docType: "FS" | "FR" | "NC"
): Promise<{ settlementPending: boolean }> {
  // Uma NC pertence à loja através do registo local da operação — o id é
  // sequencial e adivinhável, tal como o do documento original.
  if (docType === "NC") {
    const note = prisma.creditNote
      ? await prisma.creditNote.findFirst({
          select: { id: true },
          where: { creditDocId: docId },
        } as never)
      : null;
    if (!note) {
      throw new AppError("NOT_FOUND");
    }
    return { settlementPending: false };
  }
  const exactWhere = { invoiceDocId: docId, invoiceDocType: docType };
  const [job, sale] = await Promise.all([
    prisma.job.findFirst({
      select: { id: true, invoiceSettlementPending: true },
      where: exactWhere,
    } as never),
    prisma.sale.findFirst({
      select: { id: true, invoiceSettlementPending: true },
      where: exactWhere,
    } as never),
  ]);
  const local = (job ?? sale) as { invoiceSettlementPending?: boolean } | null;
  if (local) {
    return { settlementPending: local.invoiceSettlementPending === true };
  }

  // Gravações antigas de fallback podiam guardar só o ID. Antes de aceitar o
  // tipo pedido, o documento é relido no serviço e tem de trazer a referência
  // local; só essa prova autoriza e repara o tipo em falta.
  const legacyWhere = { invoiceDocId: docId, invoiceDocType: null };
  const [legacyJob, legacySale] = await Promise.all([
    prisma.job.findFirst({
      select: {
        id: true,
        invoiceSettlementPending: true,
        jobCode: true,
      },
      where: legacyWhere,
    } as never),
    prisma.sale.findFirst({
      select: {
        id: true,
        invoiceSettlementPending: true,
        saleCode: true,
      },
      where: legacyWhere,
    } as never),
  ]);
  const legacy = (legacyJob ?? legacySale) as {
    id: string;
    invoiceSettlementPending?: boolean;
    jobCode?: string;
    saleCode?: string;
  } | null;
  if (!legacy) {
    throw new AppError("NOT_FOUND");
  }
  const reference = legacy.jobCode ?? legacy.saleCode;
  if (!reference) {
    throw new AppError("NOT_FOUND");
  }
  await verifyDocumentTypeForReconciliation(prisma as never, {
    docId,
    docType,
    reference,
  });
  const repair = {
    data: { invoiceDocType: docType },
    where: { id: legacy.id, invoiceDocType: null },
  };
  if (legacyJob) {
    await prisma.job.updateMany(repair as never);
  } else {
    await prisma.sale.updateMany(repair as never);
  }
  return { settlementPending: legacy.invoiceSettlementPending === true };
}

const docParams = z.object({
  // ids do InvoiceXpress são alfanuméricos — separadores (/, ., ?, #, %)
  // mudariam o path/query do pedido autenticado ao provider.
  docId: z.string().regex(/^[A-Za-z0-9_-]+$/),
  docType: z.enum(["FS", "FR", "NC"]),
});

// A liquidação só existe nas faturas de venda — uma NC não é um documento
// a receber e nunca pode entrar neste endpoint nem reparar vínculos antigos.
const invoiceDocParams = docParams.extend({
  docType: z.enum(["FS", "FR"]),
});

function parseDocumentParams(params: unknown) {
  const parsed = docParams.safeParse(params);
  if (!parsed.success) {
    throw new AppError("VALIDATION_ERROR");
  }
  return parsed.data;
}

/** Leitura usada pelo diálogo da NC: só os dados necessários à seleção e
 * ao cálculo — nunca ids externos, referências nem permalinks públicos. */
function projectDocumentForCreditNote(document: {
  lines?: unknown;
  netTotal?: unknown;
  taxTotal?: unknown;
}) {
  return {
    lines: document.lines ?? [],
    netTotal: document.netTotal ?? null,
    taxTotal: document.taxTotal ?? null,
  };
}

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

  // Lista durável das liquidações que ficaram por confirmar. É a porta de
  // recuperação depois de refresh/reinício, incluindo vendas POS que já não
  // têm o toast imediato da emissão.
  app.get(
    "/pending-settlements",
    {
      schema: { tags: ["invoicing"] },
      preHandler: [requirePermission({ payments: ["create"] })],
    },
    async (_req, reply) => {
      const [jobs, sales] = await Promise.all([
        app.prisma.job.findMany({
          select: {
            customer: { select: { name: true } },
            id: true,
            invoiceDocId: true,
            invoiceDocType: true,
            invoiceNumber: true,
            invoiceSettlementOutcomeUnknown: true,
            invoicedAt: true,
            jobCode: true,
          },
          where: { invoiceSettlementPending: true },
        }),
        app.prisma.sale.findMany({
          select: {
            customer: { select: { name: true } },
            id: true,
            invoiceDocId: true,
            invoiceDocType: true,
            invoiceNumber: true,
            invoiceSettlementOutcomeUnknown: true,
            invoicedAt: true,
            saleCode: true,
          },
          where: { invoiceSettlementPending: true },
        }),
      ]);
      const items = [
        ...jobs.map((job) => ({
          code: job.jobCode,
          customerName: job.customer.name,
          docId: job.invoiceDocId,
          docType: job.invoiceDocType,
          entity: "job" as const,
          entityId: job.id,
          invoicedAt: job.invoicedAt,
          number: job.invoiceNumber,
          outcomeUnknown: job.invoiceSettlementOutcomeUnknown,
        })),
        ...sales.map((sale) => ({
          code: sale.saleCode,
          customerName: sale.customer?.name ?? null,
          docId: sale.invoiceDocId,
          docType: sale.invoiceDocType,
          entity: "sale" as const,
          entityId: sale.id,
          invoicedAt: sale.invoicedAt,
          number: sale.invoiceNumber,
          outcomeUnknown: sale.invoiceSettlementOutcomeUnknown,
        })),
      ]
        .filter(
          (
            item
          ): item is typeof item & { docId: string; docType: "FS" | "FR" } =>
            typeof item.docId === "string" &&
            (item.docType === "FS" || item.docType === "FR")
        )
        .sort((a, b) => {
          const left = a.invoicedAt ? new Date(a.invoicedAt).getTime() : 0;
          const right = b.invoicedAt ? new Date(b.invoicedAt).getTime() : 0;
          return right - left;
        });
      return reply.send({ items });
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
      const params = parseDocumentParams(req.params);
      await assertLocalDocument(app.prisma, params.docId, params.docType);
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

  // Documento original lido no serviço de faturação — alimenta o diálogo
  // de seleção da nota de crédito com as linhas e quantidades atuais.
  app.get(
    "/documents/:docType/:docId",
    {
      schema: { tags: ["invoicing"] },
      preHandler: [requirePermission({ payments: ["view"] })],
    },
    async (req, reply) => {
      const params = parseDocumentParams(req.params);
      if (params.docType === "NC") {
        throw new AppError("VALIDATION_ERROR");
      }
      await assertLocalDocument(app.prisma, params.docId, params.docType);
      const document = await fetchDocumentDetail(
        app.prisma,
        params.docId,
        params.docType
      );
      return reply.send({ document: projectDocumentForCreditNote(document) });
    }
  );

  // O que já foi creditado por linha no original — inclui notas emitidas
  // fora da app. É o que define quanto ainda se pode creditar por linha.
  app.get(
    "/documents/:docType/:docId/credit-notes",
    {
      schema: { tags: ["invoicing"] },
      preHandler: [requirePermission({ payments: ["view"] })],
    },
    async (req, reply) => {
      const params = parseDocumentParams(req.params);
      if (params.docType === "NC") {
        throw new AppError("VALIDATION_ERROR");
      }
      await assertLocalDocument(app.prisma, params.docId, params.docType);
      const result = await fetchDocumentCreditNotes(
        app.prisma,
        params.docId,
        params.docType
      );
      return reply.send({
        creditNotes: result?.creditNotes ?? [],
        creditedByLine: result?.creditedByLine ?? [],
      });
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
      const parsedParams = invoiceDocParams.safeParse(req.params);
      if (!parsedParams.success) {
        throw new AppError("VALIDATION_ERROR");
      }
      const params = parsedParams.data;
      const local = await assertLocalDocument(
        app.prisma,
        params.docId,
        params.docType
      );
      if (!local.settlementPending) {
        // Uma ação antiga pode ficar visível depois de outra verificação já
        // ter confirmado a liquidação. O documento local certo responde como
        // confirmado; só vínculos ausentes/errados continuam 404.
        return reply.send({ pending: false, settled: true });
      }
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
      const params = parseDocumentParams(req.params);
      await assertLocalDocument(app.prisma, params.docId, params.docType);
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
