import type { Prisma } from "@generated/client";
import { toSmsText } from "@shared/utils/gsm7.js";
import type { FastifyInstance } from "fastify";
import { resolveShopTimezone } from "../../shared/timezones";
import { decryptSecret } from "../lib/crypto.js";
import { documentLocaleForCountry } from "../lib/document-locale.js";
import { getOrCreateShopSettings } from "../repositories/settings.repository.js";
import {
  botAiCloudPairingAccount,
  type ClaimedBotAiSequence,
  claimDueBotAiSequences,
  requeueInterruptedBotAiSequence,
} from "../services/bot-ai-sequences.js";
import {
  type BotReplyCtx,
  type InboundTransport,
  processClaimedBotAiSequence,
  retryClaimedBotAiSequence,
} from "../services/bot-intents.js";
import {
  evolutionConfigFor,
  evolutionReplyAccount,
} from "../services/evolution-bot.service.js";
import { smsCloudReplyAccount } from "../services/sms-cloud.service.js";
import { sendConversationText } from "../services/staff-inbox-tools.js";
import { isModuleEnabled } from "../utils/modules.js";

const INTERVAL_MS = 1000;

function channelLabel(channel: string): string {
  return channel === "sms" ? "SMS" : "WhatsApp";
}

async function markSequenceSubmission(
  tx: Prisma.TransactionClient,
  sequence: ClaimedBotAiSequence,
  primaryExternalId: string,
  auxiliaryExternalIds: string[],
  replyText: string,
  submissionMessageIds?: string[]
): Promise<number> {
  await tx.$executeRaw`SELECT "id" FROM "bot_ai_reply_sequences" WHERE "id" = ${sequence.id} FOR UPDATE`;
  const fresh = await tx.botAiReplySequence.findUnique({
    select: { claimToken: true, generation: true, status: true },
    where: { id: sequence.id },
  });
  if (
    !fresh ||
    fresh.claimToken !== sequence.claimToken ||
    fresh.generation !== sequence.generation ||
    fresh.status !== "PROCESSING"
  ) {
    return 0;
  }
  const submittedAt = new Date();
  for (const externalId of [primaryExternalId, ...auxiliaryExternalIds]) {
    const existing = await tx.botInboundReceipt.findUnique({
      select: { replySubmittedAt: true },
      where: {
        channel_externalId: { channel: sequence.channel, externalId },
      },
    });
    if (existing?.replySubmittedAt) {
      return 0;
    }
  }
  const updated = await tx.botInboundReceipt.updateMany({
    data: { replySubmittedAt: submittedAt, replyText },
    where: {
      channel: sequence.channel,
      externalId: primaryExternalId,
      replySubmittedAt: null,
    },
  });
  if (updated.count === 0) {
    return 0;
  }
  for (const externalId of auxiliaryExternalIds) {
    await tx.botInboundReceipt.upsert({
      create: {
        channel: sequence.channel,
        externalId,
        replySubmittedAt: submittedAt,
        replyText,
      },
      update: { replySubmittedAt: submittedAt, replyText },
      where: {
        channel_externalId: { channel: sequence.channel, externalId },
      },
    });
  }
  const coveredMessageIds =
    submissionMessageIds ?? sequence.messages.map((message) => message.id);
  await tx.botAiReplySequenceMessage.updateMany({
    data: {
      submissionRejectedAt: null,
      submittedExternalId: primaryExternalId,
      submittedGeneration: sequence.generation,
    },
    where: {
      id: { in: coveredMessageIds },
      sequenceId: sequence.id,
    },
  });
  return updated.count;
}

/** Transporte diferido — reutiliza o envio staff para herdar as regras
 *  anti-ban da Evolution, a janela de 24h da Meta e o fallback SMS. */
function sequenceTransport(
  app: FastifyInstance,
  settings: Awaited<ReturnType<typeof getOrCreateShopSettings>>,
  sequence: ClaimedBotAiSequence
): InboundTransport {
  const sendWithId = async (
    text: string,
    allowedPause?: Date,
    submissionExternalIds: string[] = [],
    submissionMessageIds?: string[]
  ) => {
    // O fallback Meta chama beforeSend uma segunda vez dentro da MESMA
    // tentativa de envio. A primeira marcação é suficiente; sem esta memória
    // local o fallback recusava-se a si próprio por idempotência.
    let submissionMarkedForThisSend = false;
    let submissionRejectedBeforeProvider = false;
    const primaryExternalId =
      submissionExternalIds[0] ??
      `bot-ai-sequence:${sequence.id}:${sequence.generation}`;
    const auxiliaryExternalIds = submissionExternalIds.slice(1);
    const outboundText = sequence.channel === "sms" ? toSmsText(text) : text;
    const sequenceStillAuthorized = async (
      requireOwnership = true
    ): Promise<boolean> => {
      // STOP/cancelamento remove a posse da sequência; esta leitura é usada
      // antes da presença e outra vez no beforeSend, sem marcar a fronteira
      // de submissão na primeira verificação.
      const [current, conversation] = await Promise.all([
        app.prisma.shopSettings.findUnique({ where: { id: "default" } }),
        app.prisma.inboxConversation.findUnique({
          select: { aiPausedAt: true },
          where: {
            conversationKey:
              sequence.inboxConversationKey ?? sequence.conversationKey,
          },
        }),
      ]).catch(() => [null, null] as const);
      const owned = requireOwnership
        ? await app.prisma.botAiReplySequence
            .findUnique({
              select: { claimToken: true, generation: true, status: true },
              where: { id: sequence.id },
            })
            .catch(() => null)
        : null;
      return Boolean(
        current &&
          (!requireOwnership ||
            (owned &&
              owned.claimToken === sequence.claimToken &&
              owned.generation === sequence.generation &&
              owned.status === "PROCESSING")) &&
          sequencePairingStillMatches(settings, current, sequence) &&
          evolutionPinnedAccountStillMatches(current, sequence) &&
          !(
            conversation?.aiPausedAt &&
            conversation.aiPausedAt.getTime() !== allowedPause?.getTime()
          ) &&
          canReply(current, sequence.channel, sequence.replyTransport) &&
          (sequence.channel === "sms" ||
            current.whatsappTransport === settings.whatsappTransport)
      );
    };
    const sendResult = await sendConversationText(
      app.prisma,
      app.log,
      settings,
      sequence.channel,
      sequence.phone,
      sequence.lastMessageAt,
      outboundText,
      primaryExternalId,
      undefined,
      async () => {
        // O atraso anti-ban da Evolution pode durar vários segundos; por
        // isso a autorização é relida mesmo no limite do envio ao provider.
        if (!(await sequenceStillAuthorized(submissionMarkedForThisSend))) {
          submissionRejectedBeforeProvider = !submissionMarkedForThisSend;
          return false;
        }
        if (submissionMarkedForThisSend) {
          // O fallback Meta chama o hook outra vez depois da primeira
          // submissão Cloud. Mesmo com a fronteira já marcada, um STOP ou
          // texto novo entretanto commitado invalida uma NOVA chamada ao
          // provider; a recusa não significa que a chamada anterior tenha
          // sido rejeitada.
          return true;
        }
        // Marca a fronteira preparação/submissão no mesmo lock que valida a
        // geração: o enqueue só decide transferir/consumir a reserva AT2
        // depois desta fronteira ficar linearizada. Uma falha antes daqui
        // pode repetir; depois daqui a entrega é incerta e não se duplica.
        const submitted = await app.prisma
          .$transaction((tx) =>
            markSequenceSubmission(
              tx,
              sequence,
              primaryExternalId,
              auxiliaryExternalIds,
              outboundText,
              submissionMessageIds
            )
          )
          .catch(() => 0);
        submissionMarkedForThisSend = submitted > 0;
        submissionRejectedBeforeProvider = !submissionMarkedForThisSend;
        return submissionMarkedForThisSend;
      },
      sequence.replyTransport
        ? {
            account: sequence.replyAccount ?? "",
            transport: sequence.replyTransport,
          }
        : undefined,
      sequenceStillAuthorized
    );
    return (submissionRejectedBeforeProvider ||
      sendResult.preSendFailure === true) &&
      !sendResult.success
      ? { ...sendResult, preSendFailure: true }
      : sendResult;
  };
  return {
    allowQuoteDecision: true,
    channelLabel: channelLabel(sequence.channel),
    plainText: sequence.channel === "sms",
    send: async (text) => (await sendWithId(text)).success,
    sendWithId,
  };
}

type WorkerSettings = Awaited<ReturnType<typeof getOrCreateShopSettings>>;

function aiPairingMatches(
  settings: WorkerSettings,
  sequence: ClaimedBotAiSequence
): boolean {
  return Boolean(
    sequence.aiCloudAccount &&
      settings.cloudApiUrl &&
      settings.cloudShopId &&
      botAiCloudPairingAccount(settings.cloudApiUrl, settings.cloudShopId) ===
        sequence.aiCloudAccount
  );
}

function compositionPairingMatches(
  settings: WorkerSettings,
  sequence: ClaimedBotAiSequence
): boolean {
  if (sequence.replyTransport !== "sms_cloud") {
    return true;
  }
  return Boolean(
    settings.cloudApiUrl &&
      settings.cloudShopId &&
      smsCloudReplyAccount(settings.cloudApiUrl, settings.cloudShopId) ===
        (sequence.replyAccount ?? "")
  );
}

function sequencePairingStillMatches(
  initial: WorkerSettings,
  current: WorkerSettings,
  sequence: ClaimedBotAiSequence
): boolean {
  return (
    aiPairingMatches(initial, sequence) &&
    aiPairingMatches(current, sequence) &&
    compositionPairingMatches(initial, sequence) &&
    compositionPairingMatches(current, sequence)
  );
}

function evolutionPinnedAccountStillMatches(
  settings: WorkerSettings,
  sequence: ClaimedBotAiSequence
): boolean {
  if (sequence.replyTransport !== "evolution") {
    return true;
  }
  const config = evolutionConfigFor(settings);
  return Boolean(
    config &&
      sequence.replyAccount &&
      evolutionReplyAccount(config) === sequence.replyAccount
  );
}

function canReply(
  settings: WorkerSettings,
  channel: string,
  replyTransport: string | null
): boolean {
  if (
    !settings.botAiEnabled ||
    settings.shopMode === "ponto_only" ||
    !settings.cloudApiUrl ||
    !settings.cloudShopTokenEncrypted
  ) {
    return false;
  }
  if (channel === "sms") {
    if (replyTransport === "sms_cloud") {
      // O switch smsEnabled governa o gateway LAN; um device Cloud SMS
      // continua elegível pelo entitlement e pela validação da conta pinned.
      return isModuleEnabled(settings, "sms");
    }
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
          cloudShopId: settings.cloudShopId,
          avgRepairDaysAfterPart: settings.botAvgRepairDaysAfterPart,
          botInfoText: settings.botInfoText,
          channel: sequence.channel as "evolution" | "sms" | "whatsapp",
          enabled: canReply(
            settings,
            sequence.channel,
            sequence.replyTransport
          ),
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
      const owned = await app.prisma.botAiReplySequence.findUnique({
        select: { claimToken: true, generation: true, status: true },
        where: { id: sequence.id },
      });
      if (
        !owned ||
        owned.claimToken !== sequence.claimToken ||
        owned.generation !== sequence.generation ||
        owned.status !== "PROCESSING"
      ) {
        throw new Error("Deferred AI sequence no longer owned");
      }
      const current = await getOrCreateShopSettings(app.prisma);
      if (!sequencePairingStillMatches(settings, current, sequence)) {
        throw new Error("Deferred Cloud pairing changed");
      }
      if (!canReply(current, sequence.channel, sequence.replyTransport)) {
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
export function startBotAiSequenceWorker(
  app: FastifyInstance
): () => Promise<void> {
  let ticking = false;
  let active = 0;
  let stopping = false;
  const drainWaiters: (() => void)[] = [];
  const capacity = 4;
  const notifyDrained = (): void => {
    if (!(stopping && !ticking && active === 0)) {
      return;
    }
    for (const resolve of drainWaiters.splice(0)) {
      resolve();
    }
  };
  const tick = async (): Promise<void> => {
    if (stopping || ticking || active >= capacity) {
      return;
    }
    ticking = true;
    try {
      for (let available = capacity - active; available > 0; available--) {
        if (stopping) {
          break;
        }
        const [sequence] = await claimDueBotAiSequences(
          app.prisma,
          new Date(),
          1
        );
        if (!sequence) {
          break;
        }
        if (stopping) {
          // O shutdown pode ter começado enquanto o claim estava em voo:
          // devolve a geração a PENDING em vez de começar trabalho novo.
          await requeueInterruptedBotAiSequence(
            app.prisma,
            sequence.id,
            sequence.claimToken
          ).catch((err) =>
            app.log.warn({ err }, "sequence shutdown release failed")
          );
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
            notifyDrained();
          });
      }
    } catch (err) {
      app.log.warn({ err }, "bot ai sequence worker tick failed");
    } finally {
      ticking = false;
      notifyDrained();
    }
  };

  const handle = setInterval(tick, INTERVAL_MS);
  if (handle.unref) {
    handle.unref();
  }
  return async () => {
    stopping = true;
    clearInterval(handle);
    if (!ticking && active === 0) {
      return;
    }
    await new Promise<void>((resolve) => {
      drainWaiters.push(resolve);
    });
  };
}
