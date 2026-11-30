import type { JobStatus } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import { closeCashSessionSchema } from "@shared/schemas/cash-session.schema.js";
import {
  ordersReportQuerySchema,
  reportsQuerySchema,
} from "@shared/schemas/reports.schema.js";
import type { FastifyPluginAsync } from "fastify";
import { resolveDocumentLocale } from "../lib/document-locale.js";
import { dashboardScope } from "../middlewares/dashboard-scope.js";
import { requirePermission } from "../middlewares/rbac.js";
import { findShopSettingsUnique } from "../repositories/settings.repository.js";
import { cashReport } from "../services/cash-report.service.js";
import {
  closeCashSession,
  getSessionWithReport,
  reopenCashSession,
} from "../services/cash-session.service.js";
import { partsConsumptionReport } from "../services/parts-consumption.service.js";
import { renderOrdersReportHtml } from "../services/receipt.service.js";
import {
  insightsReport,
  operationsReport,
  ordersReport,
  resolveRange,
  returnsReport,
  revenueReport,
} from "../services/reports.service.js";
import { getRole } from "../utils/request.js";
import { localizeZodIssues } from "../utils/resolve-validation-messages.js";
import { todayRange } from "../utils/time-range.js";

// biome-ignore lint/suspicious/useAwait: FastifyPluginAsync requires async
export const reportsRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    "/revenue",
    {
      preHandler: [
        requirePermission({ reports: ["viewShop"] }),
        dashboardScope,
      ],
      schema: { tags: ["reports"], summary: "Revenue & financial report" },
    },
    async (req) => {
      // biome-ignore lint/style/noNonNullAssertion: set by dashboardScope preHandler
      const scope = req.dashboardScope!;
      const parsed = reportsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          issues: localizeZodIssues(parsed.error.issues, req.locale),
        });
      }
      const q = parsed.data;
      const range = resolveRange(q.range, q.from, q.to, scope.shopTz);

      const marginResult = await req.server.auth.api.userHasPermission({
        body: {
          role: getRole(req),
          permissions: { reports: ["viewMargin"] },
        },
      });

      return revenueReport(
        app.prisma,
        scope,
        range,
        marginResult?.success === true
      );
    }
  );

  app.get(
    "/orders",
    {
      preHandler: [
        requirePermission({ reports: ["viewShop"] }),
        dashboardScope,
      ],
      schema: {
        tags: ["reports"],
        summary: "Filtered orders list (status + date range) with margin",
      },
    },
    async (req) => {
      // biome-ignore lint/style/noNonNullAssertion: set by dashboardScope preHandler
      const scope = req.dashboardScope!;
      const parsed = ordersReportQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          issues: localizeZodIssues(parsed.error.issues, req.locale),
        });
      }
      const q = parsed.data;
      const range = resolveRange(q.range, q.from, q.to, scope.shopTz);

      const marginResult = await req.server.auth.api.userHasPermission({
        body: {
          role: getRole(req),
          permissions: { reports: ["viewMargin"] },
        },
      });

      return ordersReport(
        app.prisma,
        scope,
        range,
        q.status as JobStatus | undefined,
        marginResult?.success === true
      );
    }
  );

  // Printable A4 page — the browser's print dialog saves it as PDF.
  app.get(
    "/orders/pdf",
    {
      preHandler: [
        requirePermission({ reports: ["viewShop"] }),
        dashboardScope,
      ],
      schema: {
        tags: ["reports"],
        summary: "Printable orders report (HTML → PDF via print dialog)",
      },
    },
    async (req, reply) => {
      // biome-ignore lint/style/noNonNullAssertion: set by dashboardScope preHandler
      const scope = req.dashboardScope!;
      const parsed = ordersReportQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          issues: localizeZodIssues(parsed.error.issues, req.locale),
        });
      }
      const q = parsed.data;
      const range = resolveRange(q.range, q.from, q.to, scope.shopTz);

      const marginResult = await req.server.auth.api.userHasPermission({
        body: {
          role: getRole(req),
          permissions: { reports: ["viewMargin"] },
        },
      });
      const includeMargin = marginResult?.success === true;

      const report = await ordersReport(
        app.prisma,
        scope,
        range,
        q.status as JobStatus | undefined,
        includeMargin
      );
      const settings = await findShopSettingsUnique(app.prisma);
      const locale = resolveDocumentLocale(q.locale, settings?.countryCode);
      const dateLocale =
        ({ fr: "fr-FR", en: "en-GB", es: "es-ES" } as Record<string, string>)[
          locale
        ] ?? "pt-PT";
      const html = await renderOrdersReportHtml(app.prisma, report, {
        from: range.start.toLocaleDateString(dateLocale, {
          timeZone: scope.shopTz,
        }),
        // range.end is exclusive — display the last covered day instead.
        to: new Date(range.end.getTime() - 1).toLocaleDateString(dateLocale, {
          timeZone: scope.shopTz,
        }),
        status: q.status,
        includeMargin,
        locale,
      });
      return reply.type("text/html; charset=utf-8").send(html);
    }
  );

  app.get(
    "/operations",
    {
      preHandler: [
        requirePermission({ reports: ["viewSelf"] }),
        dashboardScope,
      ],
      schema: { tags: ["reports"], summary: "Repair operations report" },
    },
    async (req) => {
      // biome-ignore lint/style/noNonNullAssertion: set by dashboardScope preHandler
      const scope = req.dashboardScope!;
      const parsed = reportsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          issues: localizeZodIssues(parsed.error.issues, req.locale),
        });
      }
      const q = parsed.data;
      const range = resolveRange(q.range, q.from, q.to, scope.shopTz);

      const shopResult = await req.server.auth.api.userHasPermission({
        body: {
          role: getRole(req),
          permissions: { reports: ["viewShop"] },
        },
      });

      return operationsReport(
        app.prisma,
        scope,
        range,
        shopResult?.success === true
      );
    }
  );

  app.get(
    "/insights",
    {
      preHandler: [
        requirePermission({ reports: ["viewShop"] }),
        dashboardScope,
      ],
      schema: { tags: ["reports"], summary: "Customer insights report" },
    },
    async (req) => {
      // biome-ignore lint/style/noNonNullAssertion: set by dashboardScope preHandler
      const scope = req.dashboardScope!;
      const parsed = reportsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          issues: localizeZodIssues(parsed.error.issues, req.locale),
        });
      }
      const q = parsed.data;
      const range = resolveRange(q.range, q.from, q.to, scope.shopTz);

      return await insightsReport(app.prisma, scope, range);
    }
  );

  app.get(
    "/parts-consumption",
    {
      preHandler: [requirePermission({ parts: ["viewCost"] }), dashboardScope],
      schema: {
        tags: ["reports"],
        summary: "Parts consumption report (jobs + POS sales) with trends",
      },
    },
    async (req) => {
      // biome-ignore lint/style/noNonNullAssertion: set by dashboardScope preHandler
      const scope = req.dashboardScope!;
      const parsed = reportsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          issues: localizeZodIssues(parsed.error.issues, req.locale),
        });
      }
      const q = parsed.data;
      const range = resolveRange(q.range, q.from, q.to, scope.shopTz);

      return await partsConsumptionReport(app.prisma, scope, range, true);
    }
  );

  app.get(
    "/cash",
    {
      preHandler: [
        requirePermission({ reports: ["viewShop"] }),
        dashboardScope,
      ],
      schema: {
        tags: ["reports"],
        summary:
          "Daily cash-up report (today, shop-local): payments by method and by user",
      },
    },
    async (req) => {
      // biome-ignore lint/style/noNonNullAssertion: set by dashboardScope preHandler
      const scope = req.dashboardScope!;
      return await cashReport(app.prisma, scope, scope.shopTz);
    }
  );

  // Leitura pura — NÃO abre sessão (ao contrário de /cash/session). Diz
  // só se já houve caixa no dia operacional atual (aberta ou fechada), que
  // é o que bloqueia a mudança de fuso nas definições (409 CASH_SESSION_TODAY).
  app.get(
    "/cash/today-status",
    {
      preHandler: [
        requirePermission({ reports: ["viewShop"] }),
        dashboardScope,
      ],
      schema: {
        tags: ["reports"],
        summary:
          "Whether a cash session already exists for the current operational day (read-only)",
      },
    },
    async () => {
      const now = new Date();
      const recentSessions = await app.prisma.cashSession.findMany({
        select: { day: true, timezone: true },
        where: {
          day: { gte: new Date(now.getTime() - 3 * 86_400_000) },
        },
      });
      const sessionToday = recentSessions.some((row) => {
        const range = todayRange(row.timezone, row.day);
        return now >= range.start && now < range.end;
      });
      return { sessionToday };
    }
  );

  app.get(
    "/cash/session",
    {
      preHandler: [
        requirePermission({ reports: ["viewShop"] }),
        dashboardScope,
      ],
      schema: {
        tags: ["reports"],
        summary:
          "Today's formal cash session (auto-opens) with live or frozen report",
      },
    },
    async (req) => {
      // biome-ignore lint/style/noNonNullAssertion: set by dashboardScope preHandler
      const scope = req.dashboardScope!;
      return await getSessionWithReport(app.prisma, scope);
    }
  );

  app.post(
    "/cash/close",
    {
      preHandler: [
        requirePermission({ reports: ["viewShop"] }),
        dashboardScope,
      ],
      schema: {
        body: { type: "object", additionalProperties: true },
        tags: ["reports"],
        summary:
          "Close today's cash session with counted cash, divergence and signature",
      },
    },
    async (req) => {
      // biome-ignore lint/style/noNonNullAssertion: set by dashboardScope preHandler
      const scope = req.dashboardScope!;
      const parsed = closeCashSessionSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          issues: localizeZodIssues(parsed.error.issues, req.locale),
        });
      }
      return await closeCashSession(app.prisma, scope, parsed.data);
    }
  );

  app.post(
    "/cash/reopen",
    {
      preHandler: [
        requirePermission({ reports: ["viewShop"] }),
        dashboardScope,
      ],
      schema: {
        tags: ["reports"],
        summary: "Reopen today's closed cash session (audit-trailed)",
      },
    },
    async (req) => {
      // biome-ignore lint/style/noNonNullAssertion: set by dashboardScope preHandler
      const scope = req.dashboardScope!;
      return await reopenCashSession(app.prisma, scope);
    }
  );

  app.get(
    "/returns",
    {
      preHandler: [
        requirePermission({ returns: ["viewSelf"] }),
        dashboardScope,
      ],
      schema: { tags: ["reports"], summary: "Returns analytics report" },
    },
    async (req) => {
      // biome-ignore lint/style/noNonNullAssertion: set by dashboardScope preHandler
      const scope = req.dashboardScope!;
      const parsed = reportsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          issues: localizeZodIssues(parsed.error.issues, req.locale),
        });
      }
      const q = parsed.data;
      const range = resolveRange(q.range, q.from, q.to, scope.shopTz);

      return await returnsReport(app.prisma, scope, range);
    }
  );
};
