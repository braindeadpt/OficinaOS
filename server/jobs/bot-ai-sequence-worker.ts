import type { FastifyInstance } from "fastify";
import { resolveShopTimezone } from "../../shared/timezones";
import { decryptSecret } from "../lib/crypto.js";
import { documentLocaleForCountry } from "../lib/document-locale.js";
import { getOrCreateShopSettings } from "../repositories/settings.repository.js";
import {
  type ClaimedBotAiSequence,
  claimDueBotAiSequences,
} from "../services/bot-ai-sequences.js";
import {
  type BotReplyCtx,
  type InboundTransport,
  processClaimedBotAiSequence,
} from "../services/bot-intents.js";
import { sendConversationText } from "../services/staff-inbox-tools.js";
import { isModuleEnabled } from "../utils/modules.js";

const INTERVAL_MS = 1000;

function channelLabel(channel: string): string {
  return channel === "sms" ? "SMS" : "WhatsApp";
}

/** Transporte diferido — reutiliza o envio staff para herdar as regras
 *  anti-ban da Evolution, a janela de 24h da Meta e o fallback SMS. */
function sequenceTransport(
  app: FastifyInstance,
  settings: Awaited<ReturnType<typeof getOrCreateShopSettings>>,
  sequence: ClaimedBotAiSequence
): InboundTransport {
  const sendWithId = async (text: string) =>
    sendConversationText(
      app.prisma,
      app.log,
      settings,
      sequence.channel,
      sequence.phone,
      sequence.lastMessageAt,
      text,
      `bot-ai-sequence:${sequence.id}:${sequence.generation}`
    );
  return {
    allowQuoteDecision: true,
    channelLabel: channelLabel(sequence.channel),
    plainText: sequence.channel === "sms",
    send: async (text) => (await sendWithId(text)).success,
    sendWithId,
  };
}

type WorkerSettings = Awaited<ReturnType<typeof getOrCreateShopSettings>>;

function botCtxForSequence(
  app: FastifyInstance,
  settings: WorkerSettings,
  sequence: ClaimedBotAiSequence,
  modules: string[],
  cloudToken: string | null
): BotReplyCtx {
  const ai =
    settings.cloudApiUrl && cloudToken
      ? {
          apiUrl: settings.cloudApiUrl,
          avgRepairDaysAfterPart: settings.botAvgRepairDaysAfterPart,
          botInfoText: settings.botInfoText,
          channel: sequence.channel as "evolution" | "sms" | "whatsapp",
          enabled: settings.botAiEnabled,
          maxRepliesPerConv: settings.botAiMaxRepliesPerConv,
          module: sequence.channel === "sms" ? "sms" : "whatsapp-bot",
          modules,
          replyDebounceSeconds: settings.botAiReplyDebounceSeconds,
          token: cloudToken,
        }
      : undefined;
  return {
    ai,
    currency: settings.currency ?? "EUR",
    inbox: {
      channel: sequence.channel,
      enabled: isModuleEnabled(settings, "ai-inbox"),
    },
    locale: documentLocaleForCountry(settings.countryCode),
    log: app.log,
    notifyCtx: { prisma: app.prisma, wsBroadcast: app.wsBroadcast },
    portalApiUrl: settings.cloudApiUrl,
    portalEnabled: modules.includes("portal"),
    prisma: app.prisma,
    shopLabel:
      [settings.shopName, settings.phone].filter(Boolean).join(" · ") ||
      "a loja",
    timezone: resolveShopTimezone(settings),
  };
}

async function processDueSequences(
  app: FastifyInstance,
  due: ClaimedBotAiSequence[]
): Promise<void> {
  if (due.length === 0) {
    return;
  }
  const settings = await getOrCreateShopSettings(app.prisma);
  const modules = Array.isArray(settings.cloudEntitlements)
    ? (settings.cloudEntitlements as string[])
    : [];
  const cloudToken = settings.cloudShopTokenEncrypted
    ? decryptSecret(settings.cloudShopTokenEncrypted)
    : null;

  for (const sequence of due) {
    await processClaimedBotAiSequence(
      botCtxForSequence(app, settings, sequence, modules, cloudToken),
      sequence,
      sequenceTransport(app, settings, sequence)
    );
  }
}

/**
 * Worker da espera da IA: recolhe sequências vencidas na BD (1 s para a
 * espera configurada ficar próxima do valor real) e processa cada geração
 * uma única vez através do pipeline partilhado.
 */
export function startBotAiSequenceWorker(app: FastifyInstance): () => void {
  let ticking = false;
  const tick = async (): Promise<void> => {
    if (ticking) {
      return;
    }
    ticking = true;
    try {
      await processDueSequences(app, await claimDueBotAiSequences(app.prisma));
    } catch (err) {
      app.log.warn({ err }, "bot ai sequence worker tick failed");
    } finally {
      ticking = false;
    }
  };

  const handle = setInterval(tick, INTERVAL_MS);
  if (handle.unref) {
    handle.unref();
  }
  return () => {
    clearInterval(handle);
  };
}
