import { AppError } from "@shared/errors/app-error.js";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requirePermission } from "../middlewares/rbac.js";
import {
  completeTradeLink,
  disconnectTrade,
  getTradeStatus,
  startTradeLink,
} from "../services/trade.service.js";
import { resolveZodErrors } from "../utils/resolve-validation-messages.js";

const pollSchema = z.strictObject({
  deviceCode: z.string().min(16).max(200),
});

// Device-code link to OficinaOS Trade. The mc_* token never leaves this
// server-side service: connect/poll returns only the public pairing state.
// biome-ignore lint/suspicious/useAwait: FastifyPluginAsync requires async
export const tradeRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", requirePermission({ settings: ["view"] }));

  app.get(
    "/",
    {
      schema: {
        tags: ["settings"],
        summary: "OficinaOS Trade connection status",
      },
    },
    async (_req, reply) => reply.send(await getTradeStatus(app.prisma))
  );

  app.post(
    "/connect/start",
    {
      preHandler: [requirePermission({ settings: ["edit"] })],
      schema: {
        tags: ["settings"],
        summary: "Start OficinaOS Trade device-code linking",
      },
    },
    async (_req, reply) => reply.send(await startTradeLink(app.prisma))
  );

  app.post(
    "/connect/poll",
    {
      preHandler: [requirePermission({ settings: ["edit"] })],
      schema: {
        tags: ["settings"],
        summary: "Poll OficinaOS Trade device-code approval",
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            deviceCode: { type: "string", minLength: 16, maxLength: 200 },
          },
          required: ["deviceCode"],
        },
      },
    },
    async (req, reply) => {
      const parsed = pollSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            req.locale
          ),
        });
      }
      return reply.send(
        await completeTradeLink(app.prisma, parsed.data.deviceCode)
      );
    }
  );

  app.delete(
    "/",
    {
      preHandler: [requirePermission({ settings: ["edit"] })],
      schema: {
        tags: ["settings"],
        summary: "Disconnect this installation from OficinaOS Trade",
      },
    },
    async (_req, reply) => reply.send(await disconnectTrade(app.prisma))
  );
};
