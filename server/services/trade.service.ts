import { randomUUID } from "node:crypto";
import { Prisma } from "@generated/client";
import { z } from "zod";
import { AppError } from "../../shared/errors/app-error.js";
import { loadEnv } from "../config/env.js";
import { decryptSecret, encryptSecret } from "../lib/crypto.js";
import { assertNotDemoMode } from "../lib/demo.js";
import { getOrCreateShopSettings } from "../repositories/settings.repository.js";
import type { DbClient } from "../repositories/types.js";

const TRADE_API_PREFIX = "/api/v1";
const FETCH_TIMEOUT_MS = 10_000;
const ACCOUNT_FETCH_TIMEOUT_MS = 3000;
const TRAILING_SLASHES = /\/+$/;

export const TRADE_CONNECT_SCOPES = ["read", "publish"] as const;

const deviceResponseSchema = z.object({
  deviceCode: z.string().min(16),
  userCode: z.string().min(4).max(20),
  verificationUri: z.string().url(),
  expiresIn: z.number().int().positive(),
  interval: z.number().int().positive(),
});

const tokenResponseSchema = z.object({
  token: z.string().startsWith("mc_").min(8),
  tokenType: z.literal("Bearer").optional(),
  scopes: z.array(z.enum(["read", "publish", "messages"])).min(1),
  clientId: z.string().min(1),
});

const meResponseSchema = z.object({
  name: z.string().optional(),
  nifLast4: z.string().max(8).optional(),
  taxIdLast4: z.string().max(8).optional(),
  nifMasked: z.string().max(40).optional(),
});

interface TradeFetchResult {
  body: unknown;
  ok: boolean;
  status: number;
}

export interface TradeStatus {
  clientId: string | null;
  connectedAt: string | null;
  linked: boolean;
  nifMasked: string | null;
  scopes: string[];
  sellerName: string | null;
}

interface PairingSession {
  expiresAt: number;
  generation: number;
}

const pairingSessions = new Map<string, PairingSession>();
let pairingGeneration = 0;
let tradeWrite = Promise.resolve();

// Keep the generation check and asynchronous token write ordered with disconnect.
function serializeTradeWrite<T>(write: () => Promise<T>): Promise<T> {
  const result = tradeWrite.then(write);
  tradeWrite = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

function tradeApiUrl(): string {
  return loadEnv().TRADE_API_URL.replace(TRAILING_SLASHES, "");
}

export async function tradeFetch(
  path: string,
  init: {
    body?: unknown;
    method?: string;
    timeoutMs?: number;
    token?: string;
  } = {}
): Promise<TradeFetchResult | null> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    init.timeoutMs ?? FETCH_TIMEOUT_MS
  );
  try {
    const res = await fetch(`${tradeApiUrl()}${TRADE_API_PREFIX}${path}`, {
      method: init.method ?? "GET",
      headers: {
        ...(init.body === undefined
          ? {}
          : { "content-type": "application/json" }),
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as unknown;
    return { body, ok: res.ok, status: res.status };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function tradeErrorCode(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return null;
  }
  const error = (body as { error?: unknown }).error;
  if (!error || typeof error !== "object" || Array.isArray(error)) {
    return null;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function maskNif(last4: string | null): string | null {
  return last4 ? `***${last4}` : null;
}

function toTradeStatus(settings: {
  tradeClientId: string | null;
  tradeConnectedAt: Date | null;
  tradeNifLast4: string | null;
  tradeScopes: unknown;
  tradeSellerName: string | null;
  tradeTokenEncrypted: string | null;
}): TradeStatus {
  return {
    clientId: settings.tradeClientId,
    connectedAt: settings.tradeConnectedAt?.toISOString() ?? null,
    linked: settings.tradeTokenEncrypted !== null,
    nifMasked: maskNif(settings.tradeNifLast4),
    scopes: stringArray(settings.tradeScopes),
    sellerName: settings.tradeSellerName,
  };
}

async function readTradeAccount(token: string): Promise<{
  nifLast4: string | null;
  sellerName: string | null;
}> {
  const res = await tradeFetch("/me", {
    timeoutMs: ACCOUNT_FETCH_TIMEOUT_MS,
    token,
  });
  if (!res?.ok) {
    return { nifLast4: null, sellerName: null };
  }
  const parsed = meResponseSchema.safeParse(res.body);
  if (!parsed.success) {
    return { nifLast4: null, sellerName: null };
  }
  const me = parsed.data;
  const maskedDigits = me.nifMasked?.replace(/[^a-z0-9]/gi, "").slice(-4);
  return {
    nifLast4: me.nifLast4 ?? me.taxIdLast4 ?? maskedDigits ?? null,
    sellerName: me.name ?? null,
  };
}

export async function getTradeCredentials(prisma: DbClient): Promise<{
  clientId: string | null;
  token: string;
}> {
  const settings = await getOrCreateShopSettings(prisma);
  const token = settings.tradeTokenEncrypted
    ? decryptSecret(settings.tradeTokenEncrypted)
    : "";
  if (!token) {
    throw new AppError("TRADE_NOT_LINKED");
  }
  return { clientId: settings.tradeClientId, token };
}

export async function getTradeStatus(prisma: DbClient): Promise<TradeStatus> {
  const settings = await getOrCreateShopSettings(prisma);
  return toTradeStatus(settings);
}

export async function startTradeLink(prisma: DbClient): Promise<{
  deviceCode: string;
  expiresIn: number;
  interval: number;
  userCode: string;
  verificationUri: string;
}> {
  assertNotDemoMode();
  const generation = pairingGeneration;
  const settings = await getOrCreateShopSettings(prisma);
  const tradeInstanceId = settings.tradeInstanceId ?? randomUUID();
  if (!settings.tradeInstanceId) {
    await prisma.shopSettings.update({
      where: { id: "default" },
      data: { tradeInstanceId },
    });
  }

  const res = await tradeFetch("/connect/device", {
    method: "POST",
    body: {
      kind: "oficinaos",
      name: settings.shopName || "OficinaOS",
      instanceId: tradeInstanceId,
      scopes: [...TRADE_CONNECT_SCOPES],
    },
  });
  if (!res) {
    throw new AppError("TRADE_UNREACHABLE");
  }
  if (!res.ok) {
    throw new AppError("TRADE_PAIRING_FAILED", {
      tradeStatus: res.status,
    });
  }
  const parsed = deviceResponseSchema.safeParse(res.body);
  if (!parsed.success) {
    throw new AppError("TRADE_PAIRING_FAILED");
  }
  if (generation !== pairingGeneration) {
    throw new AppError("TRADE_PAIRING_FAILED");
  }
  const now = Date.now();
  for (const [code, session] of pairingSessions) {
    if (session.expiresAt <= now) {
      pairingSessions.delete(code);
    }
  }
  pairingSessions.set(parsed.data.deviceCode, {
    expiresAt: now + parsed.data.expiresIn * 1000,
    generation,
  });
  return parsed.data;
}

export type TradePollResult =
  | { state: "expired" }
  | { state: "linked"; status: TradeStatus }
  | { state: "pending" };

export async function completeTradeLink(
  prisma: DbClient,
  deviceCode: string
): Promise<TradePollResult> {
  assertNotDemoMode();
  const session = pairingSessions.get(deviceCode);
  if (!session || session.expiresAt <= Date.now()) {
    return { state: "expired" };
  }
  const res = await tradeFetch("/connect/token", {
    method: "POST",
    body: { deviceCode },
  });
  if (!res) {
    throw new AppError("TRADE_UNREACHABLE");
  }
  if (!res.ok) {
    const code = tradeErrorCode(res.body);
    if (code === "authorization_pending") {
      return { state: "pending" };
    }
    if (code === "expired_token" || code === "invalid_grant") {
      return { state: "expired" };
    }
    throw new AppError("TRADE_PAIRING_FAILED", {
      tradeCode: code ?? undefined,
      tradeStatus: res.status,
    });
  }

  const parsed = tokenResponseSchema.safeParse(res.body);
  if (!parsed.success) {
    throw new AppError("TRADE_PAIRING_FAILED");
  }
  const payload = parsed.data;
  const account = await readTradeAccount(payload.token);

  return serializeTradeWrite(async () => {
    if (session.generation !== pairingGeneration) {
      return { state: "expired" };
    }
    const settings = await prisma.shopSettings.update({
      where: { id: "default" },
      data: {
        tradeTokenEncrypted: encryptSecret(payload.token),
        tradeClientId: payload.clientId,
        tradeSellerName: account.sellerName,
        tradeNifLast4: account.nifLast4,
        tradeScopes: payload.scopes,
        tradeConnectedAt: new Date(),
      },
    });
    return session.generation === pairingGeneration
      ? { state: "linked", status: toTradeStatus(settings) }
      : { state: "expired" };
  });
}

export async function disconnectTrade(prisma: DbClient): Promise<{
  ok: true;
  remoteRevoked: boolean;
}> {
  assertNotDemoMode();
  pairingGeneration += 1;
  pairingSessions.clear();
  return await serializeTradeWrite(() => clearTradeConnection(prisma));
}

async function clearTradeConnection(prisma: DbClient): Promise<{
  ok: true;
  remoteRevoked: boolean;
}> {
  const settings = await getOrCreateShopSettings(prisma);
  const token = settings.tradeTokenEncrypted
    ? decryptSecret(settings.tradeTokenEncrypted)
    : "";
  let remoteRevoked = false;

  if (token && settings.tradeClientId) {
    // Best-effort: o Trade ainda não expõe auto-revogação a clientes mc_*
    // (oficinaos-market#229). Se vier a permiti-la neste endpoint, a app
    // passa a revogar sem precisar de outra atualização; em 403/404 ou com
    // o Trade em baixo, a limpeza local continua a ser garantida.
    const res = await tradeFetch(
      `/me/clients/${encodeURIComponent(settings.tradeClientId)}`,
      { method: "DELETE", timeoutMs: 4000, token }
    );
    remoteRevoked = res?.ok === true;
  }

  await prisma.shopSettings.update({
    where: { id: "default" },
    data: {
      tradeTokenEncrypted: null,
      tradeClientId: null,
      tradeSellerName: null,
      tradeNifLast4: null,
      tradeScopes: Prisma.DbNull,
      tradeConnectedAt: null,
    },
  });
  return { ok: true, remoteRevoked };
}
