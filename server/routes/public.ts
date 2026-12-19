import { timingSafeEqual } from "node:crypto";
import { AppError } from "@shared/errors/app-error.js";
import { preCheckSubmitSchema } from "@shared/schemas/intake-request.schema";
import { quoteRespondSchema } from "@shared/schemas/quote.schema";
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
} from "fastify";
import { resolveShopTimezone } from "../../shared/timezones";
import { loadEnv } from "../config/env.js";
import { accessUrls } from "../lib/mdns.js";
import { getOrCreateShopSettings } from "../repositories/settings.repository.js";
import {
  isStopText,
  revokeConsentAndCancelAiSequenceForPhone,
} from "../services/bot-intents.js";
import { EVOLUTION_WEBHOOK_TOKEN_HEADER } from "../services/evolution.service.js";
import { handleEvolutionInbound } from "../services/evolution-bot.service.js";
import { submitPreCheckRequest } from "../services/intake-request.service.js";
import { respondToQuote } from "../services/job-quote.service.js";
import {
  consumeRegistosToken,
  peekRegistosToken,
  registosMonthEntries,
  summarizeMonth,
} from "../services/ponto/registos.js";
import { buildRegistosPdf } from "../services/ponto/registos-pdf.js";
import {
  getPublicSignatureSession,
  submitSignatureSession,
} from "../services/signature-session.service.js";
import { handleInboundSms } from "../services/sms.service.js";
import { createCodeLockout } from "../utils/code-lockout.js";
import { isModuleEnabled } from "../utils/modules.js";
import { parseImageDataUrl, toPublicShop } from "../utils/public-shop.js";
import { resolveZodErrors } from "../utils/resolve-validation-messages.js";

const JOB_CODE_RE = /^[A-Za-z0-9-]+$/;
const PHONE4_RE = /^\d{4}$/;

function tokenMatches(stored: string, provided: string): boolean {
  const a = Buffer.from(stored);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

interface SmsWebhookBody {
  event?: string;
  payload?: { message?: string; phoneNumber?: string; sender?: string };
}

/** Pro vs. regra legal gratuita do inbound SMS. Devolve erro para reentrega
 *  só quando a revogação STOP ficou incompleta; parsing inválido continua 200. */
async function processSmsReceivedWebhook(
  app: FastifyInstance,
  settings: Awaited<ReturnType<typeof getOrCreateShopSettings>>,
  body: SmsWebhookBody
): Promise<void> {
  if (body.event !== "sms:received") {
    return;
  }
  const from = body.payload?.sender ?? body.payload?.phoneNumber;
  const text = body.payload?.message;
  if (!(from && text)) {
    return;
  }
  // "ai-inbox" sem "sms" entra também: handleInboundSms grava a mensagem na
  // caixa de entrada e devolve sem responder (§G.7).
  const gateOpen =
    isModuleEnabled(settings, "sms") || isModuleEnabled(settings, "ai-inbox");
  if (gateOpen) {
    const retryableStopFailure = await handleInboundSms(
      app.prisma,
      app.log,
      { prisma: app.prisma, wsBroadcast: app.wsBroadcast },
      from,
      text
    );
    if (retryableStopFailure) {
      throw new AppError("INTERNAL_ERROR");
    }
    return;
  }
  if (isStopText(text)) {
    // Sem resposta ao cliente, mas com a mesma atomicidade do bot: se a
    // transação falhar o webhook falha e o gateway reentrega.
    await revokeConsentAndCancelAiSequenceForPhone(app.prisma, {
      channel: "sms",
      phone: from,
    });
  }
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function parseQuoteRespondBody(body: unknown) {
  const raw = (body ?? {}) as Record<string, unknown>;
  const code = typeof raw.code === "string" ? raw.code : "";
  const phone4 = typeof raw.phone4 === "string" ? raw.phone4 : "";

  if (!(code && phone4)) {
    throw new AppError("MISSING_LOOKUP_PARAMS");
  }
  if (code.length > 50 || !JOB_CODE_RE.test(code)) {
    throw new AppError("INVALID_JOB_CODE");
  }
  if (!PHONE4_RE.test(phone4)) {
    throw new AppError("INVALID_PHONE4");
  }

  const parsed = quoteRespondSchema
    .pick({ quoteId: true, decision: true, note: true, respondToken: true })
    .safeParse(raw);
  if (!parsed.success) {
    throw new AppError("VALIDATION_ERROR");
  }
  // Public page must send the single-use token from the lookup payload.
  if (!parsed.data.respondToken) {
    throw new AppError("QUOTE_TOKEN_INVALID");
  }

  return { code, phone4, ...parsed.data };
}

// Public customer endpoints. No auth — the code + last-4-phone-digits proof
// from /api/jobs/lookup is replayed here, with the same per-code lockout.
// Rate limit lives in config/route-security.ts (10 per 15 min, per IP).
// biome-ignore lint/suspicious/useAwait: FastifyPluginAsync requires async
export const publicRoutes: FastifyPluginAsync = async (app) => {
  const codeLockout = createCodeLockout(app.prisma);

  // Superfícies públicas de reparação fecham em ponto_only como as APIs
  // autenticadas: uma instância convertida depois de ter dados não pode
  // continuar a ler/mutar reparações pelos links públicos.
  const assertRepairsPublicEnabled = async () => {
    const settings = await getOrCreateShopSettings(app.prisma);
    if (settings.shopMode === "ponto_only") {
      throw new AppError("NOT_FOUND");
    }
  };
  app.post("/quote-respond", {
    schema: {
      tags: ["jobs"],
      summary: "Public quote response by code + phone4 + respondToken",
      body: {
        type: "object",
        // respondToken validated in the handler so missing/empty returns
        // QUOTE_TOKEN_INVALID (409) rather than a generic schema 400.
        required: ["code", "phone4", "quoteId", "decision"],
        properties: {
          code: { type: "string" },
          phone4: { type: "string" },
          quoteId: { type: "string" },
          decision: { type: "string" },
          note: { type: "string" },
          respondToken: { type: "string" },
        },
      },
    },
    handler: async (req, reply) => {
      await assertRepairsPublicEnabled();
      const input = parseQuoteRespondBody(req.body);

      if (await codeLockout.isLocked(input.code)) {
        throw new AppError("JOB_NOT_FOUND");
      }

      const result = await respondToQuote(app.prisma, input, {
        prisma: app.prisma,
        wsBroadcast: app.wsBroadcast,
      });

      if (!result.jobExists) {
        throw new AppError("JOB_NOT_FOUND");
      }
      // A phone miss must look identical to an unknown code — and it counts
      // toward the per-code lockout.
      if (result.error === "PHONE_MISMATCH") {
        await codeLockout.trackFailure(input.code);
        throw new AppError("JOB_NOT_FOUND");
      }
      if (result.error) {
        throw new AppError(result.error);
      }

      await codeLockout.clear(input.code);
      const quote = result.quote;
      return reply.send({
        id: quote?.id,
        version: quote?.version,
        amount: quote?.amount.toNumber(),
        note: quote?.note,
        status: quote?.status,
        sentAt: quote?.sentAt,
        respondedAt: quote?.respondedAt,
        responseNote: quote?.responseNote,
      });
    },
  });

  /**
   * Public shop identity for the customer tracking page: the shop's real
   * name, phone, address, logo and default warranty. Only what a customer
   * would read on a receipt anyway — nothing from settings that is private.
   */
  app.get("/shop", {
    handler: async () => {
      const s = await getOrCreateShopSettings(app.prisma);
      return toPublicShop(s);
    },
    schema: {
      summary: "Public shop identity for the tracking page",
      tags: ["public"],
    },
  });

  // The uploaded logo lives in settings as a data URL; serve it as an image
  // so the tracking page can use a plain <img> (cacheable, no 280 KB JSON).
  app.get("/shop/logo", {
    handler: async (_req, reply) => {
      const s = await getOrCreateShopSettings(app.prisma);
      const parsed = parseImageDataUrl(s.storeLogoData);
      if (!parsed) {
        throw new AppError("NOT_FOUND");
      }
      return reply
        .header("Cache-Control", "public, max-age=300")
        .type(parsed.mime)
        .send(parsed.data);
    },
    schema: {
      summary: "Shop logo image",
      tags: ["public"],
    },
  });

  /**
   * LAN access info for the /help QR card: the URLs a new device can use to
   * reach this server. Everything returned is already what a client learns
   * by connecting — the mDNS name, the machine name and the LAN IPs.
   */
  app.get("/access-info", {
    handler: () => {
      const env = loadEnv();
      return accessUrls({
        appUrl: env.APP_URL,
        mdnsHostname: env.MDNS_HOSTNAME,
        port: env.PORT,
      });
    },
    schema: {
      summary: "LAN URLs for connecting devices (QR card on /help)",
      tags: ["public"],
    },
  });

  // Public pre-check form (and later the hosted Pro relay). Anonymous, so it
  // carries the strictest budget in route-security.ts. The `company` honeypot
  // is invisible to browsers — a filled value means a bot, which we reject
  // silently with a fake success instead of an error worth retrying.
  app.post("/pre-check", {
    handler: async (req, reply) => {
      const parsed = preCheckSubmitSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new AppError("VALIDATION_ERROR", {
          errors: resolveZodErrors(
            parsed.error.flatten().fieldErrors,
            req.locale
          ),
        });
      }

      if (parsed.data.company) {
        return reply.status(201).send({ ok: true });
      }
      const settings = await getOrCreateShopSettings(app.prisma);
      if (settings.shopMode === "ponto_only") {
        throw new AppError("NOT_FOUND");
      }

      const request = await submitPreCheckRequest(app.prisma, parsed.data, {
        prisma: app.prisma,
        wsBroadcast: app.wsBroadcast,
      });
      return reply.status(201).send({ code: request.code, id: request.id });
    },
    schema: {
      body: {
        properties: {
          company: { type: "string" },
          customerEmail: { type: "string" },
          customerName: { type: "string" },
          customerPhone: { type: "string" },
          deviceLabel: { type: "string" },
          problem: { type: "string" },
          scheduledFor: { type: "string" },
          whatsappOptIn: { type: "boolean" },
        },
        type: "object",
      },
      summary: "Submit a public pre-check request",
      tags: ["public"],
    },
  });

  /**
   * Remote intake signature — the customer scans the QR shown in the intake
   * modal and signs on their own phone at /sign/:token. The token is the
   * only secret; expired and unknown tokens return the same 410 so probing
   * reveals nothing about which sessions exist.
   */
  /**
   * PDF mensal do livro de ponto do próprio trabalhador (art. 15.º RGPD).
   * Token de uso único válido 24 h — consumir marca o uso de forma atómica
   * antes de gerar o PDF, por isso um segundo acesso (mesmo em corridas)
   * recebe 410. Nada passa pela Cloud: a rota é servida pela app da loja.
   */
  app.get("/ponto-registos/:token", {
    handler: async (req, reply) => {
      const { token } = req.params as { token: string };
      // HEAD (prefetch de clientes de email/chat) nunca consome o token —
      // gastar o uso único sem entregar o PDF bloqueava o GET seguinte.
      if (req.method === "HEAD") {
        // Pré-visualizações (chat/email) fazem HEAD antes do GET: validade
        // real sem consumir — um 200 num link morto prometia um PDF que o
        // GET já não entregava.
        const peeked = await peekRegistosToken(app.prisma, token);
        return reply.status(peeked ? 200 : 410).send();
      }
      const consumed = await consumeRegistosToken(app.prisma, token);
      if (!consumed) {
        return reply.status(410).send({ error: "link expirado ou já usado" });
      }
      const user = await app.prisma.user.findUnique({
        select: { name: true },
        where: { id: consumed.userId },
      });
      if (!user) {
        return reply.status(410).send({ error: "link expirado ou já usado" });
      }
      const settings = await getOrCreateShopSettings(app.prisma);
      const tz = resolveShopTimezone(settings);
      const [year, month] = consumed.month.split("-").map(Number);
      const spec = { month, year };
      const { correctionsCount, effectiveEntries, entries } =
        await registosMonthEntries(app.prisma, consumed.userId, tz, spec);
      const summary = summarizeMonth(effectiveEntries, correctionsCount, tz);
      const monthNames = [
        "janeiro",
        "fevereiro",
        "março",
        "abril",
        "maio",
        "junho",
        "julho",
        "agosto",
        "setembro",
        "outubro",
        "novembro",
        "dezembro",
      ];
      const pdf = buildRegistosPdf({
        entries,
        monthLabel: `${monthNames[spec.month - 1]} de ${spec.year}`,
        shopName: settings.shopName ?? "OficinaOS",
        summary,
        tz,
        workerName: user.name,
      });
      return reply
        .header(
          "content-disposition",
          `inline; filename="ponto-${consumed.month}.pdf"`
        )
        .type("application/pdf")
        .send(pdf);
    },
    // disableRequestLogging: o token de uso único vai no URL — um pedido
    // registado antes do handler deixava um token ainda válido nos logs.
    ...({ disableRequestLogging: true } as const),
    schema: {
      params: {
        properties: { token: { type: "string" } },
        required: ["token"],
        type: "object",
      },
      summary: "Monthly ponto PDF for the worker (single-use token, 24 h)",
      tags: ["public"],
    },
  });

  app.get("/sign/:token", {
    handler: async (req) => {
      await assertRepairsPublicEnabled();
      const { token } = req.params as { token: string };
      return getPublicSignatureSession(app.prisma, token);
    },
    schema: {
      params: {
        properties: { token: { type: "string" } },
        required: ["token"],
        type: "object",
      },
      summary: "Signature session status for the public signing page",
      tags: ["public"],
    },
  });

  app.post("/sign/:token", {
    handler: async (req, reply) => {
      await assertRepairsPublicEnabled();
      const { token } = req.params as { token: string };
      const body = (req.body ?? {}) as { signatureDataUrl?: unknown };
      await submitSignatureSession(app.prisma, token, body.signatureDataUrl, {
        ip: req.ip,
        userAgent: req.headers["user-agent"],
      });
      return reply.status(201).send({ ok: true });
    },
    schema: {
      body: {
        properties: { signatureDataUrl: { type: "string" } },
        required: ["signatureDataUrl"],
        type: "object",
      },
      params: {
        properties: { token: { type: "string" } },
        required: ["token"],
        type: "object",
      },
      summary: "Submit the customer signature for a session",
      tags: ["public"],
    },
  });

  /**
   * Webhook inbound do SMS Gateway (sms-gate) — o telemóvel na LAN faz
   * POST do envelope {event, payload:{sender, message}}. O segredo é o
   * próprio path: o gateway não suporta headers de auth, por isso o
   * :token gera-se ao ativar o módulo e nunca aparece na UI de terceiros.
   */
  app.post("/sms/inbound/:token", {
    handler: async (req, reply) => {
      const { token } = req.params as { token: string };
      const settings = await getOrCreateShopSettings(app.prisma);
      // Token errado responde 404 — não dá pistas sobre a existência da rota.
      if (
        !(
          settings.smsEnabled &&
          settings.smsWebhookToken &&
          tokenMatches(settings.smsWebhookToken, token)
        )
      ) {
        throw new AppError("NOT_FOUND");
      }
      const body = (req.body ?? {}) as SmsWebhookBody;
      // Grátis não processa inbound — EXCETO PARAR/STOP, cuja revogação é
      // legal. Pro processa aqui quando o device posta à LAN; em modo
      // servidor é a Cloud que fila e o poller da app trata.
      await processSmsReceivedWebhook(app, settings, body);
      // Parsing inválido responde sempre 200; falhas da transação legal de
      // STOP sobem como 500 para o gateway reentregar em vez de confirmar
      // uma revogação meio aplicada.
      return reply.send({ ok: true });
    },
    schema: {
      body: { type: "object", additionalProperties: true },
      params: {
        properties: { token: { type: "string" } },
        required: ["token"],
        type: "object",
      },
      summary: "Inbound SMS webhook from the local sms-gate device",
      tags: ["public"],
    },
  });

  /**
   * Webhook inbound da Evolution API (LAN) — MESSAGES_UPSERT. O segredo
   * viaja no header `x-oficinaos-webhook-token` (a app regista-o no
   * /webhook/set da instância): o path fica sem credencial para não a
   * expor em URLs — proxies e logs de acesso guardam-nas. `evolution-
   * WebhookToken`, próprio e separado do SMS: quem lê a config do
   * webhook na Evolution não pode usar a credencial para chamar a rota
   * SMS (decisões de orçamento). A variante /:token no path continua
   * aceite — webhooks registados por versões anteriores só mudam de
   * URL na próxima gravação de definições/pair.
   */
  const handleEvolutionWebhook = async (
    req: FastifyRequest,
    reply: FastifyReply,
    token: string | undefined
  ) => {
    const settings = await getOrCreateShopSettings(app.prisma);
    if (
      !(
        settings.whatsappEnabled &&
        settings.whatsappTransport === "evolution" &&
        settings.evolutionWebhookToken &&
        token &&
        tokenMatches(settings.evolutionWebhookToken, token)
      )
    ) {
      throw new AppError("NOT_FOUND");
    }
    const retryNeeded = await handleEvolutionInbound(
      app.prisma,
      app.log,
      { prisma: app.prisma, wsBroadcast: app.wsBroadcast },
      (req.body ?? {}) as Parameters<typeof handleEvolutionInbound>[3]
    );
    if (retryNeeded) {
      // Token já validado: um 5xx aqui não revela auth/parsing e deixa a
      // Evolution reentregar um PARAR cujo cancelamento local falhou.
      return reply.code(503).send({ ok: false });
    }
    // Sem retry pendente, 200 — não revelar parsing/auth a quem chama.
    return reply.send({ ok: true });
  };

  app.post("/whatsapp/evolution/inbound", {
    handler: (req, reply) =>
      handleEvolutionWebhook(
        req,
        reply,
        firstHeader(req.headers[EVOLUTION_WEBHOOK_TOKEN_HEADER])
      ),
    schema: {
      body: { type: "object", additionalProperties: true },
      summary:
        "Inbound WhatsApp webhook from the local Evolution instance (token header)",
      tags: ["public"],
    },
  });

  app.post("/whatsapp/evolution/inbound/:token", {
    handler: (req, reply) =>
      handleEvolutionWebhook(
        req,
        reply,
        (req.params as { token: string }).token
      ),
    schema: {
      body: { type: "object", additionalProperties: true },
      params: {
        properties: { token: { type: "string" } },
        required: ["token"],
        type: "object",
      },
      summary:
        "Inbound WhatsApp webhook from the local Evolution instance (legacy path token)",
      tags: ["public"],
    },
  });
};
