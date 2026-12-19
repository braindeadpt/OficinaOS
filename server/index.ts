import fs from "node:fs/promises";
import path from "node:path";
import multipart from "@fastify/multipart";
import staticPlugin from "@fastify/static";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import websocket from "@fastify/websocket";
import Fastify, { LogController } from "fastify";
import { loadEnv } from "./config/env.js";
import { startAiInboxLink } from "./jobs/ai-inbox-link.js";
import { setAppInstance } from "./jobs/app-registry.js";
import { startBotAiSequenceWorker } from "./jobs/bot-ai-sequence-worker.js";
import { startCloudPoller } from "./jobs/cloud-poller.js";
import { startLanHttpsScheduler } from "./jobs/lan-https-scheduler.js";
import { startMessagingPoller } from "./jobs/messaging-poller.js";
import { startOverdueScheduler } from "./jobs/overdue-scheduler.js";
import { startPickupReminderScheduler } from "./jobs/pickup-reminder-scheduler.js";
import { startPontoPurgeScheduler } from "./jobs/ponto-purge-scheduler.js";
import { startPontoReminderScheduler } from "./jobs/ponto-reminder-scheduler.js";
import { AdvisoryLockKey, withAdvisoryLock } from "./lib/advisory-lock.js";
import { startMdnsResponder } from "./lib/mdns.js";
import { isFileRequestPath } from "./lib/spa-fallback.js";
import { cacheControlFor } from "./lib/static-cache.js";
import { registerUploadsStatic } from "./lib/uploads-static.js";
import { startMcpHttpServer } from "./mcp/http.js";
import authPlugin from "./plugins/auth.js";
import demoPlugin from "./plugins/demo.js";
import { localePlugin } from "./plugins/locale.js";
import prismaPlugin from "./plugins/prisma.js";
import securityPlugin from "./plugins/security.js";
import { websocketPlugin, wsBroadcast } from "./plugins/websocket.js";
import { registerApiRoutes } from "./register-api-routes.js";
import { cleanupOldAuditLogs } from "./services/audit.service.js";
import { syncDeviceCatalogIfStale } from "./services/device-catalog.service.js";
import { cleanupExpiredImportLineage } from "./services/import-lineage-privacy.service.js";
import { cleanupBotInboundReceipts } from "./services/inbox.service.js";
import { reapplyLanHttpsCertificate } from "./services/lan-https.service.js";
import {
  registerLanHttpsApp,
  stopLanHttpsListener,
} from "./services/lan-https-listener.js";
import { startLowStockScheduler } from "./services/low-stock.service.js";
import { cleanupReadNotifications } from "./services/notification-inapp.service.js";
import { startOutboxWorker } from "./services/notification-outbox.service.js";
import { pushPontoCloudConfig } from "./services/ponto/config-sync.js";
import { startRemarketingScheduler } from "./services/remarketing.service.js";
import { stampWhatsAppLocalDeprecationStartedAtOnce } from "./services/settings.service.js";
import { applyTaskRules } from "./services/tasks.service.js";
import {
  purgeExpiredTradeInDocuments,
  reconcileTradeInDocuments,
} from "./services/trade-in-documents.service.js";
import { purgeExpiredWhatsAppLocalToken } from "./services/whatsapp-local-sunset.service.js";
import { reconcileOficinaHttpFirewall } from "./services/windows-lan-security.js";
import { initValidationI18n } from "./utils/resolve-validation-messages.js";

const env = loadEnv();
const IS_PROD = env.NODE_ENV === "production";

const app = Fastify({
  logger: { level: env.LOG_LEVEL },
  // Opt-in only: on a direct LAN deployment every client can spoof
  // X-Forwarded-For, bypassing all IP-keyed rate limits. Deployments
  // behind a real proxy should set TRUST_PROXY to that proxy's IP/CIDR
  // list; true remains accepted for existing installations.
  trustProxy: env.TRUST_PROXY ?? false,
  requestIdHeader: false,
  // Top-level `requestIdLogLabel` is deprecated (FSTDEP024) — it now lives
  // on the log controller.
  logController: new LogController({ requestIdLogLabel: "reqId" }),
  connectionTimeout: 60_000,
  requestTimeout: 30_000,
  genReqId: () =>
    globalThis.crypto?.randomUUID?.() ??
    Math.random().toString(36).slice(2) + Date.now().toString(36),
});

app.addHook("onSend", (request, reply, _payload, done) => {
  reply.header("x-request-id", request.id);
  done();
});

await app.register(securityPlugin);
await app.register(demoPlugin);

if (!IS_PROD) {
  await app.register(swagger, {
    openapi: {
      openapi: "3.0.3",
      info: {
        title: "OficinaOS API",
        description: "Repair shop management system API",
        version: "1.0.0",
      },
      tags: [
        { name: "auth", description: "Authentication" },
        { name: "brands", description: "Brands and models" },
        { name: "jobs", description: "Job management" },
        { name: "customers", description: "Customer management" },
        { name: "users", description: "User management" },
        { name: "parts", description: "Parts catalog" },
        { name: "repairs", description: "Repair catalog" },
        { name: "notifications", description: "Notifications" },
        { name: "settings", description: "Settings" },
        { name: "dashboard", description: "Dashboard" },
        { name: "ai", description: "AI analyst" },
        { name: "reports", description: "Reports" },
        { name: "receipts", description: "Receipts and labels" },
        { name: "returns", description: "Return claims" },
        { name: "feedback", description: "In-app problem reports" },
        { name: "health", description: "Health check" },
      ],
      components: {
        securitySchemes: {
          cookieAuth: {
            type: "apiKey",
            in: "cookie",
            name: "better-auth.session_token",
          },
        },
      },
    },
  });

  await app.register(swaggerUi, {
    routePrefix: "/docs",
    uiConfig: {
      docExpansion: "list",
      deepLinking: true,
    },
    staticCSP: true,
  });
}

// Demo uploads are capped at 1 MB per file (images only — enforced by the
// per-route MIME allowlists) so the shared instance cannot fill the disk.
await app.register(multipart, {
  limits: {
    fileSize: env.DEMO_MODE ? 1024 * 1024 : 5 * 1024 * 1024,
  },
});
await app.register(websocket);
await app.register(localePlugin);

await app.register(prismaPlugin);

// Sunset do envio Meta local: a contagem de 30 dias arranca no
// primeiro boot da versão nova, incondicionalmente (decisão do dono). Não
// depende de token, consentimento, Cloud pairing ou de alguém abrir as
// Definições. Awaited aqui para garantir que uma instalação nova fica com a
// data antes de servir requests.
await stampWhatsAppLocalDeprecationStartedAtOnce(app.prisma);
// Se a instalação já passou o prazo enquanto esteve desligada, o purge corre
// logo no arranque; o cloud-poller repete-o enquanto a app estiver ativa.
// Falhas de BD não impedem o boot — o poller volta a tentar e o envio direto
// já está bloqueado pelo gate de resolução.
try {
  await purgeExpiredWhatsAppLocalToken(app.prisma);
} catch (err) {
  app.log.error(err, "whatsapp local token purge failed at boot");
}

// DEMO_MODE first boot: an empty database would leave the demo dead —
// /setup is disabled and nobody could sign in. Seed the fictional
// dataset once (seedDemo refuses non-"demo" database names itself).
if (env.DEMO_MODE) {
  const userCount = await app.prisma.user.count();
  if (userCount === 0) {
    app.log.info("DEMO_MODE: empty database — seeding fictional dataset");
    const { seedDemo } = await import("../prisma/seed-demo.js");
    await seedDemo(app.prisma as never);
    app.log.info("DEMO_MODE: demo dataset seeded");
  }
}

await app.register(authPlugin);
await app.register(websocketPlugin);
(app.decorate as (name: string, value: unknown) => void)(
  "wsBroadcast",
  wsBroadcast
);

setAppInstance(app);
// Local-only jobs still run in DEMO_MODE (they only write to the DB and
// make the demo feel alive); everything that can send data out — the
// Cloud poller, WhatsApp remarketing and the notification outbox worker —
// is never started.
const noop = () => undefined;
const stopOverdue = startOverdueScheduler(app);
const stopPickupReminder = startPickupReminderScheduler(app);
const stopCloudPoller = env.DEMO_MODE ? noop : startCloudPoller(app);
const stopLanHttps = env.DEMO_MODE ? noop : startLanHttpsScheduler(app);
const stopMessagingPoller = env.DEMO_MODE ? noop : startMessagingPoller(app);
const stopBotAiSequenceWorker = env.DEMO_MODE
  ? noop
  : startBotAiSequenceWorker(app);
const stopLowStock = startLowStockScheduler(app);
const stopRemarketing = env.DEMO_MODE ? noop : startRemarketingScheduler(app);
// Livro de ponto — lembretes de saída/pausa enviam WhatsApp/SMS
// diretamente (fora do outbox), por isso nunca arranca em DEMO_MODE.
const stopPontoReminder = env.DEMO_MODE
  ? noop
  : startPontoReminderScheduler(app);
// Retenção legal do livro de ponto — job local-only, necessário mesmo
// se o módulo entretanto for desligado.
const stopPontoPurge = startPontoPurgeScheduler(app);
// Livro de ponto — a configuração autoritativa vive na Cloud (WP0.1):
// geo, flags e a escala de staff. O arranque é o momento de recuperação
// dos syncs falhados (Cloud em baixo quando o dono gravou definições)
// — best-effort, fire-and-forget.
if (!env.DEMO_MODE) {
  pushPontoCloudConfig(app.prisma, app.log).catch((err) =>
    app.log.warn({ err }, "ponto config sync no arranque falhou")
  );
}
const stopOutboxWorker = env.DEMO_MODE ? noop : startOutboxWorker(app.prisma);
// Ligação permanente app→Cloud do módulo "ai-inbox" (§G.6): supervisor
// interno — só abre o SSE quando o entitlement está ativo.
const stopAiInboxLink = env.DEMO_MODE ? noop : startAiInboxLink(app);
// Bundled device catalog (brands/models) — version-gated, upserts once
// per catalog release, never deletes. Safe in DEMO_MODE: local DB only.
syncDeviceCatalogIfStale(app.prisma).catch((err) => {
  app.log.error(err, "Device catalog sync error");
});
const CLEANUP_INTERVAL_MS = 15 * 60 * 1000;
const runCleanup = () =>
  withAdvisoryLock(app.prisma, AdvisoryLockKey.CLEANUP, () =>
    Promise.all([
      cleanupReadNotifications(app.prisma).catch((err) => {
        app.log.error(err, "Notification cleanup error");
      }),
      cleanupOldAuditLogs(app.prisma).catch((err) => {
        app.log.error(err, "Audit log cleanup error");
      }),
      cleanupBotInboundReceipts(app.prisma, app.log).catch((err) => {
        app.log.error(err, "Bot receipt cleanup error");
      }),
      purgeExpiredTradeInDocuments(app.prisma).catch((err) => {
        app.log.error(err, "Trade-in document purge error");
      }),
      cleanupExpiredImportLineage(app.prisma).catch((err) => {
        app.log.error(err, "Import lineage cleanup error");
      }),
    ])
  ).then((lock) => {
    if (!lock.acquired) {
      app.log.debug("Cleanup skipped — another instance holds the lock");
    }
  });
const cleanupHandle = setInterval(runCleanup, CLEANUP_INTERVAL_MS);
if (cleanupHandle.unref) {
  cleanupHandle.unref();
}
runCleanup();

// Reconciliação diária dos anexos cifrados das retomas: órfãos com mais
// de 24 h são apagados e registos sem ficheiro produzem aviso no log.
const RECONCILE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const runDocumentReconcile = () =>
  withAdvisoryLock(app.prisma, AdvisoryLockKey.TRADE_IN_DOC_RECONCILE, () =>
    reconcileTradeInDocuments(app.prisma, app.log)
  )
    .then((lock) => {
      if (!lock.acquired) {
        app.log.debug(
          "Trade-in document reconcile skipped — another instance holds the lock"
        );
      }
    })
    .catch((err) => {
      app.log.error(err, "Trade-in document reconcile error");
    });
const reconcileHandle = setInterval(
  runDocumentReconcile,
  RECONCILE_INTERVAL_MS
);
if (reconcileHandle.unref) {
  reconcileHandle.unref();
}
runDocumentReconcile();

app.addHook("onReady", async () => {
  await initValidationI18n();
});

await registerApiRoutes(app);

let tasksRunning = false;
const reconcileTasks = async () => {
  if (tasksRunning) {
    return;
  }
  tasksRunning = true;
  try {
    const lock = await withAdvisoryLock(
      app.prisma,
      AdvisoryLockKey.TASK_RECONCILE,
      () => applyTaskRules(app.prisma)
    );
    if (!lock.acquired) {
      app.log.debug("Task reconcile skipped — another instance holds the lock");
    }
  } catch (err) {
    app.log.error({ err }, "Task automation failed; will retry");
  } finally {
    tasksRunning = false;
  }
};
// Rules reconcile incrementally (per-rule scanCursor), so the sweep only
// advances new transitions — a 5-minute cadence is enough.
const taskTimer = setInterval(reconcileTasks, 300_000);
taskTimer.unref();
app.addHook("onReady", reconcileTasks);
app.addHook("onClose", () => {
  clearInterval(taskTimer);
  return Promise.resolve();
});
if (IS_PROD) {
  const distRoot = path.resolve("dist");
  const indexHtml = await fs.readFile(
    path.join(distRoot, "index.html"),
    "utf8"
  );

  await app.register(staticPlugin, {
    root: distRoot,
    wildcard: false,
    // Hashed chunks are immutable; the shell, service worker and manifest
    // are revalidated so an update reaches clients on the next load.
    setHeaders: (reply, filePath) => {
      reply.header(
        "Cache-Control",
        cacheControlFor(path.relative(distRoot, filePath))
      );
    },
  });

  app.setNotFoundHandler((request, reply) => {
    const pathname = request.url.split("?", 1)[0] ?? request.url;
    if (pathname.startsWith("/api/") || isFileRequestPath(pathname)) {
      reply.status(404).send({
        code: "NOT_FOUND",
        message: `Route ${request.method} ${request.url} not found`,
      });
      return;
    }
    const html = indexHtml.replace(
      /<script /g,
      `<script nonce="${request.cspNonce}" `
    );
    reply.header("Cache-Control", "no-cache").type("text/html").send(html);
  });
} else {
  app.setNotFoundHandler((request, reply) => {
    reply.status(404).send({
      code: "NOT_FOUND",
      message: `Route ${request.method} ${request.url} not found`,
    });
  });
}

await registerUploadsStatic(app, env.UPLOAD_DIR);

process.on("uncaughtException", (err) => {
  app.log.fatal({ err }, "Uncaught exception");
  process.exit(1);
});

process.on("unhandledRejection", (err) => {
  app.log.fatal({ err }, "Unhandled rejection");
  process.exit(1);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    app.log.info(`Received ${signal}, shutting down...`);
    stopOverdue();
    stopPickupReminder();
    stopCloudPoller();
    stopLanHttps();
    stopMessagingPoller();
    await stopBotAiSequenceWorker();
    stopLowStock();
    stopRemarketing();
    stopPontoReminder();
    stopPontoPurge();
    stopOutboxWorker();
    stopAiInboxLink();
    clearInterval(cleanupHandle);
    mdns?.close();
    await stopLanHttpsListener({ waitForFirewall: true });
    await app.close();
    process.exit(0);
  });
}

// HTTPS LAN corre ao lado do HTTP permanente, mas o bind só é aberto quando
// existe um certificado válido/configurado para servir. O registo é feito
// antes do HTTP abrir para uma instalação/emissão posterior poder abrir o TLS.
registerLanHttpsApp(app);
try {
  await reconcileOficinaHttpFirewall(env.PORT);
} catch (err) {
  app.log.warn({ err }, "windows HTTP firewall reconcile failed");
}
try {
  await app.listen({ port: env.PORT, host: env.HOST });
  await reapplyLanHttpsCertificate(app.prisma, app.log);
  // Servidor MCP só de leitura — EXCLUSIVO loopback (127.0.0.1), nunca na
  // LAN da loja. Quem liga o seu LLM na mesma máquina chega aqui; em Docker
  // usa-se o stdio via `docker compose exec`.
  const mcp = startMcpHttpServer(app.prisma);
  if (mcp) {
    mcp.server.on("listening", () => {
      const bound = mcp.server.address();
      const realPort =
        bound && typeof bound === "object" ? bound.port : mcp.port;
      app.log.info(`MCP (só leitura) a escutar em 127.0.0.1:${realPort}`);
    });
    mcp.server.on("error", (err) => {
      app.log.warn({ err }, "MCP listener falhou — a app continua sem ele");
    });
  }
  app.log.info(
    { env: env.NODE_ENV, trustProxy: Boolean(env.TRUST_PROXY) },
    `OficinaOS server running on ${env.HOST}:${env.PORT}`
  );
} catch (err) {
  app.log.error(err);
  process.exit(1);
}

// mDNS: advertises <MDNS_HOSTNAME>.local so LAN devices survive IP changes.
// Non-fatal — another responder may already own port 5353.
const mdns = env.MDNS_HOSTNAME
  ? startMdnsResponder(env.MDNS_HOSTNAME, app.log)
  : null;
