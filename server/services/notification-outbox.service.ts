import { randomUUID } from "node:crypto";
import { NotifyChannel, OutboxStatus } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import { resolveShopTimezone } from "../../shared/timezones";
import { AdvisoryLockKey, withAdvisoryLock } from "../lib/advisory-lock.js";
import { decryptSecret } from "../lib/crypto.js";
import { findCustomerByPhone } from "../repositories/customer.repository.js";
import {
  createOutboxEntry,
  findManyOutboxEntries,
  findNotificationTemplateUnique,
  findOutboxEntryById,
  markOutboxFailureReconciled,
  transitionOutboxEntry,
  updateOutboxEntry,
} from "../repositories/notification.repository.js";
import { findShopSettingsUnique } from "../repositories/settings.repository.js";
import type { DbClient } from "../repositories/types.js";
import { logger } from "../utils/logger.js";
import { isModuleEnabled } from "../utils/modules.js";
import {
  findConversationIdForOutboundFailure,
  INBOX_CHANNEL_EVOLUTION,
  INBOX_CHANNEL_SMS,
  INBOX_CHANNEL_WHATSAPP,
  INBOX_HANDLED_SYSTEM,
  type RecordedMessage,
  recordDeferredOutboundFailure,
  recordOutboundMessage,
  updateExistingOutboundFailure,
} from "./inbox.service.js";
import { formatTemplateVars, renderTemplate } from "./notification-renderer.js";
import { formatPhone } from "./notification-sender.js";
import { decryptSmsConfig, type SendResult, sendSms } from "./sms.service.js";
import {
  type CloudCredentials,
  isDefinitiveCloudError,
  sendSmsViaCloud,
} from "./sms-cloud.service.js";
import {
  resolveWhatsAppChannel,
  sendWhatsAppTemplateVia,
  sendWhatsAppText,
  type WhatsAppChannel,
} from "./whatsapp-channel.js";
import {
  approvedTemplateBodyOf,
  metaConditionalVars,
  orderedTemplateParams,
  syncWhatsAppTemplates,
  TEMPLATE_LANG,
  templateStatusOf,
} from "./whatsapp-templates.service.js";

/**
 * Events a staff member fires by hand for a specific customer — not
 * automated messaging. The signature link is the same action the staff
 * would take by copying it into the shop's own WhatsApp: the customer is
 * waiting for it, it is sent once per click and it expires with the
 * session. These still respect the channel toggles and provider config;
 * they skip only the opt-in consent flag, which exists to gate automated
 * notifications, not staff-initiated service messages.
 */
export const STAFF_INITIATED_TEMPLATES: ReadonlySet<string> = new Set([
  "signature_link",
]);

// Adiamento de entries cujo template Meta ainda não está APPROVED —
// re-tenta de meia em meia hora até a revisão resolver ou o deliverBy
// cortar (cancelIfExpired).
const TEMPLATE_DEFER_MS = 30 * 60 * 1000;

// Re-sync de estados Meta despoletado por entradas deferidas — no máximo
// uma vez por TEMPLATE_RESYNC_MIN_MS para não martelar a Graph a cada
// ciclo do poller.
const TEMPLATE_RESYNC_MIN_MS = 10 * 60 * 1000;
let lastTemplateResyncAt = 0;
const TRAILING_SLASHES_RE = /\/+$/;
const TEMPLATE_VAR_RE = /\{\{(\w+)\}\}/g;
const URLISH_VAR_RE = /url$/i;

function maybeResyncTemplates(prisma: DbClient): void {
  const now = Date.now();
  if (now - lastTemplateResyncAt < TEMPLATE_RESYNC_MIN_MS) {
    return;
  }
  lastTemplateResyncAt = now;
  // O expedite de entradas adiadas corre dentro do próprio sync — todas
  // as persistências de aprovação (incl. o botão manual) antecipam a fila.
  syncWhatsAppTemplates(prisma).catch((err) =>
    logger.warn({ err }, "outbox: template re-sync failed")
  );
}

/**
 * WhatsApp consent gate. Only customers who opted in may receive messages;
 * the shop's own phone is always allowed (test notifications, shop contact).
 * Returns null when the send must be skipped, with a human-readable reason.
 */
export async function assertWhatsAppConsent(
  prisma: DbClient,
  phone: string,
  shopPhone: string | null
): Promise<string | null> {
  if (shopPhone && phone.trim() === shopPhone.trim()) {
    return null; // shop's own number — test notifications and replies
  }
  const customer = await findCustomerByPhone(prisma, phone);
  if (!customer) {
    return "no customer record for this phone";
  }
  if (!customer.whatsappConsent) {
    return "customer has not granted WhatsApp consent";
  }
  return null;
}

interface OutboxEntry {
  channel: string;
  createdAt: Date;
  deliverBy: Date | null;
  error: string | null;
  failureCategory?: string | null;
  failureCode?: number | null;
  failureFbtraceId?: string | null;
  failureInboxChannel?: string | null;
  failureRetryable?: boolean | null;
  failureSubcode?: number | null;
  id: string;
  inboxFailureRecordedAt?: Date | null;
  inboxMessageId?: string | null;
  jobId: string | null;
  nextRetryAt: Date | null;
  recipientPhone: string;
  renderedBody: string;
  retryCount: number | null;
  status: OutboxStatus;
  templateName: string;
  templateParams: unknown;
}

interface TerminalFailureMetadata {
  failureCategory: string | null;
  failureCode: number | null;
  failureFbtraceId: string | null;
  failureInboxChannel: string;
  failureRetryable: boolean | null;
  failureSubcode: number | null;
}

interface WhatsAppFailureResult {
  metaError?: {
    category?: string;
    code?: number;
    fbtraceId?: string;
    retryable?: boolean;
    subcode?: number;
  };
}

const POLL_INTERVAL_MS = 5000;
const FAILURE_RECONCILE_BATCH_SIZE = 10;
const MAX_RETRIES = 3;
const BACKOFF_MS = [60_000, 300_000, 900_000];
// A status notification sent a day late is worse than none — stale
// entries are cancelled instead of delivered (e.g. after the channel
// was re-enabled following days of downtime).
const MAX_ENTRY_AGE_MS = 24 * 60 * 60 * 1000;
let intervalRef: ReturnType<typeof setInterval> | null = null;
let isProcessing = false;
let isReconcilingFailures = false;

function whatsappInboxChannel(channel: WhatsAppChannel): string {
  return channel.mode === "evolution"
    ? INBOX_CHANNEL_EVOLUTION
    : INBOX_CHANNEL_WHATSAPP;
}

function terminalFailureMetadata(
  channel: WhatsAppChannel,
  result: WhatsAppFailureResult
): TerminalFailureMetadata {
  const metaError = channel.mode === "evolution" ? undefined : result.metaError;
  return {
    failureCategory: metaError ? (metaError.category ?? "unknown") : null,
    failureCode: metaError?.code ?? null,
    failureFbtraceId: metaError?.fbtraceId ?? null,
    failureInboxChannel: whatsappInboxChannel(channel),
    failureRetryable: metaError?.retryable ?? null,
    failureSubcode: metaError?.subcode ?? null,
  };
}

export async function queueNotification(
  prisma: DbClient,
  data: {
    deliverBy?: Date;
    jobId?: string;
    /** Vars de {{if}} garantidas pela config — mesmas usadas no sync Meta. */
    metaKeep?: Record<string, boolean>;
    templateName: string;
    channel: "WHATSAPP" | "SMS";
    recipientPhone: string;
    templateVars: Record<string, string>;
    templateBody: string;
  }
): Promise<void> {
  const shopSettingsRow = await findShopSettingsUnique(prisma);
  const shopTz = resolveShopTimezone(shopSettingsRow);
  const renderedBody = renderTemplate(
    data.templateBody,
    data.templateVars,
    "en",
    shopTz
  );
  await createOutboxEntry(prisma, {
    channel: data.channel,
    deliverBy: data.deliverBy ?? null,
    job: data.jobId ? { connect: { id: data.jobId } } : undefined,
    recipientPhone: data.recipientPhone,
    renderedBody,
    status: OutboxStatus.QUEUED,
    templateName: data.templateName,
    // Meta exige template fora da janela de 24h — grava os params na
    // ordem dos {{var}} do corpo (a mesma ordem que o sync usa para
    // criar o template na conta da loja) E os valores por variável: se
    // o corpo for editado (reordenou {{vars}}) antes da entrega, o
    // processamento recalcula a ordem contra o corpo atual; `params`
    // fica para entradas cujo modelo foi renomeado — o remoto ainda
    // aprovado corresponde ao corpo antigo.
    templateParams:
      data.channel === "WHATSAPP"
        ? {
            // os valores posicionais seguem formatados como no corpo —
            // a Meta mostra-os tal qual, sem expansão de datas
            params: orderedTemplateParams(
              data.templateBody,
              formatTemplateVars(data.templateVars, "en", shopTz),
              data.metaKeep
            ),
            vars: data.templateVars,
          }
        : undefined,
  });
}

async function handleRetry(
  prisma: DbClient,
  entryId: string,
  currentRetries: number,
  errorMessage: string,
  terminalMetadata?: TerminalFailureMetadata,
  recordFailure?: (tx: DbClient) => Promise<RecordedMessage | null>,
  settlement?: {
    businessMessageId: string;
    conversationId: string | null;
  }
): Promise<void> {
  if (currentRetries < MAX_RETRIES) {
    const nextRetry = new Date(
      Date.now() + BACKOFF_MS[Math.min(currentRetries, BACKOFF_MS.length - 1)]
    );
    // Guarded on QUEUED — a concurrent cancel must not be resurrected.
    await transitionOutboxEntry(prisma, entryId, OutboxStatus.QUEUED, {
      error: errorMessage,
      nextRetryAt: nextRetry,
      retryCount: currentRetries + 1,
      status: OutboxStatus.QUEUED,
    });
    return;
  }

  const fail = (db: DbClient) =>
    transitionOutboxEntry(db, entryId, OutboxStatus.QUEUED, {
      ...terminalMetadata,
      error: errorMessage,
      nextRetryAt: null,
      status: OutboxStatus.FAILED,
    });
  if (!recordFailure) {
    await fail(prisma);
    return;
  }

  try {
    await prisma.$transaction(async (tx) => {
      // Win the guarded transition before creating a message. Both writes
      // commit together, so reconciliation cannot see a half-written failure.
      if ((await fail(tx)) === 0) {
        return;
      }
      const recorded = await recordFailure(tx);
      if (!recorded) {
        throw new AppError("INTERNAL_ERROR", { entryId });
      }
      await updateOutboxEntry(
        tx,
        { id: entryId },
        {
          inboxMessageId: recorded.messageId,
        }
      );
    });
  } catch (bundleErr) {
    // A gravação na inbox falhou — a recusa do provider é definitiva e a
    // entrada passa MESMO a FAILED aqui: nunca volta a QUEUED, nunca é
    // reenviada (#335). Com conversa congelada, fica marcada para a via de
    // liquidação adiada (backoff, máx. 24h) com o id de mensagem
    // pré-atribuído; sem conversa, não há liquidação possível.
    logger.warn(
      { err: bundleErr, entryId },
      "Outbox: gravação terminal na inbox falhou — entrada liquidada como FAILED sem reenvio"
    );
    const now = new Date();
    await transitionOutboxEntry(prisma, entryId, OutboxStatus.QUEUED, {
      ...terminalMetadata,
      error: errorMessage,
      ...(settlement?.conversationId
        ? {
            failureConversationId: settlement.conversationId,
            inboxMessageId: settlement.businessMessageId,
            inboxRecordNextAttemptAt: now,
            inboxRecordPendingAt: now,
          }
        : {}),
      nextRetryAt: null,
      status: OutboxStatus.FAILED,
    });
  }
}

async function markSent(prisma: DbClient, entryId: string): Promise<void> {
  try {
    // Guarded on QUEUED — if the entry was cancelled while the send
    // was in flight, CANCELLED wins over SENT.
    await transitionOutboxEntry(prisma, entryId, OutboxStatus.QUEUED, {
      error: null,
      failureCategory: null,
      failureCode: null,
      failureConversationId: null,
      failureFbtraceId: null,
      failureInboxChannel: null,
      failureRetryable: null,
      failureSubcode: null,
      inboxFailureRecordedAt: null,
      inboxMessageId: null,
      inboxRecordNextAttemptAt: null,
      inboxRecordPendingAt: null,
      sentAt: new Date(),
      status: OutboxStatus.SENT,
    });
  } catch (dbErr) {
    logger.error(
      { err: dbErr, entryId },
      "Outbox: failed to mark entry as SENT after successful send"
    );
  }
}

/**
 * Cancels an outbox entry that sat QUEUED past its useful life — a
 * status update sent days late is worse than none. Returns true when
 * the entry was cancelled (caller must skip sending).
 */
async function cancelIfExpired(
  prisma: DbClient,
  entry: OutboxEntry
): Promise<boolean> {
  // A payload with its own deadline (a signing link whose session expires
  // in minutes) dies at deliverBy — the generic 24h cutoff is far too late
  // for it, and a retry landing after expiry would send a dead link.
  if (entry.deliverBy && entry.deliverBy.getTime() <= Date.now()) {
    await transitionOutboxEntry(prisma, entry.id, OutboxStatus.QUEUED, {
      error: "Expired: delivery deadline passed",
      status: OutboxStatus.CANCELLED,
    });
    return true;
  }
  if (
    entry.createdAt &&
    Date.now() - entry.createdAt.getTime() > MAX_ENTRY_AGE_MS
  ) {
    await transitionOutboxEntry(prisma, entry.id, OutboxStatus.QUEUED, {
      error: "Expired: queued for more than 24h",
      status: OutboxStatus.CANCELLED,
    });
    return true;
  }
  return false;
}

/**
 * Cancels an outbox entry blocked by the consent gate, recording why.
 * Returns true when the entry was blocked (caller must skip sending).
 */
async function cancelIfConsentMissing(
  prisma: DbClient,
  entry: OutboxEntry,
  shopPhone: string | null
): Promise<boolean> {
  if (STAFF_INITIATED_TEMPLATES.has(entry.templateName)) {
    return false;
  }
  const consentError = await assertWhatsAppConsent(
    prisma,
    entry.recipientPhone,
    shopPhone
  );
  if (!consentError) {
    return false;
  }
  await transitionOutboxEntry(prisma, entry.id, OutboxStatus.QUEUED, {
    error: `Blocked: ${consentError}`,
    status: OutboxStatus.CANCELLED,
  });
  return true;
}

/**
 * Pro/cloud apenas: template registado como pendente/em revisão/
 * rejeitado → adiar sem gastar tentativas: enviar agora falharia na
 * Meta e a aprovação posterior não recupera mensagens já marcadas
 * FAILED. Sem registo (modelo novo ainda não submetido) adia na mesma
 * e o re-sync cria-o. O deliverBy limita a espera — adiar para lá do
 * prazo cancela já com o motivo visível no balcão em vez de morrer em
 * silêncio na fila.
 * No modo local (Meta direto, Pro) a app não consulta nem confia em
 * estado de templates — envia pelo nome e a Meta rejeita o que faltar
 * ou não estiver aprovado, como erro de envio normal (retry/FAILED).
 * Devolve true quando a entrada foi adiada/cancelada (nada mais a fazer).
 */
async function deferForTemplateStatus(
  prisma: DbClient,
  entry: OutboxEntry,
  settings: ShopSettingsRow | null
): Promise<boolean> {
  const st = templateStatusOf(settings, entry.templateName);
  if (st === "APPROVED") {
    return false;
  }
  const nextRetry = new Date(Date.now() + TEMPLATE_DEFER_MS);
  if (entry.deliverBy && nextRetry.getTime() >= entry.deliverBy.getTime()) {
    await transitionOutboxEntry(prisma, entry.id, OutboxStatus.QUEUED, {
      error: `Template ${entry.templateName}: ${st?.toLowerCase() ?? "unsynced"} — prazo de entrega esgotado`,
      nextRetryAt: null,
      status: OutboxStatus.CANCELLED,
    });
    return true;
  }
  await transitionOutboxEntry(prisma, entry.id, OutboxStatus.QUEUED, {
    error: `Template ${entry.templateName}: ${st?.toLowerCase() ?? "unsynced"}`,
    nextRetryAt: nextRetry,
    status: OutboxStatus.QUEUED,
  });
  // O estado guardado pode estar velho — a Meta aprova templates sem
  // avisar. Re-sincroniza em background (throttled) para desbloquear
  // a fila sem precisar de ação manual nas Definições.
  maybeResyncTemplates(prisma);
  return true;
}

/**
 * Params posicionais para a Meta. Reordena pelos {{var}} da versão
 * APROVADA quando há vars gravadas — a aprovação está ligada ao corpo
 * da primeira submissão (a Cloud nunca edita um modelo existente), por
 * isso uma edição local posterior não pode trocar a ordem posicional:
 * os params seguem o corpo que a Meta tem aprovado, não o corpo atual
 * da loja. Sem registo (entrada antiga/modo local) cai no corpo atual —
 * a loja é que gere o modelo à mão e vê-o nas definições.
 */
async function resolveMetaParams(
  prisma: DbClient,
  entry: OutboxEntry,
  channel: WhatsAppChannel,
  settings: ShopSettingsRow | null
): Promise<string[] | null> {
  const storedParams = entry.templateParams as
    | string[] // formato antigo — só posicional
    | { params?: string[]; vars?: Record<string, string> }
    | null;
  const metaParams: string[] | null = Array.isArray(storedParams)
    ? storedParams
    : (storedParams?.params ?? null);
  if (
    metaParams === null ||
    channel.mode === "evolution" ||
    Array.isArray(storedParams) ||
    !storedParams?.vars
  ) {
    return metaParams;
  }
  const tpl = await prisma.notificationTemplate.findFirst({
    select: { body: true },
    where: { channel: "WHATSAPP", name: entry.templateName },
  });
  const orderBody =
    (channel.mode === "cloud"
      ? approvedTemplateBodyOf(settings, entry.templateName)
      : null) ?? tpl?.body;
  if (!orderBody) {
    return metaParams;
  }
  // os params reordenados seguem a mesma formatação do corpo — sem ela,
  // uma edição do modelo antes da entrega mostrava datas ISO cruas na Meta
  return orderedTemplateParams(
    orderBody,
    formatTemplateVars(storedParams.vars, "en", resolveShopTimezone(settings)),
    metaConditionalVars(settings ?? {})
  );
}

async function processWhatsAppEntry(
  prisma: DbClient,
  entry: OutboxEntry,
  channel: WhatsAppChannel,
  countryCode: string,
  shopPhone: string | null,
  settings: ShopSettingsRow | null
): Promise<void> {
  if (await cancelIfExpired(prisma, entry)) {
    return;
  }
  // Consent is the law here: without it the entry is cancelled (not
  // retried) and the reason lands in the outbox error column.
  const blocked = await cancelIfConsentMissing(prisma, entry, shopPhone);
  if (blocked) {
    return;
  }
  // Meta: mensagens iniciadas pela loja saem sempre como template —
  // texto livre fora da janela de 24h é rejeitado. Evolution não tem
  // templates e SMS não passa por aqui; nesses casos o corpo renderizado
  // continua a ser o transporte.
  const metaParams = await resolveMetaParams(prisma, entry, channel, settings);
  // Pro/cloud apenas: template registado como pendente/em revisão/
  // rejeitado → adiar sem gastar tentativas: enviar agora falharia na
  // Meta e a aprovação posterior não recupera mensagens já marcadas
  // FAILED. Sem registo (modelo novo ainda não submetido) adia na mesma
  // e o re-sync cria-o. cancelIfExpired (deliverBy) limita a espera.
  // No modo local (Meta direto, Pro) a app não consulta nem confia em
  // estado de templates — envia pelo nome e a Meta rejeita o que faltar
  // ou não estiver aprovado, como erro de envio normal (retry/FAILED).
  if (channel.mode === "cloud" && metaParams !== null) {
    const deferred = await deferForTemplateStatus(prisma, entry, settings);
    if (deferred) {
      return;
    }
  }
  await sendWhatsAppAndSettle(
    prisma,
    entry,
    channel,
    metaParams,
    countryCode,
    settings
  );
}

/** Envia (template Meta ou texto livre) e acerta o estado do outbox. */
async function sendWhatsAppAndSettle(
  prisma: DbClient,
  entry: OutboxEntry,
  channel: WhatsAppChannel,
  metaParams: string[] | null,
  countryCode: string,
  settings: ShopSettingsRow | null
): Promise<void> {
  const retries = entry.retryCount ?? 0;
  const settlesInbox =
    retries >= MAX_RETRIES && isModuleEnabled(settings, "ai-inbox");
  let conversationId: string | null = null;
  if (settlesInbox) {
    // Congela a conversa antes do envio final para a liquidação adiada
    // nunca rederivar o destinatário do telefone/configuração atuais (#330).
    try {
      conversationId = await findConversationIdForOutboundFailure(
        prisma,
        whatsappInboxChannel(channel),
        entry.recipientPhone
      );
    } catch (err) {
      logger.warn(
        { err, entryId: entry.id },
        "Outbox: conversation lookup failed"
      );
      // Ainda não houve envio: adia sem gastar a última tentativa.
      await transitionOutboxEntry(prisma, entry.id, OutboxStatus.QUEUED, {
        error: "Inbox conversation lookup failed",
        nextRetryAt: new Date(Date.now() + BACKOFF_MS[MAX_RETRIES - 1]),
        status: OutboxStatus.QUEUED,
      });
      return;
    }
  }
  const result =
    channel.mode !== "evolution" && metaParams !== null
      ? await sendWhatsAppTemplateVia(
          prisma,
          channel,
          entry.recipientPhone,
          entry.templateName,
          TEMPLATE_LANG,
          metaParams,
          countryCode,
          settings
        )
      : await sendWhatsAppText(
          prisma,
          channel,
          entry.recipientPhone,
          entry.renderedBody,
          countryCode,
          settings
        );
  if (result.success) {
    await markSent(prisma, entry.id);
    await recordSystemSend(prisma, settings, {
      channel:
        channel.mode === "evolution"
          ? INBOX_CHANNEL_EVOLUTION
          : INBOX_CHANNEL_WHATSAPP,
      entry,
      ...(channel.mode !== "evolution" && result.messageId
        ? { waMessageId: result.messageId }
        : {}),
    });
    return;
  }
  try {
    const businessMessageId = randomUUID();
    await handleRetry(
      prisma,
      entry.id,
      retries,
      result.error ?? "Unknown error",
      terminalFailureMetadata(channel, result),
      settlesInbox
        ? (tx) =>
            recordSystemSendFailure(
              tx,
              channel,
              entry,
              result,
              businessMessageId
            )
        : undefined,
      settlesInbox ? { businessMessageId, conversationId } : undefined
    );
  } catch (retryDbErr) {
    logger.error(
      { err: retryDbErr, entryId: entry.id },
      "Outbox: failed to update retry state after failed send"
    );
  }
}

/** §G — notificações automáticas também entram na conversa da inbox
 * (handledBy SYSTEM): o staff vê o que a loja enviou ao cliente. */
async function recordSystemSend(
  prisma: DbClient,
  settings: ShopSettingsRow | null,
  input: { channel: string; entry: OutboxEntry; waMessageId?: string }
): Promise<void> {
  if (!isModuleEnabled(settings, "ai-inbox")) {
    return;
  }
  await recordOutboundMessage(prisma, logger, {
    channel: input.channel,
    deliveryStatus: "SENT",
    externalId: `outbox:${input.entry.id}`,
    handledBy: INBOX_HANDLED_SYSTEM,
    phone: input.entry.recipientPhone,
    text: input.entry.renderedBody,
    ...(input.waMessageId ? { waMessageId: input.waMessageId } : {}),
  }).catch((err) => logger.warn({ err }, "inbox: system send record falhou"));
}

/** O outbox só chega à conversa no fim das retries: falhas transitórias
 * continuam no painel operacional sem encher a conversa com duplicados.
 * A gravação terminal é atómica com a transição para FAILED — se uma das
 * escritas falhar, ambas revertem e a entrada pode ser liquidada novamente. */
function recordSystemSendFailure(
  prisma: DbClient,
  channel: WhatsAppChannel,
  entry: OutboxEntry,
  result: WhatsAppFailureResult,
  businessMessageId: string
): Promise<RecordedMessage | null> {
  const inboxChannel = whatsappInboxChannel(channel);
  return recordOutboundMessage(prisma, logger, {
    businessMessageId,
    channel: inboxChannel,
    deliveryStatus: "FAILED",
    externalId: `outbox:${entry.id}`,
    handledBy: INBOX_HANDLED_SYSTEM,
    inTransaction: true,
    phone: entry.recipientPhone,
    text: entry.renderedBody,
    ...(inboxChannel === INBOX_CHANNEL_WHATSAPP && result.metaError
      ? {
          waErrorCategory: result.metaError.category ?? "unknown",
          waErrorCode: result.metaError.code ?? null,
          waErrorFbtraceId: result.metaError.fbtraceId ?? null,
          waErrorRetryable: result.metaError.retryable ?? null,
          waErrorSubcode: result.metaError.subcode ?? null,
        }
      : {}),
  });
}

async function processSmsEntry(
  prisma: DbClient,
  entry: OutboxEntry,
  channels: SmsChannels,
  countryCode: string,
  shopPhone: string | null,
  settings: ShopSettingsRow | null
): Promise<void> {
  if (await cancelIfExpired(prisma, entry)) {
    return;
  }
  const blocked = await cancelIfConsentMissing(prisma, entry, shopPhone);
  if (blocked) {
    return;
  }
  // Pro: envia pela Cloud (device da loja ou pool) — o id do outbox é o
  // dedupeId para a Cloud não repetir um envio já aceite. O gateway LAN
  // (se configurado) é fallback SÓ em erro definitivo (sem device, sem
  // entitlement): erro de rede/5xx pode significar envio aceite cuja
  // confirmação se perdeu — cair para LAN duplicava o SMS, porque o
  // dedupeId só protege o caminho Cloud. Relatórios de entrega voltam
  // como REPORT na fila inbound.
  let result: SendResult | null = null;
  if (channels.cloud) {
    const jobCode = entry.jobId
      ? (
          await prisma.job.findUnique({
            select: { jobCode: true },
            where: { id: entry.jobId },
          })
        )?.jobCode
      : undefined;
    result = await sendSmsViaCloud(channels.cloud, {
      dedupeId: entry.id,
      jobCode,
      text: entry.renderedBody,
      to: formatPhone(entry.recipientPhone, countryCode),
    }).catch((err) => ({
      error: err instanceof Error ? err.message : "CLOUD_UNREACHABLE",
      success: false,
    }));
  }
  if (
    !result?.success &&
    channels.local &&
    (result === null || isDefinitiveCloudError(result.error))
  ) {
    result = await sendSms(
      channels.local,
      entry.recipientPhone,
      entry.renderedBody,
      countryCode
    );
  }
  result ??= { error: "SMS channel unavailable", success: false };
  if (result.success) {
    await markSent(prisma, entry.id);
    await recordSystemSend(prisma, settings, {
      channel: INBOX_CHANNEL_SMS,
      entry,
    });
    return;
  }
  try {
    await handleRetry(
      prisma,
      entry.id,
      entry.retryCount ?? 0,
      result.error ?? "Unknown error"
    );
  } catch (retryDbErr) {
    logger.error(
      { err: retryDbErr, entryId: entry.id },
      "Outbox: failed to update retry state after failed send"
    );
  }
}

interface SmsChannels {
  /** Credenciais cloud — só preenchidas com o entitlement "sms" ativo. */
  cloud: CloudCredentials | null;
  local: { password: string; url: string; user: string } | null;
}

interface ChannelConfigs {
  sms: SmsChannels | null;
  whatsapp: WhatsAppChannel | null;
}

async function processEntry(
  prisma: DbClient,
  entry: OutboxEntry,
  configs: ChannelConfigs,
  countryCode: string,
  shopPhone: string | null,
  shopSettings: ShopSettingsRow | null
): Promise<void> {
  try {
    if (entry.channel === "WHATSAPP" && configs.whatsapp) {
      await processWhatsAppEntry(
        prisma,
        entry,
        configs.whatsapp,
        countryCode,
        shopPhone,
        shopSettings
      );
    } else if (entry.channel === "SMS" && configs.sms) {
      await processSmsEntry(
        prisma,
        entry,
        configs.sms,
        countryCode,
        shopPhone,
        shopSettings
      );
    } else if (entry.channel === "WHATSAPP" || entry.channel === "SMS") {
      // Channel unavailable — not configured, or the Pro module was
      // revoked since the entry was queued (resolve/getSmsConfig
      // re-check the entitlement on every poll). Cancel now: leaving it
      // QUEUED would re-select it on every 5s poll and starve the
      // batch of 10.
      await transitionOutboxEntry(prisma, entry.id, OutboxStatus.QUEUED, {
        error: `Channel ${entry.channel} unavailable (not configured or module not entitled)`,
        status: OutboxStatus.CANCELLED,
      });
      return;
    } else {
      logger.warn(
        `Outbox: unexpected channel "${entry.channel}" for entry ${entry.id} — marking FAILED`
      );
      try {
        await transitionOutboxEntry(prisma, entry.id, OutboxStatus.QUEUED, {
          error: `Unsupported channel: ${entry.channel}`,
          status: OutboxStatus.FAILED,
        });
      } catch (dbErr) {
        logger.error(
          { err: dbErr, entryId: entry.id },
          "Outbox: failed to mark unsupported channel entry as FAILED"
        );
      }
    }
  } catch (err) {
    logger.warn({ err, entryId: entry.id }, "Outbox: failed to process entry");
    const msg = err instanceof Error ? err.message : String(err);
    try {
      await handleRetry(prisma, entry.id, entry.retryCount ?? 0, msg);
    } catch (retryErr) {
      logger.error(
        { err: retryErr, entryId: entry.id },
        "Outbox: failed to handle retry"
      );
    }
  }
}

async function reconcileFailedOutboxEntry(
  prisma: DbClient,
  entry: OutboxEntry
): Promise<void> {
  const inboxMessageId = entry.inboxMessageId;
  if (!inboxMessageId) {
    return;
  }
  try {
    await updateExistingOutboundFailure(prisma, {
      businessMessageId: inboxMessageId,
      waErrorCategory: entry.failureCategory,
      waErrorCode: entry.failureCode,
      waErrorFbtraceId: entry.failureFbtraceId,
      waErrorRetryable: entry.failureRetryable,
      waErrorSubcode: entry.failureSubcode,
    });
  } catch (err) {
    logger.warn(
      { err, entryId: entry.id },
      "outbox: failed to reconcile terminal failure in inbox"
    );
    return;
  }
  const marked = await markOutboxFailureReconciled(
    prisma,
    entry.id,
    inboxMessageId,
    new Date()
  ).catch((err) => {
    logger.warn(
      { err, entryId: entry.id },
      "outbox: failed to mark terminal failure as reconciled"
    );
    return 0;
  });
  if (marked === 0) {
    logger.warn(
      { entryId: entry.id },
      "outbox: terminal failure no longer failed while reconciling"
    );
  }
}

/** Reconcilia falhas terminais atualizando apenas a mensagem já existente
 * com o inboxMessageId registado. Nunca insere mensagens/conversas, não
 * escreve o texto da notificação e não procura o destinatário pelo telefone;
 * se a mensagem já não existir, a entrada fica tratada sem recriar nada.
 * Mensagens entretanto reenviadas com sucesso ficam SENT porque a atualização
 * as exclui explicitamente. */
export async function reconcileFailedOutboxEntries(
  prisma: DbClient
): Promise<void> {
  if (isReconcilingFailures) {
    return;
  }
  isReconcilingFailures = true;
  try {
    const settings = await findShopSettingsUnique(prisma);
    if (!isModuleEnabled(settings, "ai-inbox")) {
      return;
    }
    const entries = await findManyOutboxEntries(
      prisma,
      {
        channel: NotifyChannel.WHATSAPP,
        inboxFailureRecordedAt: null,
        inboxMessageId: { not: null },
        // Entradas com liquidação adiada pendente são da via dedicada —
        // o reconciliador só as vê depois de ela as libertar.
        inboxRecordPendingAt: null,
        status: OutboxStatus.FAILED,
      },
      { createdAt: "asc" },
      FAILURE_RECONCILE_BATCH_SIZE
    );
    for (const entry of entries) {
      await reconcileFailedOutboxEntry(prisma, entry);
    }
  } finally {
    isReconcilingFailures = false;
  }
}

// Via de liquidação adiada (#335): janela máxima de 24h após a recusa
// terminal; o backoff cresce com o tempo decorrido (5min, 10, 20, 40…
// até ao teto de 4h) sem precisar de contador de tentativas.
const PENDING_RECORD_WINDOW_MS = 24 * 60 * 60 * 1000;
const PENDING_RECORD_MIN_BACKOFF_MS = 5 * 60 * 1000;
const PENDING_RECORD_MAX_BACKOFF_MS = 4 * 60 * 60 * 1000;
const PENDING_RECORD_BATCH_SIZE = 10;
let isSettlingPendingRecords = false;

/** Liberta a entrada da via de liquidação: limpa os marcadores de pendência
 * e o reconciliador (estritamente update-only) trata do resto — se a
 * mensagem existir atualiza-a, se não existir marca a entrada como tratada
 * sem recriar nada. */
async function releasePendingInboxRecord(
  prisma: DbClient,
  entryId: string
): Promise<void> {
  await updateOutboxEntry(
    prisma,
    { id: entryId },
    { inboxRecordNextAttemptAt: null, inboxRecordPendingAt: null }
  );
}

async function settlePendingInboxRecord(
  prisma: DbClient,
  entry: {
    failureCategory: string | null;
    failureCode: number | null;
    failureConversationId: string | null;
    failureFbtraceId: string | null;
    failureInboxChannel: string | null;
    failureRetryable: boolean | null;
    failureSubcode: number | null;
    id: string;
    inboxMessageId: string | null;
    inboxRecordPendingAt: Date | null;
    renderedBody: string;
  }
): Promise<void> {
  const now = new Date();
  const pendingAt = entry.inboxRecordPendingAt;
  const conversationId = entry.failureConversationId;
  const messageId = entry.inboxMessageId;
  if (
    !(pendingAt && conversationId && messageId && entry.failureInboxChannel)
  ) {
    // Estado inconsistente — liberta para o reconciliador a tratar.
    await releasePendingInboxRecord(prisma, entry.id);
    return;
  }
  const elapsed = now.getTime() - pendingAt.getTime();
  if (elapsed >= PENDING_RECORD_WINDOW_MS) {
    // 24h decorridas — desiste: a entrada fica tratada sem recriar nada.
    await releasePendingInboxRecord(prisma, entry.id);
    logger.warn(
      { entryId: entry.id },
      "outbox: liquidação adiada desistiu após 24h"
    );
    return;
  }
  try {
    const result = await recordDeferredOutboundFailure(prisma, {
      at: pendingAt,
      businessMessageId: messageId,
      channel: entry.failureInboxChannel,
      conversationId,
      externalId: `outbox:${entry.id}`,
      text: entry.renderedBody,
      waErrorCategory: entry.failureCategory,
      waErrorCode: entry.failureCode,
      waErrorFbtraceId: entry.failureFbtraceId,
      waErrorRetryable: entry.failureRetryable,
      waErrorSubcode: entry.failureSubcode,
    });
    if (result === "missing-conversation") {
      // A conversa foi eliminada entretanto — nunca é recriada.
      await releasePendingInboxRecord(prisma, entry.id);
      return;
    }
    // inserted | already-recorded — a liquidação está garantida; o
    // reconciliador fecha a entrada (idempotente, update-only).
    await releasePendingInboxRecord(prisma, entry.id);
  } catch (err) {
    const backoff = Math.min(
      Math.max(elapsed, PENDING_RECORD_MIN_BACKOFF_MS),
      PENDING_RECORD_MAX_BACKOFF_MS
    );
    logger.warn(
      { err, entryId: entry.id },
      "outbox: liquidação adiada falhou — nova tentativa com backoff"
    );
    await updateOutboxEntry(
      prisma,
      { id: entry.id },
      { inboxRecordNextAttemptAt: new Date(now.getTime() + backoff) }
    ).catch((updateErr) =>
      logger.warn(
        { err: updateErr, entryId: entry.id },
        "outbox: falhou o agendamento da próxima liquidação"
      )
    );
  }
}

/** Liquida registos de falha terminal cuja escrita inicial na inbox falhou
 * (#335). Insere apenas em conversas que ainda existem (id congelado no
 * momento da falha), com o inboxMessageId/externalId pré-atribuídos, de
 * forma idempotente; desiste aos 24h ou quando a conversa desaparece. */
export async function settlePendingInboxRecords(
  prisma: DbClient
): Promise<void> {
  if (isSettlingPendingRecords) {
    return;
  }
  isSettlingPendingRecords = true;
  try {
    const settings = await findShopSettingsUnique(prisma);
    if (!isModuleEnabled(settings, "ai-inbox")) {
      return;
    }
    const entries = await findManyOutboxEntries(
      prisma,
      {
        channel: NotifyChannel.WHATSAPP,
        inboxRecordNextAttemptAt: { lte: new Date() },
        inboxRecordPendingAt: { not: null },
        status: OutboxStatus.FAILED,
      },
      { createdAt: "asc" },
      PENDING_RECORD_BATCH_SIZE
    );
    for (const entry of entries) {
      await settlePendingInboxRecord(prisma, entry);
    }
  } finally {
    isSettlingPendingRecords = false;
  }
}

export async function processOutbox(prisma: DbClient): Promise<void> {
  if (isProcessing) {
    return;
  }
  isProcessing = true;
  try {
    const lock = await withAdvisoryLock(
      prisma,
      AdvisoryLockKey.NOTIFICATION_OUTBOX,
      async () => {
        const pending = await findManyOutboxEntries(
          prisma,
          {
            status: OutboxStatus.QUEUED,
            OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: new Date() } }],
          },
          { createdAt: "asc" },
          10
        );

        if (pending.length === 0) {
          return;
        }

        const shopSettings = await findShopSettingsUnique(prisma);
        const configs: ChannelConfigs = {
          sms: getSmsConfig(shopSettings),
          whatsapp: shopSettings ? resolveWhatsAppChannel(shopSettings) : null,
        };
        // Sem canal disponível (não configurado OU sem entitlement) não há
        // early return: as entradas passam pelo processEntry e são
        // canceladas definitivamente — re-selecioná-las QUEUED a cada poll
        // mantinha-as vivas para sempre após uma revogação do módulo.
        const countryCode = shopSettings?.countryCode ?? "PT";

        for (const entry of pending) {
          await processEntry(
            prisma,
            entry,
            configs,
            countryCode,
            shopSettings?.phone ?? null,
            shopSettings
          );
        }
      }
    );
    if (!lock.acquired) {
      logger.debug(
        "Outbox poll skipped — another instance holds the advisory lock"
      );
    }
  } finally {
    isProcessing = false;
  }
}

export function startOutboxWorker(prisma: DbClient): () => void {
  intervalRef = setInterval(() => {
    processOutbox(prisma).catch((err) => {
      logger.error("Outbox worker error:", err);
    });
    reconcileFailedOutboxEntries(prisma).catch((err) => {
      logger.error({ err }, "Outbox failure reconciler error");
    });
    settlePendingInboxRecords(prisma).catch((err) => {
      logger.error({ err }, "Outbox pending inbox record settlement error");
    });
  }, POLL_INTERVAL_MS);
  if (intervalRef.unref) {
    intervalRef.unref();
  }
  return () => {
    if (intervalRef) {
      clearInterval(intervalRef);
      intervalRef = null;
    }
  };
}

type ShopSettingsRow = NonNullable<
  Awaited<ReturnType<typeof findShopSettingsUnique>>
>;

// Exportada para o scheduler do livro de ponto (lembretes de saída/
// pausa): resolve os mesmos canais SMS do outbox (Cloud primeiro,
// gateway LAN como fallback) sem duplicar a lógica de entitlement.
export function getSmsConfig(row: ShopSettingsRow | null): SmsChannels | null {
  // Decisão 2026-11-23: todo o SMS é Pro — ambos os transportes
  // (Cloud/pool e gateway LAN como fallback) exigem o módulo "sms" com
  // cache fresco. Sem ele resolvem null e os entries são cancelados.
  const smsModule = isModuleEnabled(row, "sms");
  const cloud =
    smsModule && row?.cloudApiUrl && row?.cloudShopTokenEncrypted
      ? {
          apiUrl: row.cloudApiUrl,
          token: decryptSecret(row.cloudShopTokenEncrypted),
        }
      : null;
  const local =
    smsModule && row?.smsEnabled
      ? decryptSmsConfig({
          gatewayPasswordEncrypted: row.smsGatewayPasswordEncrypted,
          gatewayUrl: row.smsGatewayUrl,
          gatewayUser: row.smsGatewayUser,
        })
      : null;
  if (!(cloud || local)) {
    return null;
  }
  return { cloud, local };
}

export async function getOutboxLogs(
  prisma: DbClient,
  limit = 50,
  templatePrefix?: string
): Promise<OutboxEntry[]> {
  const entries = await findManyOutboxEntries(
    prisma,
    templatePrefix ? { templateName: { startsWith: templatePrefix } } : {},
    { createdAt: "desc" },
    limit
  );
  return entries.map((e) => ({
    channel: e.channel,
    createdAt: e.createdAt,
    deliverBy: e.deliverBy,
    error: e.error,
    id: e.id,
    jobId: e.jobId,
    nextRetryAt: e.nextRetryAt,
    renderedBody: e.renderedBody,
    recipientPhone: e.recipientPhone,
    retryCount: e.retryCount,
    status: e.status,
    templateName: e.templateName,
    templateParams: e.templateParams,
  }));
}

export async function cancelOutboxEntry(prisma: DbClient, id: string) {
  const entry = await findOutboxEntryById(prisma, id);
  if (!entry) {
    throw new AppError("NOT_FOUND");
  }
  if (entry.status !== OutboxStatus.QUEUED) {
    throw new AppError("OUTBOX_NOT_QUEUED");
  }
  // Conditional transition — a worker may flip the entry between the
  // read above and this write; only cancel while still QUEUED.
  const count = await transitionOutboxEntry(prisma, id, OutboxStatus.QUEUED, {
    status: OutboxStatus.CANCELLED,
  });
  if (count === 0) {
    throw new AppError("OUTBOX_NOT_QUEUED");
  }
  return { id, status: OutboxStatus.CANCELLED };
}

export async function testNotification(prisma: DbClient, templateId: string) {
  const template = await findNotificationTemplateUnique(prisma, templateId);
  if (!template) {
    throw new AppError("TEMPLATE_NOT_FOUND");
  }
  if (template.channel !== "WHATSAPP" && template.channel !== "SMS") {
    throw new AppError("TEMPLATE_NOT_FOUND");
  }
  const shop = await findShopSettingsUnique(prisma);
  // Mensagens de teste são mensagens reais — mesmo gate Pro do envio
  // normal (WHATSAPP → "whatsapp-bot", SMS → "sms").
  const requiredModule =
    template.channel === "WHATSAPP" ? "whatsapp-bot" : "sms";
  if (!isModuleEnabled(shop, requiredModule)) {
    throw new AppError("CLOUD_MODULE_REQUIRED");
  }
  const phone = shop?.phone;
  if (!phone) {
    throw new AppError("NO_SHOP_PHONE");
  }
  const templateVars: Record<string, string> = {
    customerName: "Test",
    jobCode: "TEST-001",
    shopName: shop?.shopName ?? "OficinaOS",
  };
  // O modelo aprovado na Meta inclui os links {{if}} configurados — um
  // parâmetro vazio é rejeitado, por isso cada var do corpo precisa de
  // um valor (reais os links configurados, placeholder o resto).
  if (shop?.trackingBaseUrl) {
    templateVars.trackingUrl = `${shop.trackingBaseUrl.replace(
      TRAILING_SLASHES_RE,
      ""
    )}/tracking/TEST-001`;
  }
  if (shop?.reviewUrl) {
    templateVars.reviewUrl = shop.reviewUrl;
  }
  for (const m of template.body.matchAll(TEMPLATE_VAR_RE)) {
    const name = m[1];
    if (name === "if" || name === "else" || name === "endif") {
      continue;
    }
    templateVars[name] ??= URLISH_VAR_RE.test(name)
      ? "https://oficinaos.app"
      : "demo";
  }
  await queueNotification(prisma, {
    channel: template.channel,
    metaKeep: metaConditionalVars(shop ?? {}),
    recipientPhone: phone,
    templateBody: template.body,
    templateName: template.name,
    templateVars,
  });
}
