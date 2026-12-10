import type { PrismaClient } from "@generated/client";
import type { FastifyBaseLogger } from "fastify";
import { resolveShopTimezone } from "../../shared/timezones";
import { decryptSecret } from "../lib/crypto.js";
import { documentLocaleForCountry } from "../lib/document-locale.js";
import { getOrCreateShopSettings } from "../repositories/settings.repository.js";
import { isModuleEnabled } from "../utils/modules.js";
import { botAiReplyAccountKey } from "./bot-ai-sequences.js";
import {
  type BotReplyCtx,
  escalateToStaff,
  findCustomersByPhone,
  handleInboundMessage,
  type InboundMessage,
  isStopText,
  revokeConsentForStop,
} from "./bot-intents.js";
import {
  type EvolutionConfig,
  getEvolutionState,
  sendEvolutionPresence,
  sendEvolutionText,
} from "./evolution.service.js";
import {
  INBOX_CHANNEL_EVOLUTION,
  recordInboundMessage,
} from "./inbox.service.js";
import type { NotifyContext } from "./job.service.js";
import { tryHandlePontoStaff } from "./ponto/handler.js";
import { rateOk } from "./rate-limit.js";
import type { BeforeSendHook } from "./whatsapp-channel.js";

/**
 * §5.7 — bot WhatsApp sobre Evolution API (transporte não-oficial).
 *
 * Pro (`whatsapp-bot` nos entitlements) + termo do bot aceite
 * (`whatsappBotDisclaimerAt`, separado do disclaimer do transporte).
 * As proteções anti-ban são obrigatórias — responder como um humano:
 * só clientes, só texto, dedupe, atraso com "a escrever…", 10/h por
 * número e teto diário por instância. Erro de sessão suspende o bot
 * (`whatsappBotSuspendedAt`) até o termo ser aceite de novo.
 */

const RATE_LIMIT_PER_HOUR = 10;
const DEFAULT_DAILY_CAP = 200;
const REPLY_DELAY_MIN_MS = 3000;
const REPLY_DELAY_SPREAD_MS = 5000;
const DEDUPE_MAX = 5000;
const UPSERT_EVENT = "messages.upsert";
const GROUP_SUFFIX_RE = /@(g\.us|broadcast|newsletter)$/i;
const NON_DIGIT_RE = /\D/g;
const SESSION_STATES = new Set(["close"]);

// Dedupe por id da mensagem — a Evolution re-entrega MESSAGES_UPSERT ao
// reconectar. Em memória: reiniciar a app aceita uma re-entrega isolada,
// o que é preferível a guardar ids numa tabela sem TTL.
const seenMessageIds = new Set<string>();
// Teto de notificações ao staff por remetente/hora — cobre número
// desconhecido e mídia não-texto (anti-flood do inbox do staff).
const STAFF_NOTIFY_LIMIT_PER_HOUR = 2;
let dayBucket = "";
let dayCount = 0;
let dayCapNotified = false;

interface EvolutionUpsertData {
  key?: {
    fromMe?: boolean;
    id?: string;
    remoteJid?: string;
    remoteJidAlt?: string;
  };
  message?: {
    buttonsResponseMessage?: {
      selectedButtonId?: string;
      selectedDisplayText?: string;
    };
    conversation?: string;
    extendedTextMessage?: {
      // reply-quote: stanzaId é o key.id da mensagem citada — o livro
      // de ponto correlaciona a resposta com o lembrete enviado.
      contextInfo?: { stanzaId?: string };
      text?: string;
    };
    imageMessage?: { mimetype?: string; url?: string };
    listResponseMessage?: {
      singleSelectReply?: {
        selectedRowId?: string;
        selectedRowTitle?: string;
      };
    };
    locationMessage?: {
      degreesLatitude?: number;
      degreesLongitude?: number;
      name?: string;
    };
  };
  messageTimestamp?: number;
  messageType?: string;
  pushName?: string;
}

interface EvolutionEnvelope {
  data?: EvolutionUpsertData | { messages?: EvolutionUpsertData[] };
  event?: string;
}

interface ParsedInbound {
  /** null quando a mensagem não é texto — escala ao staff sem resposta. */
  data: EvolutionUpsertData;
  fromPhone: string;
  id: string;
  /** Foto recebida (imageMessage) — o livro de ponto regista só o facto
   *  e a hora; nunca descarrega a imagem. */
  imageRef?: InboundMessage["imageRef"];
  /** Id do botão/lista respondido (buttonsResponse/listResponse). */
  interactiveId?: string | null;
  /** Localização partilhada (locationMessage) — livro de ponto. */
  location?: InboundMessage["location"];
  /** stanzaId da mensagem citada (reply-quote) — livro de ponto. */
  quotedMessageId?: string;
  text: string | null;
}

/** Campos normalizados de uma mensagem Evolution (texto, localização,
 *  imagem, botão interativo, citação). */
function messageFields(data: EvolutionUpsertData): {
  imageRef?: InboundMessage["imageRef"];
  interactiveId?: string | null;
  location?: InboundMessage["location"];
  quotedMessageId?: string;
  text: string | null;
} {
  const msg = data.message;
  const text =
    msg?.conversation ??
    msg?.extendedTextMessage?.text ??
    msg?.buttonsResponseMessage?.selectedDisplayText ??
    msg?.listResponseMessage?.singleSelectReply?.selectedRowTitle ??
    null;
  const loc = msg?.locationMessage;
  const location =
    typeof loc?.degreesLatitude === "number" &&
    typeof loc?.degreesLongitude === "number"
      ? { lat: loc.degreesLatitude, lng: loc.degreesLongitude }
      : undefined;
  const imageMessage = msg?.imageMessage;
  const imageRef = imageMessage
    ? { mimetype: imageMessage.mimetype ?? null }
    : undefined;
  const interactiveId =
    msg?.buttonsResponseMessage?.selectedButtonId ??
    msg?.listResponseMessage?.singleSelectReply?.selectedRowId ??
    null;
  const quotedMessageId = msg?.extendedTextMessage?.contextInfo?.stanzaId;
  return {
    ...(imageRef ? { imageRef } : {}),
    ...(interactiveId ? { interactiveId } : {}),
    ...(location ? { location } : {}),
    ...(quotedMessageId ? { quotedMessageId } : {}),
    text,
  };
}

/** Envelope Evolution → mensagens normalizadas já filtradas (anti-ban). */
function parseUpserts(envelope: EvolutionEnvelope): ParsedInbound[] {
  const event = (envelope.event ?? "").toLowerCase();
  if (event !== UPSERT_EVENT) {
    return [];
  }
  const raw = envelope.data;
  let items: EvolutionUpsertData[] = [];
  if (raw && "messages" in raw && Array.isArray(raw.messages)) {
    items = raw.messages;
  } else if (raw && "key" in (raw as EvolutionUpsertData)) {
    items = [raw as EvolutionUpsertData];
  }
  const out: ParsedInbound[] = [];
  for (const data of items) {
    const rawJid = data.key?.remoteJid ?? "";
    // WhatsApp LID: em DMs endereçadas por LID o remoteJid vem
    // «<lid>@lid» e os seus dígitos NÃO são o telefone — a Evolution
    // expõe o número real em remoteJidAlt. Sem esta troca o trabalhador
    // nunca correspondia ao staff nem recebia resposta no número certo.
    const jid = rawJid.endsWith("@lid")
      ? (data.key?.remoteJidAlt ?? rawJid)
      : rawJid;
    // Anti-ban: ignora o que sai do próprio número, grupos, broadcast e
    // newsletters — responder a esses é o padrão clássico de bot banido.
    if (data.key?.fromMe || !jid || GROUP_SUFFIX_RE.test(jid)) {
      continue;
    }
    const id = data.key?.id;
    if (!id || seenMessageIds.has(id)) {
      continue;
    }
    if (seenMessageIds.size >= DEDUPE_MAX) {
      seenMessageIds.clear();
    }
    seenMessageIds.add(id);
    out.push({
      data,
      // A Evolution entrega sempre dígitos internacionais de JID, sem "+".
      // O "+" é só a marca explícita para a normalização não os tratar como
      // número nacional quando o countryCode tem capitalização/valor legado.
      fromPhone: `+${jid.replace(NON_DIGIT_RE, "")}`,
      id,
      ...messageFields(data),
    });
  }
  return out;
}

function dailyCapExceeded(cap: number): boolean {
  const today = new Date().toISOString().slice(0, 10);
  if (dayBucket !== today) {
    dayBucket = today;
    dayCount = 0;
    dayCapNotified = false;
  }
  if (dayCount < cap) {
    return false;
  }
  return true;
}

/** Suspende o bot e avisa o staff — erro de sessão/bloqueio da Evolution. */
async function suspendBot(
  prisma: PrismaClient,
  ctx: BotReplyCtx,
  msg: InboundMessage,
  config: EvolutionConfig
): Promise<boolean> {
  // Escrita condicional na mesma conta que devolveu `close`: se o operador
  // trocou de instância/endpoint entretanto, count=0 e não se suspende nem
  // se alerta a conta substituta. O null cobre a instância default legada.
  const instanceWhere =
    config.instance === "oficinaos"
      ? [{ evolutionInstance: "oficinaos" }, { evolutionInstance: null }]
      : [{ evolutionInstance: config.instance }];
  const suspended = await prisma.shopSettings.updateMany({
    data: { whatsappBotSuspendedAt: new Date() },
    where: {
      id: "default",
      evolutionUrl: config.baseUrl,
      OR: instanceWhere,
    },
  });
  if (suspended.count !== 1) {
    return false;
  }
  ctx.log.warn(
    "evolution-bot: sessão fechada — bot suspenso até re-aceite do termo"
  );
  await escalateToStaff(
    ctx,
    "WhatsApp (sessão caiu — bot suspenso)",
    msg,
    null,
    null
  );
  return true;
}

/** Confirma uma falha de sessão Evolution e aplica a mesma suspensão do
 *  envio imediato. O ctx mínimo é suficiente porque a escalada só usa
 *  prisma/log e trata o websocket como opcional. */
export async function suspendEvolutionBotIfSessionClosed(args: {
  config: EvolutionConfig;
  log: FastifyBaseLogger;
  notifyCtx?: NotifyContext;
  phone: string;
  prisma: PrismaClient;
  text: string;
}): Promise<boolean> {
  const { config, log, notifyCtx, phone, prisma, text } = args;
  const state = await getEvolutionState(
    config.baseUrl,
    config.apiKey,
    config.instance
  ).catch(() => "unreachable" as const);
  if (!SESSION_STATES.has(state)) {
    return false;
  }
  // A config usada no envio é um snapshot. Se o operador trocou para outra
  // instância/conta entretanto, o `close` da antiga não pode suspender a
  // substituta — só se a conta ativa ainda for a mesma é que a suspensão
  // (e o alerta ao staff) se aplicam.
  const currentSettings = await getOrCreateShopSettings(prisma).catch(
    () => null
  );
  const activeConfig = currentSettings
    ? evolutionConfigOf(currentSettings)
    : null;
  if (
    !activeConfig ||
    evolutionReplyAccount(activeConfig) !== evolutionReplyAccount(config)
  ) {
    return false;
  }
  const msg = {
    createdAt: new Date().toISOString(),
    fromPhone: phone,
    id: `evolution-session:${Date.now()}`,
    messageType: "text",
    text,
  } satisfies InboundMessage;
  return await suspendBot(
    prisma,
    { log, notifyCtx, prisma } as BotReplyCtx,
    msg,
    config
  );
}

type Settings = Awaited<ReturnType<typeof getOrCreateShopSettings>>;

function entitlementsOf(settings: Settings): string[] {
  return Array.isArray(settings.cloudEntitlements)
    ? (settings.cloudEntitlements as string[]).filter(
        (m): m is string => typeof m === "string"
      )
    : [];
}

/** Gates do §5.7: transporte Evolution + WhatsApp ligado + termo do bot
 * aceite + não suspenso + entitlement "whatsapp-bot" FRESCO. Sem isso a
 * rota devolve 200 sem processar — grátis não tem bot. O entitlement é
 * validado com isModuleEnabled (cache de 24 h): uma loja desligada da
 * Cloud não fica a responder para sempre numa lista de módulos velha. */
function botGateOpen(settings: Settings): boolean {
  return Boolean(
    settings.whatsappEnabled &&
      settings.whatsappTransport === "evolution" &&
      settings.whatsappBotDisclaimerAt &&
      !settings.whatsappBotSuspendedAt &&
      isModuleEnabled(settings, "whatsapp-bot")
  );
}

function evolutionConfigOf(settings: Settings): EvolutionConfig | null {
  const apiKey = settings.evolutionApiKeyEncrypted
    ? decryptSecret(settings.evolutionApiKeyEncrypted)
    : null;
  if (!(settings.evolutionUrl && apiKey)) {
    return null;
  }
  return {
    apiKey,
    baseUrl: settings.evolutionUrl,
    instance: settings.evolutionInstance ?? "oficinaos",
  };
}

/** Config Evolution pública — usada pelo envio staff da inbox (§G.5). */
export function evolutionConfigFor(settings: Settings): EvolutionConfig | null {
  return evolutionConfigOf(settings);
}

/** Identidade da instância WhatsApp que recebeu o inbound — sem segredos. */
export function evolutionReplyAccount(config: EvolutionConfig): string {
  return botAiReplyAccountKey(config.baseUrl, config.instance);
}

/** Sleep do atraso humano — a única parte pré-commit cancelável do envio. */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Envio staff via Evolution com as MESMAS proteções anti-ban do bot
 * (§G.5): limiter horário por remetente e teto diário da instância, presença
 * "a escrever…" + atraso humano e só depois o texto. Respostas automáticas
 * diferidas usam um balde horário próprio para não bloquearem o staff.
 */
export async function sendViaEvolutionAntiBan(
  prisma: PrismaClient,
  log: FastifyBaseLogger,
  config: EvolutionConfig,
  phone: string,
  text: string,
  cap: number,
  signal?: AbortSignal,
  beforeSend?: BeforeSendHook,
  rateLimitBucket = "staff",
  beforePresence?: BeforeSendHook
): Promise<{
  error?: string;
  preSendFailure?: boolean;
  success: boolean;
  uncertain?: boolean;
}> {
  if (signal?.aborted) {
    return { error: "cancelado", preSendFailure: true, success: false };
  }
  if (dailyCapExceeded(cap)) {
    return {
      error: "teto_diario_evolution",
      preSendFailure: true,
      success: false,
    };
  }
  if (!rateOk(phone, RATE_LIMIT_PER_HOUR, rateLimitBucket)) {
    return {
      error: "limite_horario_evolution",
      preSendFailure: true,
      success: false,
    };
  }
  // Respostas diferidas validam a posse/STOP antes da presença sem marcar a
  // fronteira de submissão — um cancelamento durante a espera da sequência
  // não pode mostrar "a escrever…" nem chegar a enviar o texto.
  if (beforePresence && !(await beforePresence().catch(() => false))) {
    return { error: "cancelado", preSendFailure: true, success: false };
  }
  dayCount += 1;
  const delay = REPLY_DELAY_MIN_MS + Math.random() * REPLY_DELAY_SPREAD_MS;
  await sendEvolutionPresence(config, phone, delay).catch(() => null);
  try {
    await abortableSleep(delay, signal);
  } catch {
    dayCount -= 1;
    return { error: "cancelado", preSendFailure: true, success: false };
  }
  if (signal?.aborted) {
    dayCount -= 1;
    return { error: "cancelado", preSendFailure: true, success: false };
  }
  const settings = await getOrCreateShopSettings(prisma);
  // O prazo pode expirar durante a leitura — a Evolution ainda não tem o texto.
  if (signal?.aborted) {
    dayCount -= 1;
    return { error: "cancelado", preSendFailure: true, success: false };
  }
  if (beforeSend && !(await beforeSend().catch(() => false))) {
    dayCount -= 1;
    return { error: "cancelado", preSendFailure: true, success: false };
  }
  const res = await sendEvolutionText(config, phone, text, settings);
  if (!res.success) {
    // A tentativa já consumiu o padrão anti-ban (presença + atraso + POST);
    // falhar o transporte não devolve a vaga diária.
    log.warn({ err: res.error }, "evolution staff send failed");
    return {
      error: res.error,
      success: false,
      ...(res.uncertain ? { uncertain: true } : {}),
    };
  }
  return { success: true };
}

function buildCtx(
  prisma: PrismaClient,
  settings: Settings,
  log: FastifyBaseLogger,
  notifyCtx: NotifyContext | undefined,
  modules: string[]
): BotReplyCtx {
  const cloudToken = settings.cloudShopTokenEncrypted
    ? decryptSecret(settings.cloudShopTokenEncrypted)
    : null;
  return {
    ai:
      cloudToken && settings.cloudApiUrl
        ? {
            apiUrl: settings.cloudApiUrl,
            cloudShopId: settings.cloudShopId,
            avgRepairDaysAfterPart: settings.botAvgRepairDaysAfterPart,
            botInfoText: settings.botInfoText,
            channel: "evolution",
            enabled: settings.botAiEnabled,
            maxRepliesPerConv: settings.botAiMaxRepliesPerConv,
            replyDebounceSeconds: settings.botAiReplyDebounceSeconds,
            module: "whatsapp-bot",
            modules,
            token: cloudToken,
          }
        : undefined,
    currency: settings.currency ?? "EUR",
    inbox: {
      channel: INBOX_CHANNEL_EVOLUTION,
      enabled: isModuleEnabled(settings, "ai-inbox"),
    },
    locale: documentLocaleForCountry(settings.countryCode),
    log,
    notifyCtx,
    portalApiUrl: settings.cloudApiUrl,
    portalEnabled: modules.includes("portal"),
    pontoOnly: settings.shopMode === "ponto_only",
    prisma,
    shopLabel:
      [settings.shopName, settings.phone].filter(Boolean).join(" · ") ||
      "a loja",
    // Mesma precedência do resto da app — sem ela a vistaCliente caía
    // no fallback fixo de Lisboa e as datas saiam no dia errado.
    timezone: resolveShopTimezone(settings),
  };
}

/** Send "humano": presença a escrever + atraso 3–8 s + texto. */
function makeSend(
  prisma: PrismaClient,
  ctx: BotReplyCtx,
  config: EvolutionConfig,
  msg: InboundMessage,
  log: FastifyBaseLogger
): (text: string) => Promise<boolean> {
  return async (text) => {
    const delay = REPLY_DELAY_MIN_MS + Math.random() * REPLY_DELAY_SPREAD_MS;
    await sendEvolutionPresence(config, msg.fromPhone, delay).catch(() => null);
    await new Promise((r) => setTimeout(r, delay));
    // Leitura fresca por envio: uma revogação do módulo "whatsapp-bot"
    // entre o gate do envelope e esta resposta bloqueia aqui o texto.
    const settings = await getOrCreateShopSettings(prisma);
    const res = await sendEvolutionText(config, msg.fromPhone, text, settings);
    if (!res.success) {
      log.warn(
        { err: res.error, to: msg.fromPhone },
        "evolution-bot reply failed"
      );
      // Erro de sessão/bloqueio: confirma o estado e suspende o bot.
      const suspended = await suspendEvolutionBotIfSessionClosed({
        config,
        log,
        notifyCtx: ctx.notifyCtx,
        phone: msg.fromPhone,
        prisma,
        text: msg.text ?? "",
      }).catch((err) => {
        log.warn({ err }, "evolution-bot suspend failed");
        return false;
      });
      if (!suspended) {
        // Falha transitória ou instância incontactável: nada a suspender.
      }
    }
    return res.success;
  };
}

/**
 * Processa um envelope MESSAGES_UPSERT da Evolution (webhook LAN).
 * Chamado só depois de o token da rota validar; cada proteção abaixo é
 * uma exigência do plano anti-ban, não opcional.
 */
export async function handleEvolutionInbound(
  prisma: PrismaClient,
  log: FastifyBaseLogger,
  notifyCtx: NotifyContext | undefined,
  envelope: EvolutionEnvelope
): Promise<boolean> {
  const settings = await getOrCreateShopSettings(prisma);
  // §G.7 — com "ai-inbox" o inbound grava-se na caixa de entrada mesmo
  // sem "whatsapp-bot" (ou com o bot suspenso/termo por aceitar): a
  // gravação acontece no topo do loop, antes do gate do bot, e o
  // dedupe por evo-<id> torna a re-gravação no pipeline uma no-op.
  // Gate fechado sem inbox: o loop corre na mesma — processParsed só
  // executa PARAR/STOP nesse modo, porque a revogação de consentimento
  // é legal e não pode morrer com o bot.
  const inboxEnabled = isModuleEnabled(settings, "ai-inbox");
  const botOpen = botGateOpen(settings);
  const config = botOpen ? evolutionConfigOf(settings) : null;
  if (botOpen && !config) {
    return false;
  }
  // O livro de ponto é módulo próprio: corre mesmo com o bot de
  // clientes suspenso/fechado — precisa só das credenciais Evolution
  // (para responder) e do entitlement de transporte "whatsapp-bot".
  const evoConfig = evolutionConfigOf(settings);
  const ctx = botOpen
    ? buildCtx(prisma, settings, log, notifyCtx, entitlementsOf(settings))
    : null;
  const cap = settings.whatsappBotDailyCap ?? DEFAULT_DAILY_CAP;
  let retryNeeded = false;
  for (const parsed of parseUpserts(envelope)) {
    let messageRetryNeeded = false;
    try {
      messageRetryNeeded = await processParsed(
        prisma,
        log,
        ctx,
        config,
        parsed,
        inboxEnabled,
        botOpen,
        cap,
        settings,
        evoConfig
      );
    } catch (err) {
      log.warn({ err }, "evolution inbound processing failed");
      messageRetryNeeded = true;
    }
    if (messageRetryNeeded) {
      // O 5xx faz a Evolution reentregar o envelope; sem retirar este id
      // do dedupe a reentrega era ignorada antes de repetir o cancelamento.
      seenMessageIds.delete(parsed.id);
    }
    retryNeeded = messageRetryNeeded || retryNeeded;
  }
  return retryNeeded;
}

/** Envio do livro de ponto — mesmas proteções anti-ban do bot
 *  (presença "a escrever…" + atraso humano) mas SEM o suspendBot: uma
 *  sessão caída não pode calar o registo de ponto, e o teto diário do
 *  bot de clientes não se aplica a comandos de staff (o rateOk "ponto"
 *  limita o volume). Devolve o resultado completo (messageId incluído):
 *  o caller adapta-o a `send`/`sendWithId` do transporte. */
function makePontoSend(
  prisma: PrismaClient,
  log: FastifyBaseLogger,
  config: EvolutionConfig,
  phone: string
): (text: string) => Promise<{
  error?: string;
  messageId?: string;
  success: boolean;
}> {
  return async (text) => {
    const delay = REPLY_DELAY_MIN_MS + Math.random() * REPLY_DELAY_SPREAD_MS;
    await sendEvolutionPresence(config, phone, delay).catch(() => null);
    await new Promise((r) => setTimeout(r, delay));
    // Leitura fresca por envio — revogação do whatsapp-bot trava aqui.
    const settings = await getOrCreateShopSettings(prisma);
    const res = await sendEvolutionText(config, phone, text, settings);
    if (!res.success) {
      log.warn({ err: res.error, to: phone }, "evolution ponto reply failed");
    }
    return res;
  };
}

/** messageType do pipeline partilhado: a Evolution etiqueta texto como
 *  "conversation"/"extendedTextMessage" — o pipeline só reconhece
 *  "text"; o resto escala ao staff. Localização/imagem/botões alimentam
 *  o livro de ponto. */
function inboundMessageType(parsed: ParsedInbound): string {
  if (parsed.location) {
    return "location";
  }
  if (parsed.imageRef) {
    return "image";
  }
  return parsed.text === null ? "other" : "text";
}

/** Livro de ponto na Evolution — ANTES da inbox e do gate de clientes:
 *  telefone de funcionário com pontoEnabled nunca é conversa de cliente
 *  (§4). Corre com o bot suspenso/fechado; precisa das credenciais
 *  Evolution para responder e do entitlement de transporte
 *  "whatsapp-bot". Devolve true quando a mensagem ficou no ponto. */
function tryPontoForEvolution(
  prisma: PrismaClient,
  log: FastifyBaseLogger,
  ctx: BotReplyCtx | null,
  parsed: ParsedInbound,
  msg: InboundMessage,
  inboxEnabled: boolean,
  settings: Settings,
  evoConfig: EvolutionConfig
): Promise<boolean> {
  const pontoCtx: BotReplyCtx =
    ctx ??
    ({
      currency: settings.currency ?? "EUR",
      inbox: inboxEnabled
        ? { channel: INBOX_CHANNEL_EVOLUTION, enabled: true }
        : undefined,
      locale: documentLocaleForCountry(settings.countryCode),
      log,
      notifyCtx: undefined,
      prisma,
      shopLabel:
        [settings.shopName, settings.phone].filter(Boolean).join(" · ") ||
        "a loja",
      timezone: resolveShopTimezone(settings),
    } satisfies BotReplyCtx);
  // O envio devolve o key.id — `sendWithId` expõe-o às perguntas de
  // seguimento do lembrete de saída (citação do trabalhador).
  const pontoSend = makePontoSend(prisma, log, evoConfig, parsed.fromPhone);
  return tryHandlePontoStaff(
    pontoCtx,
    msg,
    {
      channelLabel: "WhatsApp",
      ponto: { transport: "whatsapp_evolution" },
      send: async (text) => (await pontoSend(text)).success,
      sendWithId: pontoSend,
    },
    { shopSettings: settings }
  ).catch((err) => {
    log.warn({ err }, "evolution ponto handler falhou");
    return false;
  });
}

/** Inbox-record + gate do bot por mensagem (§G.7). */
async function processParsed(
  prisma: PrismaClient,
  log: FastifyBaseLogger,
  ctx: BotReplyCtx | null,
  config: EvolutionConfig | null,
  parsed: ParsedInbound,
  inboxEnabled: boolean,
  botOpen: boolean,
  cap: number,
  settings: Settings,
  evoConfig: EvolutionConfig | null
): Promise<boolean> {
  const msg: InboundMessage = {
    createdAt: parsed.data.messageTimestamp
      ? new Date(parsed.data.messageTimestamp * 1000).toISOString()
      : new Date().toISOString(),
    fromPhone: parsed.fromPhone,
    id: `evo-${parsed.id}`,
    messageType: inboundMessageType(parsed),
    text: parsed.text,
    ...(parsed.location ? { location: parsed.location } : {}),
    ...(parsed.imageRef ? { imageRef: parsed.imageRef } : {}),
    ...(parsed.interactiveId ? { interactiveId: parsed.interactiveId } : {}),
    ...(parsed.quotedMessageId
      ? { quotedMessageId: parsed.quotedMessageId }
      : {}),
  };

  if (evoConfig && isModuleEnabled(settings, "whatsapp-bot")) {
    const handled = await tryPontoForEvolution(
      prisma,
      log,
      ctx,
      parsed,
      msg,
      inboxEnabled,
      settings,
      evoConfig
    );
    if (handled) {
      // Dual-role (funcionário que também é cliente): o ponto engole
      // PARAR/STOP — a revogação de consentimento é legal e corre na
      // mesma (§E.9/G.7), senão os avisos continuavam autorizados.
      if (parsed.text && isStopText(parsed.text)) {
        await revokeConsentForStop(prisma, parsed.fromPhone, parsed.text, {
          channel: "evolution",
          externalId: msg.id,
        });
      }
      return false;
    }
  }

  if (settings.shopMode === "ponto_only") {
    // Mensagens que não foram reclamadas pelo ponto são de clientes: no
    // modo standalone não há bot nem registo de clientes. STOP ainda
    // revoga consentimento legado, sem resposta.
    await revokeConsentForStop(prisma, parsed.fromPhone, parsed.text, {
      channel: "evolution",
      externalId: msg.id,
    });
    return false;
  }
  if (inboxEnabled) {
    await recordInboundMessage(prisma, log, {
      at: new Date(msg.createdAt),
      channel: INBOX_CHANNEL_EVOLUTION,
      externalId: msg.id,
      phone: msg.fromPhone,
      text: parsed.text ?? `[${parsed.data.messageType ?? "mensagem"}]`,
    }).catch((err) => log.warn({ err }, "evolution: inbox record falhou"));
  }
  if (!botOpen) {
    // Modo só-inbox: nada de respostas — mas PARAR/STOP é legal e
    // revoga consentimento mesmo sem o módulo do bot.
    await revokeConsentForStop(prisma, parsed.fromPhone, parsed.text, {
      channel: "evolution",
      externalId: msg.id,
    });
    return false;
  }
  return processOne(
    prisma,
    ctx as BotReplyCtx,
    config as EvolutionConfig,
    msg,
    parsed,
    cap,
    log
  );
}

/** Recuperação de recibo/handoff numa reentrega: true/false é o resultado
 *  final; null significa que não há recuperação aceite/incerta pendente. */
async function recoverEvolutionReceiptIfPending(
  prisma: PrismaClient,
  ctx: BotReplyCtx,
  config: EvolutionConfig,
  msg: InboundMessage
): Promise<boolean | null> {
  let priorReceipt: {
    handoffPendingAt: Date | null;
    replyDoneAt: Date | null;
    replyStartedAt: Date | null;
  } | null;
  try {
    priorReceipt = await prisma.botInboundReceipt.findUnique({
      select: {
        handoffPendingAt: true,
        replyDoneAt: true,
        replyStartedAt: true,
      },
      where: {
        channel_externalId: {
          channel: ctx.ai?.channel ?? "evolution",
          externalId: msg.id,
        },
      },
    });
  } catch (err) {
    // Falha de leitura não é ausência de recibo: sem saber se há handoff ou
    // submissão por reparar, o envelope tem de ser reentregue em vez de
    // receber 200 e perder a recuperação.
    ctx.log.warn({ err }, "evolution-bot receipt recovery lookup failed");
    return true;
  }
  const pending = Boolean(
    priorReceipt &&
      (priorReceipt.handoffPendingAt != null ||
        (priorReceipt.replyStartedAt != null &&
          priorReceipt.replyDoneAt == null))
  );
  if (!pending) {
    return null;
  }
  const out = await handleInboundMessage(ctx, msg, {
    channelLabel: "WhatsApp",
    rateLimitPerHour: RATE_LIMIT_PER_HOUR,
    replyRoute: {
      account: evolutionReplyAccount(config),
      transport: "evolution",
    },
    // O estado do recibo suprime um novo envio; este callback é só a
    // garantia fail-closed se esse estado estiver corrompido.
    send: () => Promise.resolve(false),
  });
  return Boolean(out?.receiptIncomplete || out?.handoffIncomplete);
}

async function processOne(
  prisma: PrismaClient,
  ctx: BotReplyCtx,
  config: EvolutionConfig,
  msg: InboundMessage,
  parsed: ParsedInbound,
  cap: number,
  log: FastifyBaseLogger
): Promise<boolean> {
  // Não-texto escala ao staff sem resposta automática; número que não é
  // cliente igual — as duas regras são linha dura do plano anti-ban. O
  // matching é o mesmo do pipeline partilhado (dígitos normalizados +
  // sufixo só para remetente PT): clientes guardados como "912345678"
  // ou "+351912345678" têm de casar o JID internacional do remetente.
  const isText = parsed.text !== null && parsed.text.trim() !== "";
  const customers = isText
    ? await findCustomersByPhone(prisma, parsed.fromPhone)
    : [];
  if (!(isText && customers.length > 0)) {
    // Quota separada ("esc"): alertas de mídia/números sem cliente não
    // partilham o contador das respostas — duas mensagens de texto não
    // podem silenciar o alerta de uma foto a seguir.
    if (rateOk(parsed.fromPhone, STAFF_NOTIFY_LIMIT_PER_HOUR, "esc")) {
      await escalateToStaff(ctx, "WhatsApp", msg, null, null).catch((err) =>
        log.warn({ err }, "evolution-bot escalate failed")
      );
    }
    return false;
  }
  const recovery = await recoverEvolutionReceiptIfPending(
    prisma,
    ctx,
    config,
    msg
  );
  if (recovery !== null) {
    return recovery;
  }
  if (dailyCapExceeded(cap)) {
    if (!dayCapNotified) {
      dayCapNotified = true;
      log.warn({ cap }, "evolution-bot: teto diário de respostas atingido");
      await escalateToStaff(
        ctx,
        "WhatsApp (teto diário atingido)",
        msg,
        null,
        null
      ).catch((err) => log.warn({ err }, "evolution-bot cap notify failed"));
    }
    // PARAR/STOP é legal: a revogação corre mesmo acima do teto — só o
    // envio da confirmação fica suprimido (anti-ban).
    if (!(parsed.text && isStopText(parsed.text))) {
      return false;
    }
    const out = await handleInboundMessage(ctx, msg, {
      channelLabel: "WhatsApp",
      rateLimitPerHour: RATE_LIMIT_PER_HOUR,
      replyRoute: {
        account: evolutionReplyAccount(config),
        transport: "evolution",
      },
      send: () => Promise.resolve(true),
      silentSend: true,
    });
    return Boolean(out?.receiptIncomplete || out?.handoffIncomplete);
  }

  // Reserva o slot diário ANTES da resposta (inclui o atraso "a
  // escrever…") — contar só depois do envio deixava duas mensagens
  // segundos apartadas passarem as duas pelo último slot.
  dayCount += 1;
  const out = await handleInboundMessage(ctx, msg, {
    channelLabel: "WhatsApp",
    rateLimitPerHour: RATE_LIMIT_PER_HOUR,
    replyRoute: {
      account: evolutionReplyAccount(config),
      transport: "evolution",
    },
    send: makeSend(prisma, ctx, config, msg, log),
  });
  // Descartada pelo limite horário ou processada sem resposta ao
  // cliente (PARAR acima do teto, SIM/NÃO fora da janela) — a vaga
  // diária não foi realmente usada: devolve-a para um cliente abusivo
  // não esgotar o teto dos outros.
  if (out === null || out.reply.text.length === 0) {
    dayCount -= 1;
  } else if (out.preSendFailure === true) {
    // O envio nunca chegou ao transporte quando a gravação local falhou
    // antes da submissão: a reserva diária não foi usada e volta atrás.
    dayCount -= 1;
  }
  return Boolean(out?.receiptIncomplete || out?.handoffIncomplete);
}
