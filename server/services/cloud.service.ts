import { Prisma, type PrismaClient } from "@generated/client";
import { Role } from "@shared/constants/roles.js";
import type { FastifyBaseLogger } from "fastify";
import { AppError } from "../../shared/errors/app-error.js";
import { decryptSecret, encryptSecret } from "../lib/crypto.js";
import { assertNotDemoMode } from "../lib/demo.js";
import { create as createIntakeRequest } from "../repositories/intake-request.repository.js";
import { findManyUsers } from "../repositories/notification.repository.js";
import { getOrCreateShopSettings } from "../repositories/settings.repository.js";
import { generateIntakeRequestCode } from "../utils/intake-request-code.js";
import { withInvoicingConfigLock } from "../utils/invoicing-config-lock.js";
import { HINT_TTL_MS } from "../utils/modules.js";
import { isUniqueViolation } from "../utils/prisma-errors.js";
import type { NotifyContext } from "./job.service.js";
import {
  lanHttpsListenerMaterialMode,
  stopLanHttpsListener,
} from "./lan-https-listener.js";
import { notify } from "./notification-dispatch.js";

const FETCH_TIMEOUT_MS = 10_000;
export const CLOUD_BYTES_LIMIT = 20 * 1024 * 1024;

/**
 * Names of the detached sub-syncs currently running — module-level so the
 * guard survives between poller ticks.
 */
const SUB_SYNCS_IN_FLIGHT = new Set<string>();

interface CloudErrorBody {
  error?: { code?: string; message?: string };
}

const TRAILING_SLASHES = /\/+$/;

export function errorMessage(body: unknown): string | undefined {
  const err = (body as CloudErrorBody | null)?.error;
  return err?.message ?? err?.code;
}

export async function cloudFetch(
  apiUrl: string,
  path: string,
  init: {
    method?: string;
    body?: unknown;
    token?: string;
    timeoutMs?: number;
  } = {}
): Promise<{ ok: boolean; status: number; body: unknown }> {
  assertNotDemoMode();
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    init.timeoutMs ?? FETCH_TIMEOUT_MS
  );
  try {
    const res = await fetch(`${apiUrl.replace(TRAILING_SLASHES, "")}${path}`, {
      method: init.method ?? "GET",
      headers: {
        // Fastify returns 400 on an empty JSON body — only declare the
        // content-type when there is actually a payload (DELETEs have none).
        ...(init.body === undefined
          ? {}
          : { "content-type": "application/json" }),
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as unknown;
    return { ok: res.ok, status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

async function readLimitedBytes(
  res: Response,
  limit: number
): Promise<{ bytes: Uint8Array | null; tooLarge: boolean }> {
  const contentLength = Number(res.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > limit) {
    if (res.body) {
      await res.body.cancel().catch(() => undefined);
    }
    return { bytes: null, tooLarge: true };
  }
  if (!res.body) {
    const buffer = await res.arrayBuffer();
    if (buffer.byteLength > limit) {
      return { bytes: null, tooLarge: true };
    }
    return { bytes: new Uint8Array(buffer), tooLarge: false };
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (!value) {
      continue;
    }
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return { bytes: null, tooLarge: true };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, tooLarge: false };
}

/** Binary variant of cloudFetch — same pairing auth/timeout/demo guard, with
 * a hard response cap so a broken upstream cannot exhaust memory. */
export async function cloudFetchBytes(
  apiUrl: string,
  path: string,
  init: {
    method?: string;
    token?: string;
    timeoutMs?: number;
  } = {}
): Promise<{
  bytes: Uint8Array | null;
  ok: boolean;
  status: number;
  tooLarge: boolean;
}> {
  assertNotDemoMode();
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    init.timeoutMs ?? FETCH_TIMEOUT_MS
  );
  try {
    const res = await fetch(`${apiUrl.replace(TRAILING_SLASHES, "")}${path}`, {
      method: init.method ?? "GET",
      headers: init.token ? { authorization: `Bearer ${init.token}` } : {},
      signal: controller.signal,
    });
    const { bytes, tooLarge } = await readLimitedBytes(res, CLOUD_BYTES_LIMIT);
    return { bytes, ok: res.ok, status: res.status, tooLarge };
  } finally {
    clearTimeout(timer);
  }
}

export interface CloudStatus {
  apiUrl: string | null;
  modules: string[];
  paired: boolean;
  reachable: boolean | null;
  shopId: string | null;
  shopName: string | null;
  syncedAt: string | null;
}

function toStatus(settings: {
  cloudApiUrl: string | null;
  cloudShopTokenEncrypted: string | null;
  cloudShopId: string | null;
  cloudShopName: string | null;
  cloudEntitlements: unknown;
  cloudSyncedAt: Date | null;
}): CloudStatus {
  return {
    paired: settings.cloudShopTokenEncrypted !== null,
    apiUrl: settings.cloudApiUrl,
    shopId: settings.cloudShopId,
    shopName: settings.cloudShopName,
    // Entitlements are only a UI hint — enforcement lives server-side on
    // each cloud endpoint. The hint expires 24h after the last successful
    // sync so an offline shop stops showing Pro features it can't use.
    modules:
      settings.cloudSyncedAt &&
      Date.now() - settings.cloudSyncedAt.getTime() < HINT_TTL_MS &&
      Array.isArray(settings.cloudEntitlements)
        ? (settings.cloudEntitlements as string[])
        : [],
    syncedAt: settings.cloudSyncedAt?.toISOString() ?? null,
    reachable: null,
  };
}

/**
 * Pair this installation with OficinaOS Cloud. The shop receives a pairing
 * code (from the cloud dashboard or the beta CLI); redeeming it returns a
 * bearer token that authorizes this shop on all cloud endpoints.
 * The token is stored encrypted — same scheme as the AI API key.
 */
async function pairWithCloudLocked(
  prisma: PrismaClient,
  input: { apiUrl: string; code: string; hostedSlug?: string },
  log: FastifyBaseLogger
): Promise<CloudStatus> {
  const settings = await getOrCreateShopSettings(prisma);

  const res = await cloudFetch(input.apiUrl, "/pairing/redeem", {
    method: "POST",
    body: {
      code: input.code,
      hostedSlug: input.hostedSlug,
      label: settings.shopName || "OficinaOS",
    },
  }).catch(() => null);

  if (!res) {
    throw new AppError("CLOUD_UNREACHABLE");
  }
  if (!res.ok) {
    const msg = errorMessage(res.body);
    log.warn({ status: res.status, msg }, "cloud pairing failed");
    throw new AppError(
      res.status === 400 ? "CLOUD_INVALID_CODE" : "CLOUD_PAIRING_FAILED"
    );
  }

  // Cloud contract: { shopToken, shopId, shopName, tokenId }
  const payload = res.body as {
    shopToken?: string;
    shopId?: string;
    shopName?: string;
  };
  if (!payload.shopToken) {
    throw new AppError("CLOUD_PAIRING_FAILED");
  }

  await prisma.shopSettings.update({
    where: { id: "default" },
    data: {
      cloudApiUrl: input.apiUrl,
      cloudShopTokenEncrypted: encryptSecret(payload.shopToken),
      cloudShopId: payload.shopId ?? null,
      cloudShopName: payload.shopName ?? null,
      cloudEntitlements: [],
      cloudSyncedAt: null,
    },
  });

  // O texto "loja fechada" configurado na loja é publicado no pairing —
  // sem isto a Cloud respondia com o default até o dono voltar a gravar
  // as settings. Best-effort como o primeiro sync de entitlements.
  await cloudFetch(input.apiUrl, "/shops/bot-settings", {
    body: {
      closedFallbackText: settings.botClosedFallbackText?.trim() || null,
    },
    method: "PUT",
    token: payload.shopToken,
  }).catch(() => null);

  // Best-effort first sync — pairing already succeeded even if this fails.
  await syncCloudEntitlements(prisma, log).catch(() => null);

  const updated = await getOrCreateShopSettings(prisma);
  return toStatus(updated);
}

/** O pairing inteiro entra no mutex das escritas fiscais: se uma liquidação
 * já validou a ligação, a substituição espera; se a substituição arrancar
 * primeiro, a validação seguinte recusa a escrita na conta antiga. */
export async function pairWithCloud(
  prisma: PrismaClient,
  input: { apiUrl: string; code: string; hostedSlug?: string },
  log: FastifyBaseLogger
): Promise<CloudStatus> {
  return await withInvoicingConfigLock(() =>
    pairWithCloudLocked(prisma, input, log)
  );
}

/** Poll the cloud for the current entitlements and cache them locally. */
/**
 * Mint a pairing code for an OficinaDiag PC on this shop. The cloud
 * endpoint requires a full-scope shop token — diag tokens can't mint
 * codes — and the returned code itself is diag-scoped: redeeming it can
 * never produce a full-power token.
 */
export async function generateDiagPairingCode(
  prisma: PrismaClient
): Promise<{ code: string; expiresAt: string }> {
  const settings = await getOrCreateShopSettings(prisma);
  if (!(settings.cloudApiUrl && settings.cloudShopTokenEncrypted)) {
    throw new AppError("CLOUD_NOT_PAIRED");
  }
  const token = decryptSecret(settings.cloudShopTokenEncrypted);
  const res = await cloudFetch(settings.cloudApiUrl, "/shops/pairing-codes", {
    method: "POST",
    token,
  }).catch(() => null);
  if (!res) {
    throw new AppError("CLOUD_UNREACHABLE");
  }
  const payload = res.body as { code?: string; expiresAt?: string };
  if (!(res.ok && payload.code && payload.expiresAt)) {
    throw new AppError("CLOUD_PAIRING_FAILED");
  }
  return { code: payload.code, expiresAt: payload.expiresAt };
}

export interface CloudStation {
  createdAt: string;
  id: string;
  label: string | null;
  lastSeenAt: string | null;
  revokedAt: string | null;
  scope: string;
}

/**
 * List the shop's cloud tokens — the "stations" the station cap counts.
 * Never transports token material: the cloud endpoint only returns
 * metadata (id/label/scope/dates).
 */
export async function listCloudStations(
  prisma: PrismaClient
): Promise<CloudStation[]> {
  const settings = await getOrCreateShopSettings(prisma);
  if (!(settings.cloudApiUrl && settings.cloudShopTokenEncrypted)) {
    throw new AppError("CLOUD_NOT_PAIRED");
  }
  const token = decryptSecret(settings.cloudShopTokenEncrypted);
  const res = await cloudFetch(settings.cloudApiUrl, "/shops/tokens", {
    token,
  }).catch(() => null);
  if (!res) {
    throw new AppError("CLOUD_UNREACHABLE");
  }
  const payload = res.body as { tokens?: CloudStation[] };
  if (!(res.ok && Array.isArray(payload.tokens))) {
    throw new AppError("CLOUD_REQUEST_FAILED");
  }
  return payload.tokens;
}

/**
 * Revoke one station (a paired Diag PC) — frees a slot on the station cap.
 * The cloud refuses to revoke the very token this app calls with, so this
 * shop can never lock itself out through the UI.
 */
export async function revokeCloudStation(
  prisma: PrismaClient,
  tokenId: string
): Promise<void> {
  const settings = await getOrCreateShopSettings(prisma);
  if (!(settings.cloudApiUrl && settings.cloudShopTokenEncrypted)) {
    throw new AppError("CLOUD_NOT_PAIRED");
  }
  const token = decryptSecret(settings.cloudShopTokenEncrypted);
  const res = await cloudFetch(
    settings.cloudApiUrl,
    `/shops/tokens/${encodeURIComponent(tokenId)}/revoke`,
    { method: "POST", token }
  ).catch(() => null);
  if (!res) {
    throw new AppError("CLOUD_UNREACHABLE");
  }
  if (res.status === 404) {
    throw new AppError("CLOUD_STATION_NOT_FOUND");
  }
  if (!res.ok) {
    throw new AppError("CLOUD_REQUEST_FAILED");
  }
}

export async function syncCloudEntitlements(
  prisma: PrismaClient,
  log: FastifyBaseLogger,
  notifyCtx?: NotifyContext
): Promise<CloudStatus> {
  const settings = await getOrCreateShopSettings(prisma);
  if (!(settings.cloudApiUrl && settings.cloudShopTokenEncrypted)) {
    throw new AppError("CLOUD_NOT_PAIRED");
  }

  const token = decryptSecret(settings.cloudShopTokenEncrypted);
  const res = await cloudFetch(settings.cloudApiUrl, "/entitlements", {
    token,
  }).catch(() => null);

  if (!res) {
    const status = toStatus(settings);
    status.reachable = false;
    log.warn("cloud unreachable — serving cached entitlements");
    return status;
  }
  if (!res.ok) {
    const status = toStatus(settings);
    status.reachable = false;
    log.warn({ status: res.status }, "cloud entitlements fetch failed");
    if (res.status === 401) {
      throw new AppError("CLOUD_TOKEN_REJECTED");
    }
    return status;
  }

  const payload = res.body as { modules?: string[]; shopName?: string };
  const modules = Array.isArray(payload.modules) ? payload.modules : [];
  const updated = await prisma.shopSettings.update({
    where: { id: "default" },
    data: {
      cloudEntitlements: modules,
      cloudShopName: payload.shopName ?? settings.cloudShopName,
      cloudSyncedAt: new Date(),
    },
  });

  // Sub-syncs correm desanexados mas nunca sobrepostos: um sync mais lento
  // que o intervalo do poller não é relançado no ciclo seguinte enquanto
  // ainda estiver em voo (evita publishes/acks duplicados).
  // Factory, not a started promise: when the guard skips a sync still in
  // flight, nothing was launched — a started promise would end up unhandled
  // and an unhandled rejection can stop the process.
  const launch = (name: string, run: () => Promise<unknown>): void => {
    if (SUB_SYNCS_IN_FLIGHT.has(name)) {
      return;
    }
    SUB_SYNCS_IN_FLIGHT.add(name);
    run()
      .catch((err) => log.warn({ err, sync: name }, "cloud sub-sync failed"))
      .finally(() => {
        SUB_SYNCS_IN_FLIGHT.delete(name);
      });
  };

  // Pull pending customer diagnostics whenever the shop is entitled — a
  // missed pull never loses data (cloud keeps reports until acked).
  if (modules.includes("diag-intake")) {
    launch("diag-intake", () =>
      pullCloudIntake(prisma, token, settings.cloudApiUrl ?? "", log, notifyCtx)
    );
  }

  // Portal público: re-publica páginas cujo job mudou e recolhe respostas
  // de orçamento feitas pelos clientes no link público.
  if (modules.includes("portal")) {
    launch("portal", () =>
      import("./portal.service.js").then(({ syncPortal }) =>
        syncPortal(prisma, settings.cloudApiUrl ?? "", token, log, notifyCtx)
      )
    );
  }

  // Loja online: publica a montra quando há alterações pendentes e
  // recolhe reservas feitas pelos clientes na página pública.
  if (modules.includes("storefront")) {
    launch("storefront", () =>
      import("./storefront.service.js").then(({ syncStorefront }) =>
        syncStorefront(
          prisma,
          settings.cloudApiUrl ?? "",
          token,
          log,
          notifyCtx
        )
      )
    );
  }

  // Assinatura remota: recolhe assinaturas capturadas na página pública
  // /sign/:token da cloud e entrega-as às sessões locais correspondentes —
  // o poll do diálogo apanha-as sem saber que vieram de fora da LAN.
  if (modules.includes("signature-remote")) {
    launch("signature-remote", () =>
      import("./signature-relay.service.js").then(({ pullSignatureReplies }) =>
        pullSignatureReplies(prisma, settings.cloudApiUrl ?? "", token, log)
      )
    );
  }

  // Multi-loja: empurra o snapshot diário agregado (hoje + ontem) para o
  // dashboard do dono na cloud. Só números — nenhum dado de clientes.
  if (modules.includes("multi-shop")) {
    launch("multi-shop", () =>
      import("./shop-metrics.service.js").then(({ syncShopMetrics }) =>
        syncShopMetrics(prisma, settings.cloudApiUrl ?? "", token, log)
      )
    );
  }

  // Preços de mercado: empurra o snapshot anónimo de preços quando a loja
  // optou pela partilha e há alterações pendentes.
  if (modules.includes("market-prices")) {
    launch("market-prices", () =>
      import("./market-prices.service.js").then(({ syncMarketPrices }) =>
        syncMarketPrices(prisma, settings.cloudApiUrl ?? "", token, log)
      )
    );
  }

  // WhatsApp bot: regista o phone_number_id na cloud e processa mensagens
  // inbound enfileiradas pelo webhook da Meta (responder é daqui, com as
  // credenciais Meta que nunca saem da loja).
  if (modules.includes("whatsapp-bot")) {
    launch("whatsapp-bot", () =>
      import("./whatsapp-bot.service.js").then(({ syncWhatsAppBot }) =>
        syncWhatsAppBot(
          prisma,
          settings.cloudApiUrl ?? "",
          token,
          log,
          notifyCtx,
          modules
        )
      )
    );
  }

  // SMS Pro: esvazia a fila inbound — o poller rápido (12 s) é o
  // caminho principal; isto é a rede de segurança no ciclo lento.
  if (modules.includes("sms")) {
    launch("sms", () =>
      import("./sms-cloud.service.js").then(({ syncSmsInbound }) =>
        syncSmsInbound(
          prisma,
          settings.cloudApiUrl ?? "",
          token,
          log,
          notifyCtx,
          modules
        )
      )
    );
  }

  const status = toStatus(updated);
  status.reachable = true;
  return status;
}

/** Return the cached cloud status; refreshes if the cache is stale. */
export async function getCloudStatus(
  prisma: PrismaClient,
  log: FastifyBaseLogger,
  staleMs = 5 * 60 * 1000
): Promise<CloudStatus> {
  const settings = await getOrCreateShopSettings(prisma);
  if (!settings.cloudShopTokenEncrypted) {
    return toStatus(settings);
  }
  const stale =
    !settings.cloudSyncedAt ||
    Date.now() - settings.cloudSyncedAt.getTime() > staleMs;
  if (stale) {
    return syncCloudEntitlements(prisma, log).catch((err) => {
      if (err instanceof AppError) {
        throw err;
      }
      return toStatus(settings);
    });
  }
  return toStatus(settings);
}

/** Remove the pairing — Pro modules stop working until re-paired.
 * `cloudDeleted` reports the remote outcome: `true` deletion confirmed,
 * `false` attempted but unconfirmed (data may remain), `null` nothing
 * was ever sent — distinguishable from a confirmed cleanup. */
async function unpairCloudLocked(
  prisma: PrismaClient,
  log?: FastifyBaseLogger
): Promise<{ cloudDeleted: boolean | null }> {
  const settings = await getOrCreateShopSettings(prisma);
  let cloudDeleted: boolean | null = null;
  // Explicit unpair is a cancellation: the cloud deletes the Shop row and
  // every owned record cascades with it — tokens, entitlements, relay
  // queues, reports — so nothing of the shop's survives the relationship.
  // Clouds older than the /shops/me endpoint still get the narrower
  // credentials-only cleanup.
  if (settings.cloudApiUrl && settings.cloudShopTokenEncrypted) {
    const token = decryptSecret(settings.cloudShopTokenEncrypted);
    const res = await cloudFetch(settings.cloudApiUrl, "/shops/me", {
      method: "DELETE",
      token,
    }).catch(() => null);
    if (res === null) {
      cloudDeleted = false;
      log?.warn(
        "cloud unreachable during unpair — cloud-side data left behind"
      );
    } else if (res.status === 404) {
      // Legacy cloud without /shops/me: only the narrow credentials wipe
      // exists, so remote data (queues, pages, reports) is left behind.
      cloudDeleted = false;
      await cloudFetch(settings.cloudApiUrl, "/shops/whatsapp-credentials", {
        method: "DELETE",
        token,
      }).catch(() => null);
    } else if (res.ok) {
      cloudDeleted = true;
    } else {
      cloudDeleted = false;
      log?.warn({ status: res.status }, "cloud shop delete failed");
    }
  }
  // No credentials → no deletion request was sent in this operation, so
  // cloudDeleted stays null. That does NOT prove the shop was never
  // paired — a previous partial unpair may already have wiped the local
  // token while data still sits remote. The UI treats null as "nothing
  // to confirm", which is accurate: we can't delete what we can't auth.
  await prisma.shopSettings.update({
    where: { id: "default" },
    data: {
      cloudApiUrl: null,
      cloudShopTokenEncrypted: null,
      cloudShopId: null,
      cloudShopName: null,
      cloudEntitlements: Prisma.DbNull,
      cloudSyncedAt: null,
      whatsappCredentialsAtCloud: false,
      // The remote copies were just wiped — after a re-pair the next sync
      // must re-upload the storefront and price contributions, or both
      // silently stay absent while looking "in sync" locally.
      storeDirty: true,
      pricesDirty: true,
    },
  });
  // A revogação do pairing também reforma o transporte Pro já carregado.
  // Se o contexto ativo for o certificado manual da loja, esse fallback local
  // não é tocado; se for Cloud, as sessões TLS fecham imediatamente em vez de
  // continuarem até uma reconciliação posterior.
  if (lanHttpsListenerMaterialMode() === "cloud") {
    await stopLanHttpsListener();
  }
  return { cloudDeleted };
}

export async function unpairCloud(
  prisma: PrismaClient,
  log?: FastifyBaseLogger
): Promise<{ cloudDeleted: boolean | null }> {
  return await withInvoicingConfigLock(() => unpairCloudLocked(prisma, log));
}

// ── Customer diagnostic intake (Pro module: diag-intake) ────────────

interface CloudIntakePayload {
  aiReport?: string;
  customerEmail?: string;
  customerName: string;
  customerPhone: string;
  device?: {
    brand?: string;
    model?: string;
    os?: string;
    osVersion?: string;
    serial?: string;
  };
  notes?: string;
  results?: Record<string, unknown>;
}

interface CloudIntakeReport {
  createdAt: string;
  id: string;
  payload: CloudIntakePayload;
}

/** Flatten one diagnostic section (e.g. battery) into "a: x, b: y". */
function summarizeResults(results: Record<string, unknown>): string[] {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(results)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const inner = Object.entries(value as Record<string, unknown>)
        .map(([k, v]) => `${k}: ${String(v)}`)
        .join(", ");
      lines.push(`${key} — ${inner}`);
    } else {
      lines.push(`${key}: ${String(value)}`);
    }
  }
  return lines;
}

function buildDeviceLabel(device: CloudIntakePayload["device"]): string {
  const parts = [device?.brand, device?.model].filter(Boolean);
  return parts.length ? parts.join(" ") : "Dispositivo móvel";
}

function buildProblemText(payload: CloudIntakePayload): string {
  const lines = ["Diagnóstico remoto (oficinaos-diag)"];
  const os = [payload.device?.os, payload.device?.osVersion]
    .filter(Boolean)
    .join(" ");
  if (os) {
    lines.push(`Sistema: ${os}`);
  }
  if (payload.device?.serial) {
    lines.push(`Série: ${payload.device.serial}`);
  }
  if (payload.results) {
    lines.push(...summarizeResults(payload.results));
  }
  if (payload.notes) {
    lines.push(`Notas do cliente: ${payload.notes}`);
  }
  return lines.join("\n");
}

/**
 * Pull customer diagnostics pushed to this shop's public code, create an
 * IntakeRequest per report (they land on the same Pedidos queue as the
 * public pre-check form) and ack them so the cloud stops returning them.
 * externalId dedupes reports already imported before a failed ack.
 */
export async function pullCloudIntake(
  prisma: PrismaClient,
  token: string,
  apiUrl: string,
  log: FastifyBaseLogger,
  notifyCtx?: NotifyContext
): Promise<void> {
  const res = await cloudFetch(apiUrl, "/shops/intake", { token });
  if (!res.ok) {
    log.warn({ status: res.status }, "cloud intake fetch failed");
    return;
  }
  const reports = (
    (res.body as { reports?: CloudIntakeReport[] }).reports ?? []
  ).filter((r) => r?.payload?.customerName && r.payload.customerPhone);
  if (reports.length === 0) {
    return;
  }

  const ackIds: string[] = [];
  for (const report of reports) {
    const p = report.payload;
    try {
      const request = await createIntakeRequest(prisma, {
        aiReport: typeof p.aiReport === "string" ? p.aiReport : null,
        code: await generateIntakeRequestCode(prisma),
        customerEmail: p.customerEmail || null,
        customerName: p.customerName,
        customerPhone: p.customerPhone,
        deviceLabel: buildDeviceLabel(p.device),
        diagnostic: JSON.parse(JSON.stringify(p)),
        externalId: report.id,
        problem: buildProblemText(p),
        whatsappOptIn: false,
      });
      ackIds.push(report.id);
      notifyIntakeStaff(prisma, request, notifyCtx, log);
    } catch (err) {
      // Unique violation on externalId = already imported before a crash —
      // still ack so the cloud stops redelivering it.
      if (isUniqueViolation(err, "externalId")) {
        ackIds.push(report.id);
      } else {
        log.warn({ err, reportId: report.id }, "intake report import failed");
      }
    }
  }

  if (ackIds.length) {
    const ack = await cloudFetch(apiUrl, "/shops/intake/ack", {
      body: { ids: ackIds },
      method: "POST",
      token,
    });
    if (!ack.ok) {
      log.warn({ status: ack.status }, "cloud intake ack failed");
    }
  }
  log.info({ imported: ackIds.length }, "cloud intake pulled");
}

function notifyIntakeStaff(
  prisma: PrismaClient,
  request: { code: string; customerName: string; deviceLabel: string },
  notifyCtx: NotifyContext | undefined,
  log: FastifyBaseLogger
): void {
  if (!notifyCtx) {
    return;
  }
  findManyUsers(
    prisma,
    { isActive: true, role: { in: [Role.OWNER, Role.FRONT_DESK] } },
    { id: true }
  )
    .then((users) =>
      users.length
        ? notify(notifyCtx, {
            context: {
              customerName: request.customerName,
              deviceLabel: request.deviceLabel,
              requestCode: request.code,
            },
            eventName: "pre_check_submitted",
            recipients: { userIds: users.map((u) => u.id) },
          })
        : undefined
    )
    .catch((err) => log.warn({ err }, "intake notification failed"));
}
