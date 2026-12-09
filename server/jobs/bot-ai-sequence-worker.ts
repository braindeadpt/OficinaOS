import { toSmsText } from "@shared/utils/gsm7.js";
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
  retryClaimedBotAiSequence,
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
  const sendWithId = async (text: string, allowedPause?: Date) =>
    sendConversationText(
      app.prisma,
      app.log,
      settings,
      sequence.channel,
      sequence.phone,
      sequence.lastMessageAt,
      sequence.channel === "sms" ? toSmsText(text) : text,
      `bot-ai-sequence:${sequence.id}:${sequence.generation}`,
      undefined,
      async (dispatch) => {
        // Hand the send to the transport under the same row lock as STOP.
        // The provider response can arrive after we release the lock.
        const { delivery } = await app.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT id FROM bot_ai_reply_sequences WHERE id = ${sequence.id} FOR UPDATE`;
          const fresh = await tx.botAiReplySequence.findUniqueOrThrow({
            where: { id: sequence.id },
          });
          const current = await tx.shopSettings.findUniqueOrThrow({
            where: { id: "default" },
          });
          const [conversation] = await tx.$queryRaw<
            { aiPausedAt: Date | null }[]
          >`SELECT "aiPausedAt" FROM inbox_conversations WHERE "conversationKey" = ${sequence.conversationKey} FOR SHARE`;
          if (
            fresh.claimToken !== sequence.claimToken ||
            fresh.generation !== sequence.generation ||
            fresh.status !== "PROCESSING" ||
            (conversation?.aiPausedAt &&
              conversation.aiPausedAt.getTime() !== allowedPause?.getTime()) ||
            !canReply(current, sequence.channel) ||
            (current.whatsappTransport !== settings.whatsappTransport &&
              sequence.channel !== "sms")
          ) {
            throw new Error("Deferred reply no longer authorized");
          }
          const delivery = dispatch();
          // Attach a handler before waiting for the transaction to commit.
          delivery.catch(() => undefined);
          return { delivery };
        });
        return delivery;
      }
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

function canReply(settings: WorkerSettings, channel: string): boolean {
  if (
    !settings.botAiEnabled ||
    settings.shopMode === "ponto_only" ||
    !settings.cloudApiUrl ||
    !settings.cloudShopTokenEncrypted
  ) {
    return false;
  }
  if (channel === "sms") {
    return settings.smsEnabled && isModuleEnabled(settings, "sms");
  }
  return (
    settings.whatsappEnabled &&
    isModuleEnabled(settings, "whatsapp-bot") &&
    (channel !== "evolution" || settings.whatsappTransport === "evolution") &&
    (settings.whatsappTransport !== "evolution" ||
      Boolean(
        settings.whatsappBotDisclaimerAt && !settings.whatsappBotSuspendedAt
      ))
  );
}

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
          enabled: canReply(settings, sequence.channel),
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

async function processSequence(
  app: FastifyInstance,
  sequence: ClaimedBotAiSequence
): Promise<void> {
  const settings = await getOrCreateShopSettings(app.prisma);
  const modules = Array.isArray(settings.cloudEntitlements)
    ? (settings.cloudEntitlements as string[])
    : [];
  const cloudToken = settings.cloudShopTokenEncrypted
    ? decryptSecret(settings.cloudShopTokenEncrypted)
    : null;

  await processClaimedBotAiSequence(
    botCtxForSequence(app, settings, sequence, modules, cloudToken),
    sequence,
    sequenceTransport(app, settings, sequence),
    async () => {
      if (
        !canReply(await getOrCreateShopSettings(app.prisma), sequence.channel)
      ) {
        throw new Error("Deferred AI call no longer authorized");
      }
    }
  );
}

/**
 * Worker da espera da IA: recolhe sequências vencidas na BD (1 s para a
 * espera configurada ficar próxima do valor real) e processa cada geração
 * uma única vez através do pipeline partilhado.
 */
export function startBotAiSequenceWorker(app: FastifyInstance): () => void {
  let ticking = false;
  let active = 0;
  const capacity = 4;
  const tick = async (): Promise<void> => {
    if (ticking || active >= capacity) {
      return;
    }
    ticking = true;
    try {
      for (let available = capacity - active; available > 0; available--) {
        const [sequence] = await claimDueBotAiSequences(
          app.prisma,
          new Date(),
          1
        );
        if (!sequence) {
          break;
        }
        active++;
        const heartbeat = setInterval(() => {
          app.prisma.botAiReplySequence
            .updateMany({
              where: {
                id: sequence.id,
                claimToken: sequence.claimToken,
                status: "PROCESSING",
              },
              data: { processingStartedAt: new Date() },
            })
            .catch((err) =>
              app.log.warn({ err }, "sequence lease renewal failed")
            );
        }, 30_000);
        processSequence(app, sequence)
          .catch(async (err) => {
            app.log.warn(
              { err, sequenceId: sequence.id },
              "sequence processing failed"
            );
            await retryClaimedBotAiSequence(app.prisma, sequence);
          })
          .catch((err) => app.log.warn({ err }, "sequence retry failed"))
          .finally(() => {
            clearInterval(heartbeat);
            active--;
          });
      }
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
