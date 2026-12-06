import formbody from "@fastify/formbody";
import type { PrismaClient } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import {
  createPartSchema,
  createStockMovementSchema,
  listPartsQuerySchema,
  togglePartStatusSchema,
  updatePartSchema,
} from "@shared/schemas/parts-catalog.schema";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { loadEnv, resolveUrls } from "../config/env.js";
import { requirePermission } from "../middlewares/rbac.js";
import {
  inventoryAtPreview,
  inventoryAtXml,
} from "../services/inventory-at.service.js";
import {
  getInventoryAtExport,
  INVENTORY_AT_EXPORT_COOKIE_PREFIX,
  INVENTORY_EXPORT_TTL_SECONDS,
  storeInventoryAtExport,
} from "../services/inventory-at-export-store.js";
import {
  create as createPart,
  remove as deletePart,
  getById as getPartById,
  list as listParts,
  stockValuation,
  toggleActive,
  update as updatePart,
} from "../services/parts-catalog.service.js";
import { restockForecast } from "../services/restock-forecast.service.js";
import { suggestRestock } from "../services/restock-suggestion.service.js";
import {
  listMovementsQuerySchema,
  listByPart as listStockMovements,
  recordAdjustment,
  recordPurchase,
} from "../services/stock-movement.service.js";
import { getRole, getUserId } from "../utils/request.js";
import { resolveZodErrors } from "../utils/resolve-validation-messages.js";

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const EXPORT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INVENTORY_FILENAME_PATTERN = /^inventario-at-(\d{4}-\d{2}-\d{2})\.xml$/;

function isCalendarDate(date: string): boolean {
  if (!DATE_PATTERN.test(date)) {
    return false;
  }
  const [year, month, day] = date.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    year >= 2000 &&
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function stripCost<T extends Record<string, unknown>>(
  part: T,
  allowed: boolean
) {
  if (allowed) {
    return part;
  }
  const { costPrice: _costPrice, ...rest } = part;
  return rest;
}

function stripMovementCost<T extends Record<string, unknown>>(
  movement: T,
  allowed: boolean
) {
  if (allowed) {
    return movement;
  }
  const { unitCost: _unitCost, ...rest } = movement;
  return rest;
}

async function inventoryXmlForExport(
  prisma: PrismaClient,
  date: string,
  acceptExcluded: boolean
) {
  const preview = await inventoryAtPreview(prisma, date);
  if (!preview.taxRegistrationNumber) {
    throw new AppError("VALIDATION_ERROR", {
      errors: {
        shopTaxId: [
          preview.warnings.includes("invalid_tax_id")
            ? "validations.invalid_shop_tax_id"
            : "validations.required",
        ],
      },
    });
  }
  const excludedRows = preview.rows.filter(
    (row) =>
      row.quantity < 0 ||
      (row.quantity > 0 && (!row.code || row.totalValue === null))
  );
  if (excludedRows.length > 0 && !acceptExcluded) {
    throw new AppError("INVENTORY_AT_ROWS_EXCLUDED", {
      excludedCount: excludedRows.length,
      excludedRows,
    });
  }
  const rows = preview.rows.filter(
    (row) => row.quantity > 0 && row.code && row.totalValue !== null
  );
  if (rows.length === 0 && preview.rows.length > 0) {
    throw new AppError("VALIDATION_ERROR", {
      errors: { inventory: ["validations.inventory_at_rows_invalid"] },
    });
  }
  return inventoryAtXml({
    endDate: preview.endDate,
    fiscalYear: preview.fiscalYear,
    rows,
    taxRegistrationNumber: preview.taxRegistrationNumber,
  });
}

export const partsRoutes: FastifyPluginAsync = async (app) => {
  await app.register(formbody);

  app.addHook("preHandler", requirePermission({ parts: ["viewCatalog"] }));

  async function canViewCost(req: FastifyRequest) {
    const result = await app.auth.api.userHasPermission({
      body: { role: getRole(req), permissions: { parts: ["viewCost"] } },
    });
    return result.success;
  }

  app.get(
    "/",
    {
      schema: {
        tags: ["parts"],
        summary: "List parts",
        querystring: { type: "object", additionalProperties: true },
      },
    },
    async (req, reply) => {
      const parsed = listPartsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            req.locale
          ),
        });
      }
      const allowed = await canViewCost(req);
      const result = await listParts(app.prisma, parsed.data);
      return reply.send({
        ...result,
        parts: result.parts.map((part) => stripCost(part, allowed)),
        ...(allowed
          ? { stockValuation: await stockValuation(app.prisma) }
          : {}),
      });
    }
  );

  app.get(
    "/inventory-at/preview",
    {
      preHandler: [requirePermission({ parts: ["manageCatalog"] })],
    },
    async (req) => {
      const q = req.query as { date?: string };
      const now = new Date();
      const date = q.date || `${now.getFullYear() - 1}-12-31`;
      if (!isCalendarDate(date)) {
        throw new AppError("VALIDATION_ERROR");
      }
      const preview = await inventoryAtPreview(app.prisma, date);
      if (await canViewCost(req)) {
        return preview;
      }
      return {
        ...preview,
        rows: preview.rows.map((row) => ({
          ...row,
          totalValue: null,
          unitCost: null,
        })),
      };
    }
  );

  app.get(
    "/inventory-at/export",
    {
      preHandler: [requirePermission({ parts: ["manageCatalog"] })],
    },
    async (req, reply) => {
      const q = req.query as {
        acceptExcluded?: string;
        date?: string;
      };
      const now = new Date();
      const date = q.date || `${now.getFullYear() - 1}-12-31`;
      if (!isCalendarDate(date)) {
        throw new AppError("VALIDATION_ERROR");
      }
      if (!(await canViewCost(req))) {
        throw new AppError("FORBIDDEN");
      }
      const xml = await inventoryXmlForExport(
        app.prisma,
        date,
        q.acceptExcluded === "true"
      );
      return reply
        .header("cache-control", "no-store")
        .header(
          "content-disposition",
          `attachment; filename="inventario-at-${date}.xml"`
        )
        .type("application/xml; charset=utf-8")
        .send(xml);
    }
  );

  app.post(
    "/inventory-at/export/prepare",
    {
      preHandler: [requirePermission({ parts: ["manageCatalog"] })],
    },
    async (req, reply) => {
      const body = (req.body ?? {}) as {
        acceptExcluded?: boolean;
        date?: string;
      };
      const now = new Date();
      const date = body.date || `${now.getFullYear() - 1}-12-31`;
      if (!isCalendarDate(date)) {
        throw new AppError("VALIDATION_ERROR");
      }
      if (!(await canViewCost(req))) {
        throw new AppError("FORBIDDEN");
      }
      const xml = await inventoryXmlForExport(
        app.prisma,
        date,
        body.acceptExcluded === true
      );
      const prepared = storeInventoryAtExport(xml, getUserId(req), date);
      const env = loadEnv();
      const { apiUrl } = resolveUrls(env);
      const secure = (env.APP_URL ?? apiUrl).startsWith("https://");
      return reply
        .header("cache-control", "no-store")
        .setCookie(
          `${INVENTORY_AT_EXPORT_COOKIE_PREFIX}${prepared.id}`,
          prepared.secret,
          {
            httpOnly: true,
            maxAge: INVENTORY_EXPORT_TTL_SECONDS,
            path: "/api/parts/inventory-at/export/inline",
            sameSite: secure ? "none" : "lax",
            secure,
          }
        )
        .send({ exportId: prepared.id });
    }
  );

  const inlineExportHandler = async (
    req: FastifyRequest,
    reply: FastifyReply
  ) => {
    const params = req.params as { exportId?: string; filename?: string };
    const filenameMatch = INVENTORY_FILENAME_PATTERN.exec(
      params.filename ?? ""
    );
    if (
      !(
        EXPORT_ID_PATTERN.test(params.exportId ?? "") &&
        filenameMatch &&
        isCalendarDate(filenameMatch[1])
      )
    ) {
      throw new AppError("VALIDATION_ERROR");
    }
    if (!(await canViewCost(req))) {
      throw new AppError("FORBIDDEN");
    }
    const date = filenameMatch[1];
    const secret =
      req.cookies?.[`${INVENTORY_AT_EXPORT_COOKIE_PREFIX}${params.exportId}`];
    const xml = getInventoryAtExport(
      params.exportId,
      getUserId(req),
      date,
      secret
    );
    if (!xml) {
      throw new AppError("NOT_FOUND");
    }
    return reply
      .header("cache-control", "no-store")
      .header(
        "content-disposition",
        `inline; filename="inventario-at-${date}.xml"`
      )
      .type("application/xml; charset=utf-8")
      .send(xml);
  };

  const inlineExportOptions = {
    preHandler: [requirePermission({ parts: ["manageCatalog"] })],
  };

  app.get(
    "/inventory-at/export/inline/:exportId/:filename",
    inlineExportOptions,
    inlineExportHandler
  );
  app.post(
    "/inventory-at/export/inline/:exportId/:filename",
    inlineExportOptions,
    inlineExportHandler
  );

  app.get(
    "/:id/restock-suggestion",
    {
      schema: {
        tags: ["parts"],
        summary:
          "Restock suggestion from the movement ledger's average consumption",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const suggestion = await suggestRestock(app.prisma, id);
      if (!suggestion) {
        throw new AppError("PART_NOT_FOUND");
      }
      return suggestion;
    }
  );

  app.get(
    "/:id",
    {
      schema: {
        tags: ["parts"],
        summary: "Get part by ID",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const part = await getPartById(app.prisma, id);
      if (!part) {
        throw new AppError("PART_NOT_FOUND");
      }
      return reply.send(stripCost(part, await canViewCost(req)));
    }
  );

  app.post(
    "/",
    {
      preHandler: [requirePermission({ parts: ["manageCatalog"] })],
      schema: {
        tags: ["parts"],
        summary: "Create part",
        body: { type: "object", additionalProperties: true },
      },
    },
    async (req, reply) => {
      const parsed = createPartSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            req.locale
          ),
        });
      }
      const part = await createPart(app.prisma, parsed.data, getUserId(req));
      return reply.status(201).send(stripCost(part, await canViewCost(req)));
    }
  );

  app.patch(
    "/:id",
    {
      preHandler: [requirePermission({ parts: ["manageCatalog"] })],
      schema: {
        tags: ["parts"],
        summary: "Update part",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        body: { type: "object", additionalProperties: true },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = updatePartSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            req.locale
          ),
        });
      }
      if (parsed.data.costPrice !== undefined && !(await canViewCost(req))) {
        throw new AppError("FORBIDDEN");
      }
      const result = await updatePart(
        app.prisma,
        id,
        parsed.data,
        getUserId(req)
      );
      if (!result) {
        throw new AppError("PART_NOT_FOUND");
      }
      return reply.send(stripCost(result, await canViewCost(req)));
    }
  );

  app.patch(
    "/:id/status",
    {
      preHandler: [requirePermission({ parts: ["manageCatalog"] })],
      schema: {
        tags: ["parts"],
        summary: "Toggle part status",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        body: { type: "object", additionalProperties: true },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = togglePartStatusSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            req.locale
          ),
        });
      }
      const result = await toggleActive(app.prisma, id, parsed.data.isActive);
      if (!result) {
        throw new AppError("PART_NOT_FOUND");
      }
      return reply.send(stripCost(result, await canViewCost(req)));
    }
  );

  app.post(
    "/:id/stock-movements",
    {
      preHandler: [requirePermission({ parts: ["manageCatalog"] })],
      schema: {
        tags: ["parts"],
        summary: "Record a manual stock movement (purchase or adjustment)",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        body: { type: "object", additionalProperties: true },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = createStockMovementSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            req.locale
          ),
        });
      }
      const userId = getUserId(req);
      const { intent } = req.body as { intent?: string };

      if (intent !== "ADJUSTMENT" && parsed.data.quantity <= 0) {
        throw new AppError("VALIDATION_ERROR", {
          errors: { quantity: ["validations.valid_quantity"] },
        });
      }

      const result =
        intent === "ADJUSTMENT"
          ? await recordAdjustment(app.prisma, id, parsed.data, userId)
          : await recordPurchase(app.prisma, id, parsed.data, userId);

      if (!result) {
        throw new AppError("PART_NOT_FOUND");
      }
      const allowed = await canViewCost(req);
      const { costPrice: _costPrice, ...resultWithoutCost } = result as Record<
        string,
        unknown
      >;
      return reply.status(201).send({
        ...(allowed ? result : resultWithoutCost),
        movement: stripMovementCost(result.movement, allowed),
      });
    }
  );

  app.get(
    "/restock-forecast",
    {
      schema: {
        tags: ["parts"],
        summary:
          "Restock forecast: days-until-empty and suggested purchase quantity per part",
      },
    },
    async () => restockForecast(app.prisma)
  );

  app.get(
    "/:id/stock-movements",
    {
      schema: {
        tags: ["parts"],
        summary: "Stock movement history for a part",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        querystring: { type: "object", additionalProperties: true },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = listMovementsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR");
      }
      const allowed = await canViewCost(req);
      const result = await listStockMovements(app.prisma, id, parsed.data);
      return reply.send({
        ...result,
        movements: result.movements.map((movement) =>
          stripMovementCost(movement, allowed)
        ),
      });
    }
  );

  app.delete(
    "/:id",
    {
      preHandler: [requirePermission({ parts: ["manageCatalog"] })],
      schema: {
        tags: ["parts"],
        summary: "Delete part",
        params: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const result = await deletePart(app.prisma, id);
      if (!result) {
        throw new AppError("PART_NOT_FOUND");
      }
      return reply.status(204).send();
    }
  );
};
