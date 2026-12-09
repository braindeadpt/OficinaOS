import { AppError } from "@shared/errors/app-error.js";
import type { PermissionCheck } from "@shared/permissions";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { requirePermission } from "../middlewares/rbac.js";
import {
  createTradeListing,
  getTradeListingPrefill,
  getTradeListingState,
  renderJobPhotoForTrade,
  type TradeListingSource,
  tradeListingWriteSchema,
} from "../services/trade-listings.service.js";
import { resolveZodErrors } from "../utils/resolve-validation-messages.js";

function sourceFromParams(params: unknown): {
  source: TradeListingSource;
  sourceId: string;
} {
  const parsed = params as { source?: string; sourceId?: string };
  if (
    (parsed.source !== "job" && parsed.source !== "tradein") ||
    !parsed.sourceId
  ) {
    throw new AppError("RESOURCE_NOT_FOUND");
  }
  return { source: parsed.source, sourceId: parsed.sourceId };
}

function viewPermission(source: TradeListingSource): PermissionCheck {
  return source === "job" ? { jobs: ["view"] } : { tradeins: ["view"] };
}

function editPermission(source: TradeListingSource): PermissionCheck {
  return source === "job" ? { jobs: ["edit"] } : { tradeins: ["edit"] };
}

function requireSourcePermission(kind: "edit" | "view") {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const params = req.params as { source?: string };
    if (params.source !== "job" && params.source !== "tradein") {
      // A validação JSON Schema da rota devolve o 400; sair aqui evita que
      // um fonte inválido execute qualquer verificação de permissão errada.
      return;
    }
    const permission =
      kind === "edit"
        ? editPermission(params.source)
        : viewPermission(params.source);
    await requirePermission(permission)(req, reply);
  };
}

function validateWrite(req: FastifyRequest) {
  const parsed = tradeListingWriteSchema.safeParse(req.body);
  if (!parsed.success) {
    throw new AppError("VALIDATION_ERROR", {
      errors: resolveZodErrors(parsed.error.flatten().fieldErrors, req.locale),
    });
  }
  return parsed.data;
}

// Criação de anúncios Trade a partir de fichas/retomas. O payload de escrita
// é strict de propósito: a API só aceita campos de equipamento — nunca IMEI,
// descrição livre ou dados do cliente.
// biome-ignore lint/suspicious/useAwait: FastifyPluginAsync requires async
export const tradeListingsRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    "/:source/:sourceId/prefill",
    {
      preHandler: [requireSourcePermission("view")],
      schema: {
        params: {
          properties: {
            source: { enum: ["job", "tradein"], type: "string" },
            sourceId: { type: "string" },
          },
          required: ["source", "sourceId"],
          type: "object",
        },
        querystring: {
          properties: { condition: { type: "string" } },
          type: "object",
        },
        summary: "Prefill a privacy-safe Trade listing draft",
        tags: ["trade"],
      },
    },
    async (req, reply) => {
      const { source, sourceId } = sourceFromParams(req.params);
      const condition = (req.query as { condition?: string }).condition;
      return reply.send(
        await getTradeListingPrefill(app.prisma, source, sourceId, condition)
      );
    }
  );

  app.get(
    "/:source/:sourceId/photos/:photoId/rendered",
    {
      preHandler: [requireSourcePermission("view")],
      schema: {
        params: {
          properties: {
            source: { enum: ["job", "tradein"], type: "string" },
            sourceId: { type: "string" },
            photoId: { type: "string" },
          },
          required: ["source", "sourceId", "photoId"],
          type: "object",
        },
        summary: "Render the exact static WebP photo that would be sent",
        tags: ["trade"],
      },
    },
    async (req, reply) => {
      const { source, sourceId } = sourceFromParams(req.params);
      const { photoId } = req.params as { photoId: string };
      if (source !== "job") {
        throw new AppError("RESOURCE_NOT_FOUND");
      }
      const rendered = await renderJobPhotoForTrade(
        app.prisma,
        sourceId,
        photoId
      );
      return reply
        .header("cache-control", "private, no-store")
        .header("content-type", "image/webp")
        .send(rendered);
    }
  );

  app.post(
    "/:source/:sourceId",
    {
      preHandler: [requireSourcePermission("edit")],
      schema: {
        body: { additionalProperties: true, type: "object" },
        params: {
          properties: {
            source: { enum: ["job", "tradein"], type: "string" },
            sourceId: { type: "string" },
          },
          required: ["source", "sourceId"],
          type: "object",
        },
        summary: "Create or idempotently update the Trade listing",
        tags: ["trade"],
      },
    },
    async (req, reply) => {
      const { source, sourceId } = sourceFromParams(req.params);
      return reply.send(
        await createTradeListing(
          app.prisma,
          source,
          sourceId,
          validateWrite(req)
        )
      );
    }
  );

  app.get(
    "/:source/:sourceId",
    {
      preHandler: [requireSourcePermission("view")],
      schema: {
        params: {
          properties: {
            source: { enum: ["job", "tradein"], type: "string" },
            sourceId: { type: "string" },
          },
          required: ["source", "sourceId"],
          type: "object",
        },
        summary: "Read the local and remote Trade listing state",
        tags: ["trade"],
      },
    },
    async (req, reply) => {
      const { source, sourceId } = sourceFromParams(req.params);
      return reply.send(
        await getTradeListingState(app.prisma, source, sourceId)
      );
    }
  );
};
