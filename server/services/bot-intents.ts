import { createHash } from "node:crypto";
import type { PrismaClient } from "@generated/client";
import { AuditAction, Role } from "@generated/client";
import { effectiveDialCode } from "@shared/constants/countries.js";
import { ACTIVE_STATUSES } from "@shared/constants/job-statuses.js";
import type { FastifyBaseLogger } from "fastify";
import {
  createManyAndReturnInAppNotifications,
  findManyUsers,
} from "../repositories/notification.repository.js";
import type { DbClient } from "../repositories/types.js";
import { askBotAi, type BotAiRulesContext, probeBotRules } from "./bot-ai.js";
import {
  type BotAiReplyRoute,
  botAiCloudPairingAccount,
  type ClaimedBotAiSequence,
  cancelBotAiSequenceInTransaction,
  completeUncertainBotAiSequence,
  enqueueBotAiSequenceMessage,
  exhaustBotAiSequenceGeneration,
  finishBotAiSequenceSuccess,
  readCancellationVersion,
  requeueBotAiSequence,
  requeueBotAiSequenceAwaitingHandoff,
  requeueInterruptedBotAiSequence,
} from "./bot-ai-sequences.js";
import type { BotToolCtx } from "./bot-tools.js";
import {
  CUSTOMER_JOB_VIEW_SELECT,
  type CustomerJobViewRow,
  formatCustomerViewAmount,
  vistaCliente,
} from "./customer-job-view.js";
import {
  escalateConversation,
  getConversationHistory,
  INBOX_HANDLED_BOT,
  INBOX_HANDLED_SYSTEM,
  recordInboundMessage,
  recordOutboundMessage,
  redactHistoryLinks,
} from "./inbox.service.js";
import {
  buildHandoffSummary,
  claimAiReplySlot,
  DEFAULT_AI_MAX_REPLIES_PER_CONV,
  detectReplyLang,
  limitReachedMessage,
  quoteDecisionNote,
  rollbackFailedLimitHandoff,
  tryTriggerLimitHandoff,
} from "./inbox-ai-control.js";
import type { NotifyContext } from "./job.service.js";
import { respondToQuote } from "./job-quote.service.js";
import { tryHandlePontoStaff } from "./ponto/handler.js";
import { rateOk } from "./rate-limit.js";

/**
 * Transporte do bot de clientes — WP0.4 (enforcement). A lógica de
 * regras (estado, orçamento SIM/NÃO, códigos REP) vive TODA na Cloud:
 * aqui monta-se o contexto (clientes/jobs do remetente), chama-se
 * /ai/bot-reply e executam-se as ações devolvidas (consentimento,
 * decisão de orçamento) com validação local — a Cloud não toca na BD
 * da loja. Cloud em baixo → escala para staff ("a loja responde-te já"),
 * tradeoff aceite pelo dono: sem enforcement uma app alterada tinha o
 * bot de graça.
 *
 * Exceção deliberada: PARAR/STOP exatos revogam o consentimento
 * localmente ANTES de qualquer chamada — obrigação legal que tem de
 * valer mesmo com a Cloud em baixo. É plumbing legal, não lógica do bot.
 */
const STOP_WORDS = new Set(["parar", "stop"]);

/** Opt-out transversal — true para PARAR/STOP exatos (case-insensitive). */
export function isStopText(text: string): boolean {
  return STOP_WORDS.has(text.trim().toLowerCase());
}
const INTL_PREFIX_RE = /^00/;
const DIGITS_RE = /\D/g;
const WA_BOLD_RE = /\*/g;
const WHITESPACE_RE = /\s+/;
export interface InboundMessage {
  createdAt: string;
  fromPhone: string;
  id: string;
  /** Facto de ter chegado uma imagem — usado pelo livro de ponto só como
   *  prova temporal. Nunca é descarregada nem persistida como ficheiro/URL. */
  imageRef?: {
    mimetype?: string | null;
  };
  /** Id de botão interativo respondido (Meta button_reply/list_reply ou
   *  Evolution buttonsResponse/listResponse). */
  interactiveId?: string | null;
  /** Localização partilhada — módulo ponto (payload WhatsApp oficial ou
   *  locationMessage da Evolution). Coordenadas WGS84. */
  location?: { accuracy?: number; lat: number; lng: number };
  messageType: string;
  /** Id da mensagem citada (reply-quote do WhatsApp): stanzaId da
   *  Evolution ou context.id da Meta quando a fila cloud o expõe —
   *  o livro de ponto correlaciona a resposta ao lembrete de saída
   *  com a pergunta enviada. */
  quotedMessageId?: string;
  /** Hora de ENVIO segundo o canal (sentAt da Meta na fila oficial) —
   *  o livro de ponto mede a validade do código e a frescura do
   *  registo a partir daqui; ausente → createdAt (hora de receção). */
  sentAt?: string;
  /** Recibos auxiliares de submissão que têm de ser marcados atomicamente
   *  com o recibo principal antes de chamar o provider. Uso interno das
   *  sequências diferidas (não vem do canal). */
  submissionExternalIds?: string[];
  /** Linhas da sequência cobertas por esta submissão concreta; ausente fora
   *  das sequências diferidas. */
  submissionMessageIds?: string[];
  text: string | null;
  /** wamid da mensagem inbound na Meta — necessário para marcar como lida
   *  com indicador «a escrever…»; o `id` local da fila Cloud não serve. */
  waMessageId?: string;
}

export interface BotAiChannelConfig {
  apiUrl: string;
  avgRepairDaysAfterPart: number;
  botInfoText: string | null;
  channel: "evolution" | "sms" | "whatsapp";
  /** Id estável da loja na pairing Cloud usada para classificar o inbound. */
  cloudShopId?: string | null;
  /** settings.botAiEnabled — flag de rollout; off → só regras. */
  enabled: boolean;
  maxRepliesPerConv?: number;
  /** Módulo cujo entitlement é exigido p/ este canal ("sms", "whatsapp-bot"). */
  module: string;
  /** Módulos ativos conforme último sync de entitlements. */
  modules: string[];
  /** Espera (0–30 s) sem mensagens novas antes de uma resposta de IA. */
  replyDebounceSeconds?: number;
  /** Token da loja na Cloud (bearer do /ai/bot-reply). */
  token: string;
}

export interface BotReplyCtx {
  ai?: BotAiChannelConfig;
  currency: string;
  /** Caixa de entrada (§G): quando o módulo "ai-inbox" está ativo,
   *  inbound/outbound do bot gravam-se em BusinessMessage e a IA lê o
   *  histórico da conversa persistida. Canal da conversa: whatsapp |
   *  evolution | sms. */
  inbox?: { channel: string; enabled: boolean };
  /** Língua documental das respostas com dados da vistaCliente — derivada
   *  do país da loja na construção do contexto; omissa = pt (lojas PT). */
  locale?: string;
  log: FastifyBaseLogger;
  notifyCtx: NotifyContext | undefined;
  /** Modo só ponto: funcionários passam primeiro pelo handler do ponto;
   *  todo o resto fica sem resposta automática e sem registo de cliente. */
  pontoOnly?: boolean;
  /** Cloud API base para o link do portal na vistaCliente (null → sem link). */
  portalApiUrl?: string | null;
  /** true quando o módulo "portal" está ativo nos entitlements. */
  portalEnabled?: boolean;
  prisma: PrismaClient;
  shopLabel: string;
  /** IANA timezone da loja — datas apresentadas ao cliente (previsões,
   *  chegadas de peças) renderizam-se aqui, não no fuso do servidor. */
  timezone?: string;
}
interface BotReceiptState {
  handoffCompletedAt: Date | null;
  handoffPendingAt: Date | null;
  jobCode: string | null;
  jobId: string | null;
  replyDoneAt: Date | null;
  replyFailedAt: Date | null;
  replyStartedAt: Date | null;
  replySubmittedAt: Date | null;
  replyText: string | null;
  silentReply: boolean;
}

interface HandoffRetryState {
  completed: boolean;
  pending: boolean;
  replyFailed: boolean;
  suppressReply: boolean;
}

function botReceiptChannel(ctx: BotReplyCtx, t: InboundTransport): string {
  return ctx.inbox?.channel ?? ctx.ai?.channel ?? t.channelLabel.toLowerCase();
}

async function loadBotReceipt(
  ctx: BotReplyCtx,
  msg: InboundMessage,
  t: InboundTransport
): Promise<{ failed: boolean; receipt: BotReceiptState | null }> {
  try {
    const receipt = await ctx.prisma.botInboundReceipt.findUnique({
      select: {
        handoffCompletedAt: true,
        handoffPendingAt: true,
        jobCode: true,
        jobId: true,
        replyDoneAt: true,
        replyFailedAt: true,
        replyStartedAt: true,
        replySubmittedAt: true,
        replyText: true,
        silentReply: true,
      },
      where: {
        channel_externalId: {
          channel: botReceiptChannel(ctx, t),
          externalId: msg.id,
        },
      },
    });
    return { failed: false, receipt };
  } catch {
    return { failed: true, receipt: null };
  }
}

async function upsertBotReceipt(
  ctx: BotReplyCtx,
  msg: InboundMessage,
  t: InboundTransport,
  data: {
    handoffCompletedAt?: Date | null;
    handoffPendingAt?: Date | null;
    jobCode?: string | null;
    jobId?: string | null;
    replyDoneAt?: Date | null;
    replyFailedAt?: Date | null;
    replyStartedAt?: Date | null;
    replySubmittedAt?: Date | null;
    replyText?: string | null;
    silentReply?: boolean;
  }
): Promise<boolean> {
  const channel = botReceiptChannel(ctx, t);
  const restoreRejectedCoverage = Boolean(
    data.replyFailedAt instanceof Date &&
      data.replySubmittedAt === null &&
      msg.submissionMessageIds?.length
  );
  try {
    await ctx.prisma.$transaction(async (tx) => {
      if (restoreRejectedCoverage) {
        // O fecho terminal também bloqueia a linha da sequência. Serializar
        // aqui a rejeição definitiva impede que o esgotamento apague uma
        // mensagem enquanto a prova da rejeição está a ser gravada.
        const rows = await tx.botAiReplySequenceMessage.findMany({
          select: { sequenceId: true },
          where: { id: { in: msg.submissionMessageIds ?? [] } },
        });
        const sequenceIds = [
          ...new Set(rows.map((row) => row.sequenceId)),
        ].sort();
        for (const sequenceId of sequenceIds) {
          await tx.$executeRaw`SELECT "id" FROM "bot_ai_reply_sequences" WHERE "id" = ${sequenceId} FOR UPDATE`;
        }
      }
      await tx.botInboundReceipt.upsert({
        create: { channel, externalId: msg.id, ...data },
        update: data,
        where: { channel_externalId: { channel, externalId: msg.id } },
      });
      for (const externalId of msg.submissionExternalIds ?? []) {
        if (externalId === msg.id) {
          continue;
        }
        await tx.botInboundReceipt.upsert({
          create: { channel, externalId, ...data },
          update: data,
          where: { channel_externalId: { channel, externalId } },
        });
      }
      if (restoreRejectedCoverage) {
        // Rejeição confirmada e reposição da cobertura são uma só
        // transação: se esta escrita falhar, o recibo também não fica
        // persistido e a reentrega recomeça sem deixar mensagens órfãs.
        await tx.botAiReplySequenceMessage.updateMany({
          data: {
            submissionRejectedAt: new Date(),
            submittedExternalId: null,
            submittedGeneration: null,
          },
          where: {
            id: { in: msg.submissionMessageIds },
            submittedExternalId: msg.id,
          },
        });
      }
    });
    return true;
  } catch (err) {
    ctx.log.warn({ err }, `${t.channelLabel}: recibo inbound falhou`);
    return false;
  }
}

/** Notifica staff in-app e avisa o cliente que um humano responde. */
export async function escalateToStaff(
  ctx: BotReplyCtx,
  channelLabel: string,
  msg: InboundMessage,
  customerName: string | null,
  jobId: string | null
): Promise<boolean> {
  const staff = await findManyUsers(
    ctx.prisma,
    { isActive: true, role: { in: [Role.OWNER, Role.FRONT_DESK] } },
    { id: true }
  );
  if (staff.length === 0) {
    return false;
  }
  // O número acompanha sempre o nome — clientes homónimos e respostas
  // sem reparação associada (SIM/NÃO fora da janela) ficam seguiveis.
  // O gateway SMS já manda o «+» — normaliza para não duplicar.
  const phone = msg.fromPhone.startsWith("+")
    ? msg.fromPhone
    : `+${msg.fromPhone}`;
  const who = customerName ? `${customerName} (${phone})` : phone;
  const snippet = (msg.text ?? `[${msg.messageType}]`).slice(0, 200);
  const created = await createManyAndReturnInAppNotifications(
    ctx.prisma,
    staff.map((u) => ({
      jobId,
      message: `${channelLabel} de ${who}: "${snippet}"`,
      type: "whatsapp_inbound",
      userId: u.id,
    }))
  );
  const ids = new Set(staff.map((u) => u.id));
  for (const n of created) {
    try {
      ctx.notifyCtx?.wsBroadcast?.((c) => ids.has(c.userId), {
        notification: {
          createdAt: n.createdAt,
          id: n.id,
          job: jobId ? { id: jobId, jobCode: "" } : null,
          message: n.message,
          readAt: null,
          type: n.type,
        },
        type: "NOTIFICATION",
      });
    } catch (err) {
      // A notificação já está persistida — uma falha do websocket não
      // pode transformar uma escalada completa em duplicados no retry.
      ctx.log.warn({ err }, `${channelLabel}: broadcast da escalada falhou`);
    }
  }
  return created.length > 0;
}

type ActiveJob = CustomerJobViewRow & { id: string };

interface CustomerMatch {
  customers: { id: string; name: string }[];
  jobs: ActiveJob[];
}

/** Casa um telefone com clientes.
 *
 * Remetente com número nacional PT (9 dígitos) ou +351 casa pelo sufixo
 * — a loja pode ter o número guardado sem indicativo. Remetente com
 * outro indicativo só casa por número completo: os últimos 9 dígitos de
 * um +34 são iguais aos de um cliente PT e o bot daria a ficha dele a um
 * estranho (sec: a ficha leva histórico e dados da reparação).
 *
 * O sufixo de 9 dígitos só existe quando o envio da loja usa o
 * indicativo português — countryCode "PT" ou um valor legado/
 * desconhecido que formatPhone já trata como +351 (ex.: "DZ" das
 * primeiras instalações). Num país suportado com outro indicativo o
 * número nacional do cliente pode ter 9 dígitos sem ser português e um
 * remetente +351 com o mesmo sufixo herdava a ficha de um estranho.
 * Essas lojas casam só por número completo — fichas nacionais devem
 * guardar-se com indicativo.
 *
 * Partilhado pelo pipeline (findCustomerJobs) e pelo gate "só clientes"
 * do bot Evolution — as duas superfícies têm de casar da mesma forma.
 */
export async function findCustomersByPhone(
  prisma: DbClient,
  fromPhone: string
): Promise<{ id: string; name: string }[]> {
  const senderDigits = fromPhone
    .replace(DIGITS_RE, "")
    .replace(INTL_PREFIX_RE, "");
  const PT_CC = "351";
  const ptLike = (d: string) =>
    d.length === 9 || (d.startsWith(PT_CC) && d.length === 12);
  const isPtSender = ptLike(senderDigits);
  const shop = await prisma.shopSettings.findUnique({
    select: { countryCode: true },
    where: { id: "default" },
  });
  const shopUsesPtDialCode = effectiveDialCode(shop?.countryCode) === PT_CC;
  const last9 = senderDigits.slice(-9);
  const last4 = senderDigits.slice(-4);
  if ((isPtSender && last9.length < 9) || last4.length < 4) {
    return [];
  }
  // Pré-filtro pelos últimos 4 dígitos sem separadores: a ficha pode ter
  // «+351 912 345 678» ou «(912 345 678 )» — o casamento exato faz-se
  // abaixo sobre os dígitos.
  const candidates = await prisma.$queryRaw<
    { id: string; name: string; phone: string }[]
  >`
    SELECT id, name, phone FROM customers
    WHERE regexp_replace(phone, '[^0-9]', '', 'g') LIKE ${`%${last4}`}
  `;
  return candidates
    .filter((c) => {
      const cd = c.phone.replace(DIGITS_RE, "").replace(INTL_PREFIX_RE, "");
      if (cd === senderDigits) {
        return true;
      }
      // Sufixo só vale entre números PT quando a loja envia em +351 —
      // uma ficha estrangeira com os mesmos 9 dígitos finais não é o
      // mesmo cliente.
      return (
        isPtSender && shopUsesPtDialCode && ptLike(cd) && cd.slice(-9) === last9
      );
    })
    .map(({ id, name }) => ({ id, name }));
}

/** Casa o remetente com clientes e traz jobs ativos. */
async function findCustomerJobs(
  ctx: BotReplyCtx,
  fromPhone: string
): Promise<CustomerMatch> {
  const customers = await findCustomersByPhone(ctx.prisma, fromPhone);
  if (customers.length === 0) {
    return { customers: [], jobs: [] };
  }
  const jobs = (await ctx.prisma.job.findMany({
    where: {
      customerId: { in: customers.map((c) => c.id) },
      status: { in: ACTIVE_STATUSES },
    },
    orderBy: { updatedAt: "desc" },
    select: {
      ...CUSTOMER_JOB_VIEW_SELECT,
      id: true,
    },
  })) as unknown as ActiveJob[];
  return { customers, jobs };
}

interface CommittedQuoteDecision {
  botAiSequenceCancelVersion?: number;
  botAiSequenceGeneration?: number;
  customerName: string | null;
  decision: "approve" | "reject";
  jobCode: string;
  jobId: string;
  quoteAmount: number;
  quoteId: string;
}

function quoteDecisionConfirmationExternalId(quoteId: string): string {
  return `bot-ai-quote-decision:${quoteId}`;
}

function quoteDecisionAuditMetadata(raw: unknown): {
  botAiSequenceCancelVersion?: number;
  botAiSequenceGeneration?: number;
  botAiSequenceId?: string;
  decision: "approve" | "reject";
  inboundMessageId?: string;
  quoteId: string;
} | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const metadata = raw as {
    botAiSequenceCancelVersion?: unknown;
    botAiSequenceGeneration?: unknown;
    botAiSequenceId?: unknown;
    decision?: unknown;
    inboundMessageId?: unknown;
    quoteId?: unknown;
  };
  if (
    (metadata.decision === "approve" || metadata.decision === "reject") &&
    typeof metadata.quoteId === "string"
  ) {
    return {
      ...(typeof metadata.botAiSequenceCancelVersion === "number"
        ? { botAiSequenceCancelVersion: metadata.botAiSequenceCancelVersion }
        : {}),
      ...(typeof metadata.botAiSequenceGeneration === "number"
        ? { botAiSequenceGeneration: metadata.botAiSequenceGeneration }
        : {}),
      ...(typeof metadata.botAiSequenceId === "string"
        ? { botAiSequenceId: metadata.botAiSequenceId }
        : {}),
      decision: metadata.decision,
      ...(typeof metadata.inboundMessageId === "string"
        ? { inboundMessageId: metadata.inboundMessageId }
        : {}),
      quoteId: metadata.quoteId,
    };
  }
  return null;
}

/** Recupera uma decisão SIM/NÃO já commitada por ESTA mensagem. O retry
 *  não pode voltar a perguntar à Cloud — nessa altura o orçamento já não
 *  está SENT e a resposta recomposta diria erradamente que tinha sido
 *  substituído/respondido. A auditoria transacional é a fonte da verdade. */
async function findCommittedQuoteDecision(
  ctx: BotReplyCtx,
  msg: InboundMessage,
  sequence?: {
    cancelVersion: number;
    channel: string;
    generation: number;
    id: string;
  }
): Promise<CommittedQuoteDecision | null> {
  const customers = await findCustomersByPhone(ctx.prisma, msg.fromPhone);
  if (customers.length === 0) {
    return null;
  }
  const audit = await ctx.prisma.auditLog.findFirst({
    orderBy: { createdAt: "desc" },
    select: {
      job: { select: { id: true, jobCode: true } },
      metadata: true,
    },
    where: {
      action: AuditAction.QUOTE_RESPONDED,
      job: { customerId: { in: customers.map((c) => c.id) } },
      ...(sequence
        ? {
            OR: [
              { metadata: { path: ["inboundMessageId"], equals: msg.id } },
              {
                metadata: {
                  path: ["botAiSequenceId"],
                  equals: sequence.id,
                },
              },
            ],
          }
        : { metadata: { path: ["inboundMessageId"], equals: msg.id } }),
    },
  });
  const parsed = quoteDecisionAuditMetadata(audit?.metadata);
  if (!(audit?.job && parsed)) {
    return null;
  }
  // Uma confirmação adiada só pode ser recuperada pela mesma versão da
  // sequência que commitou a decisão. STOP/cancelamento incrementa essa
  // versão: uma reutilização posterior da linha nunca ressuscita uma
  // confirmação cancelada. A correspondência exata ao inbound sintético
  // continua válida para o retry da própria geração.
  if (
    sequence &&
    parsed.inboundMessageId !== msg.id &&
    (parsed.botAiSequenceId !== sequence.id ||
      parsed.botAiSequenceCancelVersion !== sequence.cancelVersion)
  ) {
    return null;
  }
  // A entrega da confirmação acompanha a decisão commitada, não a geração
  // que a calculou primeiro: se outra geração recuperar e submeter essa
  // confirmação, este recibo dedicado impede uma terceira repetição. Sem
  // submissão registada (ou depois de uma rejeição confirmada, que limpa a
  // marca) a recuperação continua obrigatória.
  if (sequence) {
    const confirmationReceipt = await ctx.prisma.botInboundReceipt.findUnique({
      select: { replySubmittedAt: true },
      where: {
        channel_externalId: {
          channel: sequence.channel,
          externalId: quoteDecisionConfirmationExternalId(parsed.quoteId),
        },
      },
    });
    if (confirmationReceipt?.replySubmittedAt) {
      return null;
    }
  }
  const quote = await ctx.prisma.jobQuote.findUnique({
    select: { amount: true },
    where: { id: parsed.quoteId },
  });
  if (!quote) {
    return null;
  }
  return {
    ...(parsed.botAiSequenceGeneration === undefined
      ? {}
      : { botAiSequenceGeneration: parsed.botAiSequenceGeneration }),
    customerName: customers[0]?.name ?? null,
    decision: parsed.decision,
    jobCode: audit.job.jobCode,
    jobId: audit.job.id,
    quoteAmount: quote.amount.toNumber(),
    quoteId: parsed.quoteId,
  };
}

function committedQuoteConfirmation(
  ctx: BotReplyCtx,
  decision: CommittedQuoteDecision
): string {
  const amount = formatCustomerViewAmount(
    {
      currency: ctx.currency,
      locale: ctx.locale,
      portalApiUrl: ctx.portalApiUrl ?? null,
      portalEnabled: ctx.portalEnabled ?? false,
      timezone: ctx.timezone,
    },
    decision.quoteAmount
  );
  return decision.decision === "approve"
    ? `Orçamento de ${amount} aceite ✅ Obrigado — a loja avança com a reparação ${decision.jobCode}.`
    : `Orçamento de ${amount} recusado. A loja entra em contacto contigo sobre ${decision.jobCode}.`;
}

export interface BotReply {
  customerName: string | null;
  escalate: boolean;
  jobCode?: string | null;
  jobId: string | null;
  text: string;
  via?: "ia" | "regra";
}

export interface InboundResult {
  /** Handoff local obrigatório ainda por completar — não é falha de
   *  transporte e não pode contar para o teto de tentativas de envio. */
  handoffIncomplete?: boolean;
  /** A gravação local falhou antes de qualquer tentativa de transporte —
   *  só este caso pode libertar reservas anti-ban ainda não usadas. */
  preSendFailure?: boolean;
  /** Leitura/escrita do recibo falhou — infraestrutura temporária, não
   *  falha do transporte nem mensagem envenenada. */
  receiptIncomplete?: boolean;
  reply: BotReply;
  sent: boolean;
  /** O transporte do cliente falhou — só este caso consome uma
   *  tentativa de envio nas filas com teto. */
  transportFailed?: boolean;
  /** O transporte não confirmou se o provider aceitou a mensagem. Não
   *  é uma rejeição confirmada: repetir automaticamente podia duplicar. */
  uncertainDelivery?: boolean;
  /** Texto exato recuperado da fronteira de submissão quando a resposta
   *  incerta já não pode ser recomposta. */
  uncertainReplyText?: string;
}

function serializeJobs(
  ctx: BotReplyCtx,
  jobs: ActiveJob[],
  includeQuoteIds: boolean
) {
  const viewCtx = {
    currency: ctx.currency,
    locale: ctx.locale,
    portalApiUrl: ctx.portalApiUrl ?? null,
    portalEnabled: ctx.portalEnabled ?? false,
    timezone: ctx.timezone,
  };
  return jobs.map((job) => {
    const view = vistaCliente(job, viewCtx);
    const quote = job.quotes[0];
    return {
      ...view,
      // `estado` vai traduzido para a língua documental da loja (o LLM
      // usa-o em respostas naturais), mas as regras determinísticas da
      // Cloud não podem depender de texto traduzido — o enum cru vai
      // sempre a par, como no formato legado. Clouds antigas ignoram-no
      // (zod descarta chaves desconhecidas).
      status: job.status,
      orcamento: view.orcamento
        ? {
            ...view.orcamento,
            status: quote?.status ?? null,
            // O id interno só atravessa quando o orçamento está por
            // responder E esta interação pode decidi-lo (fora da
            // janela de decisão nunca seria usado) — é a referência
            // estritamente necessária à ação SIM/NÃO que a Cloud
            // devolve para a app aplicar.
            id: includeQuoteIds && quote?.status === "SENT" ? quote.id : null,
          }
        : null,
    };
  });
}

function firstNameOf(name: string | null): string | null {
  const first = name?.trim().split(WHITESPACE_RE)[0];
  return first ? first : null;
}

/** Contexto de ferramentas do bot — partilhado pelo pipeline normal e
 *  pelo modo só-regras (em rulesOnly as ferramentas nunca correm, mas
 *  a ficha da loja vai no pedido da mesma forma). */
function buildToolCtx(
  ctx: BotReplyCtx,
  ai: BotAiChannelConfig,
  customers: { id: string }[]
): BotToolCtx {
  return {
    currency: ctx.currency,
    customerIds: customers.map((c) => c.id),
    locale: ctx.locale,
    log: ctx.log,
    portalApiUrl: ctx.portalApiUrl ?? null,
    portalEnabled: ctx.portalEnabled ?? false,
    prisma: ctx.prisma,
    timezone: ctx.timezone,
    shopCard: {
      botAvgRepairDaysAfterPart: ai.avgRepairDaysAfterPart,
      botInfoText: ai.botInfoText,
    },
  };
}

/** Contexto vistaCliente das regras da Cloud — UMA só construção para
 *  o pipeline normal e para o modo só-regras: a forma do payload é
 *  contrato fechado (snapshot nos testes). */
function rulesContextInput(
  ctx: BotReplyCtx,
  ai: BotAiChannelConfig,
  msg: InboundMessage,
  customerName: string | null,
  jobs: ActiveJob[],
  allowQuoteDecision: boolean | undefined
): BotAiRulesContext {
  return {
    aiEnabled: ai.enabled && ai.modules.includes(ai.module),
    allowQuoteDecision,
    currency: ctx.currency,
    customerFirstName: firstNameOf(customerName),
    jobs: serializeJobs(ctx, jobs, allowQuoteDecision !== false),
    locale: ctx.locale,
    messageCreatedAt: msg.sentAt ?? msg.createdAt,
    messageType: msg.messageType,
    shopLabel: ctx.shopLabel,
    timezone: ctx.timezone,
  };
}

/** Resolve a referência devolvida pela Cloud para o id local da
 *  reparação. Clouds novas devolvem `jobCode` (a referência pública
 *  REP-… que consta da vistaCliente); Clouds antigas devolviam o id
 *  interno — aceite só quando corresponde a um job do contexto. */
function resolveCloudJobId(
  res: NonNullable<Awaited<ReturnType<typeof askBotAi>>>,
  jobs: ActiveJob[]
): string | null {
  if (typeof res.jobCode === "string") {
    return jobs.find((j) => j.jobCode === res.jobCode)?.id ?? null;
  }
  if (res.jobCode === null) {
    return null;
  }
  if (typeof res.jobId === "string") {
    return (
      jobs.find((j) => j.id === res.jobId)?.id ??
      jobs.find((j) => j.jobCode === res.jobId)?.id ??
      null
    );
  }
  if (res.jobId === null) {
    return null;
  }
  // Cloud antiga sem nenhum dos campos: a reparação só se pode assumir
  // quando há exatamente uma ativa — com 2+ seria adivinhação e o
  // staff ligava a mensagem à reparação errada (null → sem vínculo).
  return jobs.length === 1 ? (jobs[0]?.id ?? null) : null;
}

/** Executa a ação devolvida pelas regras da Cloud — a validação e os
 *  efeitos na BD da loja são locais; a composição dos textos fica na
 *  Cloud, a escolha aqui é plumbing. `quoteApplied` distingue a decisão
 *  efetivamente registada — o modo só-regras (AT2b) precisa de saber
 *  se há confirmação a enviar e nota a deixar à equipa. */
async function executeCloudAction(
  ctx: BotReplyCtx,
  res: NonNullable<Awaited<ReturnType<typeof askBotAi>>>,
  msg: InboundMessage,
  jobs: ActiveJob[],
  quoteDecisionsAllowed: boolean,
  customers: { id: string; name: string }[],
  replyText: string,
  sequenceAuthority?: {
    cancelVersion: number;
    claimToken: string;
    generation: number;
    sequenceId: string;
  }
): Promise<{ quoteApplied: boolean; quoteError: boolean; text: string }> {
  if (res.action?.kind === "stop_consent") {
    // Belt-and-braces: o caminho normal já revogou acima; idempotente.
    await applyStopConsent(ctx, customers);
    return { quoteApplied: false, quoteError: false, text: replyText };
  }
  if (res.action?.kind !== "quote_decision") {
    return { quoteApplied: false, quoteError: false, text: replyText };
  }
  const action = res.action;
  const failureText =
    res.actionFailureText ??
    "Esse orçamento já foi respondido ou substituído — a loja confirma contigo.";
  // Defesa em profundidade: a ação só é elegível se esta interação
  // puder decidir orçamentos e for exatamente o orçamento por responder
  // que constava do contexto enviado à Cloud. Uma Cloud comprometida/
  // bugada não arrasta a app a decidir outro orçamento; corridas
  // posteriores continuam fechadas pelo respondToQuote (estado SENT +
  // UPDATE condicional).
  const quotedInContext = jobs.find((j) => j.jobCode === action.jobCode)
    ?.quotes[0];
  // Um SIM/NÃO só pode ser resposta a um orçamento que já existia
  // QUANDO o cliente escreveu. Sem isto, um retry re-tentável (decisão
  // revertida por exceção) reconstruía o contexto minutos depois e,
  // se o orçamento original tivesse sido substituído/cancelado entretanto,
  // aplicava a resposta a outro orçamento que o cliente nunca viu quando
  // respondeu. Quando o sentAt falta (dados legados) não se prova deriva
  // — mantém-se o comportamento anterior em vez de recusar em falso.
  const sentAfterReply =
    quotedInContext?.sentAt &&
    new Date(quotedInContext.sentAt).getTime() >
      new Date(msg.sentAt ?? msg.createdAt).getTime();
  if (
    !quoteDecisionsAllowed ||
    quotedInContext?.id !== action.quoteId ||
    quotedInContext.status !== "SENT" ||
    sentAfterReply
  ) {
    return { quoteApplied: false, quoteError: false, text: failureText };
  }
  let applied = false;
  try {
    // Uma mensagem inbound decide NO MÁXIMO um orçamento, sempre o mesmo.
    // Se a confirmação falhar depois da decisão commitada, as filas
    // SMS/Meta re-tentam a mesma mensagem — e sem esta vinculação o retry
    // reconstruía os trabalhos atuais e podia aplicar o mesmo SIM/NÃO a
    // OUTRO orçamento por responder (cobrança sem consentimento). A
    // auditoria é transacional com a decisão, logo a sua existência com
    // este inboundMessageId prova que ESTA mensagem já decidiu: qualquer
    // nova proposta dela é duplicado e recusa-se como terminal.
    const alreadyDecided = await ctx.prisma.auditLog.findFirst({
      where: {
        action: AuditAction.QUOTE_RESPONDED,
        // TODOS os trabalhos do cliente, não só os ativos: se o trabalho
        // original sair da lista ativa (cancelado/entregue) entre a
        // decisão e o retry, a auditoria continua visível a esta verificação
        // — caso contrário o duplicado passava e decidia outro orçamento.
        job: { customerId: { in: customers.map((c) => c.id) } },
        metadata: { path: ["inboundMessageId"], equals: msg.id },
      },
      select: { id: true },
    });
    if (alreadyDecided) {
      return { quoteApplied: false, quoteError: false, text: failureText };
    }
    const result = await respondToQuote(
      ctx.prisma,
      {
        code: action.jobCode,
        decision: action.decision,
        inboundMessageId: msg.id,
        phone4: msg.fromPhone.slice(-4),
        quoteId: action.quoteId,
        // Bot already proved the customer via inbound WhatsApp/SMS —
        // consume the stored token without requiring the deep-link secret.
        trustStoredRespondToken: true,
        ...(sequenceAuthority ? { sequenceAuthority } : {}),
      },
      ctx.notifyCtx ?? { prisma: ctx.prisma }
    );
    if (result.sequenceAuthorityLost) {
      return { quoteApplied: false, quoteError: true, text: failureText };
    }
    // Recusas vêm como resultado, não exceção: SUPERSEDED /
    // ALREADY_RESPONDED / PHONE_MISMATCH — confirmar o sucesso
    // nesses casos mentia ao cliente sobre uma decisão que ficou
    // por aplicar.
    applied = !result.error && result.jobExists;
  } catch (err) {
    // Exceção de infraestrutura (BD, rede interna) NÃO é uma recusa de
    // negócio: com a decisão+auditoria transacionais nada ficou aplicado
    // e um retry repara tudo — o modo pausado distingue-a para a reportar
    // como resultado re-tentável em vez do silêncio terminal das recusas.
    ctx.log.warn({ err }, "bot: respondToQuote falhou com exceção");
    return { quoteApplied: false, quoteError: true, text: failureText };
  }
  if (applied) {
    return {
      quoteApplied: true,
      quoteError: false,
      text: res.actionSuccessText ?? replyText,
    };
  }
  // Orçamento já respondido/substituído entretanto — a Cloud compôs
  // o texto para esse caso.
  return { quoteApplied: false, quoteError: false, text: failureText };
}

/**
 * Gera a resposta para uma mensagem inbound — transporte puro: monta o
 * contexto, chama a Cloud (regras + IA) e executa as ações devolvidas.
 */
export async function composeReply(
  ctx: BotReplyCtx,
  msg: InboundMessage,
  plainText = false,
  opts: {
    /** Mensagens anteriores da mesma sequência — entram como user messages
     *  antes da atual sem dependerem de a inbox estar ativa. */
    additionalUserMessages?: string[];
    beforeAiCall?: () => Promise<void>;
    allowQuoteDecision?: boolean;
    /** Mensagem inbound já gravada na inbox — a IA lê o histórico da
     *  conversa excluindo-a (o userText vai à parte, §G.4). */
    inboxRecord?: {
      conversationId: string;
      excludeMessageIds?: string[];
      messageId: string;
    };
    /** Chamado imediatamente antes de pedir a resposta à IA. */
    onAiStart?: () => void;
    /** Posse da sequência diferida — decisões de orçamento só commitam
     *  enquanto esta geração mantiver o lock/liderança. */
    sequenceAuthority?: {
      cancelVersion: number;
      claimToken: string;
      generation: number;
      sequenceId: string;
    };
  } = {}
): Promise<BotReply> {
  const { customers, jobs } = await findCustomerJobs(ctx, msg.fromPhone);
  const customerName = customers[0]?.name ?? null;
  const text = (msg.text ?? "").trim();

  // PARAR/STOP — opt-out transversal, revogado localmente SEMPRE, mesmo
  // com a Cloud em baixo (obrigação legal). A confirmação é fixa aqui
  // pelo mesmo motivo; a Cloud tem a mesma regra para outros caminhos.
  if (isStopText(text)) {
    await applyStopConsent(ctx, customers);
    return {
      customerName,
      escalate: false,
      jobId: null,
      text: `Recebido — deixas de receber mensagens automáticas desta loja. Para voltar a receber, fala connosco — ${ctx.shopLabel}.`,
      via: "regra",
    };
  }

  const ai = ctx.ai;
  const escalateFallback = (): BotReply => {
    const name = customerName?.trim();
    return {
      customerName,
      escalate: true,
      // Mesma regra do resolveCloudJobId: sem qualquer indicação da
      // Cloud, ligar o alerta a uma reparação só é seguro quando há
      // exatamente uma ativa — com 2+ seria adivinhação.
      jobCode: jobs.length === 1 ? (jobs[0]?.jobCode ?? null) : null,
      jobId: jobs.length === 1 ? (jobs[0]?.id ?? null) : null,
      text: name
        ? `Recebemos a tua mensagem, ${name} — a loja responde-te já.`
        : "Recebemos a tua mensagem — a loja responde-te já.",
      via: "regra",
    };
  };

  // Sem configuração de canal/Cloud não há bot — enforcement: as regras
  // vivem na Cloud, não há fallback local.
  if (!ai) {
    return escalateFallback();
  }

  const toolCtx = buildToolCtx(ctx, ai, customers);
  // §G.4 — com a inbox ativa, o contexto vem das últimas 6 mensagens
  // gravadas (a atual excluída: vai como userText à parte).
  const persistedHistory = opts.inboxRecord
    ? await getConversationHistory(
        ctx.prisma,
        opts.inboxRecord.conversationId,
        6,
        opts.inboxRecord.excludeMessageIds ?? opts.inboxRecord.messageId
      ).catch(() => undefined)
    : undefined;
  const sequenceHistory = (opts.additionalUserMessages ?? []).map(
    (content) => ({
      content: redactHistoryLinks(content),
      role: "user" as const,
    })
  );
  const history =
    persistedHistory || sequenceHistory.length > 0
      ? [...(persistedHistory ?? []), ...sequenceHistory]
      : undefined;

  // Mesmo com `ai.enabled` falso a Cloud recebe o texto para correr as
  // regras determinísticas; a autorização tem de ser revalidada antes de
  // qualquer pedido Cloud, não só quando a IA generativa está ligada.
  await opts.beforeAiCall?.();
  if (ai.enabled) {
    opts.onAiStart?.();
  }
  const res = await askBotAi(toolCtx, ai, {
    channel: ai.channel,
    context: rulesContextInput(
      ctx,
      ai,
      msg,
      customerName,
      jobs,
      opts.allowQuoteDecision
    ),
    history,
    phone: msg.fromPhone,
    userText: text,
  });

  // Cloud em baixo / resposta inválida → escala para staff (tradeoff
  // do enforcement — não há regras locais de reserva).
  if (!res) {
    return escalateFallback();
  }

  return replyFromCloudResult({
    allowQuoteDecision: opts.allowQuoteDecision,
    ctx,
    customerName,
    customers,
    jobs,
    msg,
    plainText,
    res,
    sequenceAuthority: opts.sequenceAuthority,
  });
}

/** Aplica a ação da Cloud e compõe o BotReply final — partilhado pelo
 *  pipeline normal e por uma regra classificada antes da espera da IA. */
async function replyFromCloudResult(args: {
  allowQuoteDecision?: boolean;
  ctx: BotReplyCtx;
  customerName: string | null;
  customers: { id: string; name: string }[];
  jobs: ActiveJob[];
  msg: InboundMessage;
  plainText: boolean;
  res: NonNullable<Awaited<ReturnType<typeof askBotAi>>>;
  sequenceAuthority?: {
    cancelVersion: number;
    claimToken: string;
    generation: number;
    sequenceId: string;
  };
}): Promise<BotReply> {
  const {
    allowQuoteDecision,
    ctx,
    customerName,
    customers,
    jobs,
    msg,
    plainText,
    res,
    sequenceAuthority,
  } = args;
  const executed = await executeCloudAction(
    ctx,
    res,
    msg,
    jobs,
    allowQuoteDecision !== false,
    customers,
    res.reply,
    sequenceAuthority
  );
  const replyText = plainText
    ? executed.text.replace(WA_BOLD_RE, "")
    : executed.text;
  const resolvedJobId = resolveCloudJobId(res, jobs);
  const resolvedJobCode =
    res.jobCode ??
    (resolvedJobId
      ? (jobs.find((j) => j.id === resolvedJobId)?.jobCode ?? null)
      : null);
  return {
    customerName,
    escalate: res.escalate,
    jobCode: resolvedJobCode,
    // null explícito da Cloud = reparação ambígua — ligar a mais
    // recente abria a reparação errada ao staff. undefined (Cloud
    // antiga sem o campo) → compat com o comportamento anterior.
    jobId: resolvedJobId,
    text: replyText,
    via: res.via,
  };
}

/** PARAR/STOP — desliga o consentimento em todos os clientes do número. */
async function applyStopConsent(
  ctx: BotReplyCtx,
  customers: { id: string }[]
): Promise<void> {
  for (const c of customers) {
    await ctx.prisma.customer.update({
      data: { whatsappConsent: false, whatsappConsentAt: null },
      where: { id: c.id },
    });
  }
}

/**
 * Revogação de consentimento fora do pipeline do bot — usada pelo
 * caminho §G.7 (inbox sem bot): um PARAR revoga sempre, mesmo quando o
 * módulo do canal está desligado e a mensagem só é gravada.
 */
export async function revokeConsentForPhone(
  prisma: DbClient,
  phone: string
): Promise<void> {
  const customers = await findCustomersByPhone(prisma, phone);
  for (const c of customers) {
    await prisma.customer.update({
      data: { whatsappConsent: false, whatsappConsentAt: null },
      where: { id: c.id },
    });
  }
}

/** Regista o inbound na caixa de entrada; com requireInboxPersist um
 *  registo falhado lança InboxPersistError (canal com fila não confirma
 *  a mensagem sem registo local — BUG #164 r8). */
async function recordInboundForChannel(
  ctx: BotReplyCtx,
  msg: InboundMessage,
  t: InboundTransport
): Promise<Awaited<ReturnType<typeof recordInboundMessage>>> {
  if (!ctx.inbox?.enabled) {
    return null;
  }
  const inboxRecord = await recordInboundMessage(ctx.prisma, ctx.log, {
    at: new Date(msg.createdAt),
    channel: ctx.inbox.channel,
    externalId: msg.id,
    phone: msg.fromPhone,
    text: msg.text ?? `[${msg.messageType}]`,
  }).catch((err) => {
    ctx.log.warn({ err }, `${t.channelLabel}: inbox record falhou`);
    return null;
  });
  if (!inboxRecord && t.requireInboxPersist) {
    throw new InboxPersistError(`${t.channelLabel}: inbox record falhou`);
  }
  return inboxRecord;
}

/**
 * Pipeline de entrada partilhado pelos três canais (§2.1 do plano):
 * rate-limit → composeReply (regras → IA) → envio → escalada.
 * `sent=false` deixa o canal decidir o retry (a cloud só recebe ack
 * depois de envio confirmado); null = flood descartada sem resposta.
 */
/** Sinal interno: o registo na caixa de entrada falhou num canal com
 *  fila — o consumidor não confirma a mensagem e tenta de novo. */
export class InboxPersistError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InboxPersistError";
  }
}

interface TransportMetaError {
  category?: string;
  code?: number;
  fbtraceId?: string;
  retryable?: boolean;
  subcode?: number;
}

export interface InboundTransport {
  /** Meta oficial fora da janela de 24h: SIM/NÃO não decide orçamentos. */
  allowQuoteDecision?: boolean;
  channelLabel: string;
  /** Chamado uma vez quando a IA vai começar a preparar a resposta —
   *  usado pelo WhatsApp oficial para o indicador «a escrever…». */
  onAiStart?: () => void;
  plainText?: boolean;
  /** Livro de ponto (Pro "ponto"): presente só nos canais que falam
   *  ponto — transport diz à Cloud por onde a marcação chegou e
   *  `interactive` envia mensagens interativas Meta (só oficial; a
   *  Evolution e o SMS não a suportam → o handler cai em texto). */
  ponto?: {
    interactive?: (interactive: Record<string, unknown>) => Promise<boolean>;
    transport: "sms" | "whatsapp_evolution" | "whatsapp_meta";
  };
  /** Evolution usa 10/h; oficial e SMS ficam no default de 20/h. */
  rateLimitPerHour?: number;
  /** Conta/transporte que recebeu esta mensagem — a resposta diferida fica
   *  presa a essa rota em vez de seguir uma mudança posterior de definições. */
  replyRoute?: BotAiReplyRoute;
  /** Filas (Cloud): se o registo inbox falhar, lança InboxPersistError
   *  em vez de seguir sem registo — sem ele a mensagem perder-se-ia. */
  requireInboxPersist?: boolean;
  send: (text: string) => Promise<boolean>;
  /** Como `send` mas devolve o id da mensagem quando o canal o expõe
   *  (key.id da Evolution, wamid da Meta) — o livro de ponto usa-o nas
   *  perguntas de seguimento para a citação da resposta apontar para a
   *  mensagem real a que o trabalhador respondeu. Ausente quando o
   *  canal não devolve ids (SMS, envio suprimido). */
  sendWithId?: (
    text: string,
    allowedPause?: Date,
    submissionExternalIds?: string[],
    submissionMessageIds?: string[]
  ) => Promise<{
    messageId?: string;
    metaError?: TransportMetaError;
    /** O envio foi recusado antes de qualquer submissão ao provider. */
    preSendFailure?: boolean;
    success: boolean;
    uncertain?: boolean;
  }>;
  /** Envio suprimido (mensagem >23 h Meta, bot suspenso): o pipeline
   *  corre mas nada sai — a inbox grava o inbound, não o "envio". */
  silentSend?: boolean;
}

/** Livro de ponto (Pro "ponto") — PRIMEIRO passo de qualquer mensagem:
 *  telefone de funcionário com pontoEnabled nunca chega ao bot de
 *  clientes, à IA nem à caixa de entrada (as mensagens de ponto não são
 *  conversa de cliente). O handler responde pelo mesmo transporte e
 *  devolve true mesmo quando a mensagem não gerou comando — um
 *  funcionário nunca "cai" no pipeline de clientes. Falha do módulo não
 *  pode engolir a mensagem — cai no pipeline normal (melhor um alerta
 *  ao staff do que perder um PARAR). */
async function tryHandlePonto(
  ctx: BotReplyCtx,
  msg: InboundMessage,
  t: InboundTransport
): Promise<boolean> {
  if (!t.ponto) {
    return false;
  }
  try {
    return await tryHandlePontoStaff(ctx, msg, t);
  } catch (err) {
    ctx.log.warn({ err }, `${t.channelLabel}: ponto handler falhou`);
    return false;
  }
}

/** O ponto reclamou a mensagem? Devolve a resposta "engolida" ou null
 *  para o pipeline normal seguir. Número dual-role (funcionário que
 *  também é cliente): o ponto engole PARAR/STOP como "comando
 *  desconhecido" e a revogação do composeReply nunca corria — os
 *  avisos automáticos continuavam autorizados. A revogação é
 *  transversal (§E.9): corre na mesma, idempotente com o
 *  applyStopConsent do pipeline normal. */
function stopCancellationRetryResult(): InboundResult {
  return {
    receiptIncomplete: true,
    reply: { customerName: null, escalate: false, jobId: null, text: "" },
    sent: false,
  };
}

async function pontoClaimedReply(
  ctx: BotReplyCtx,
  msg: InboundMessage,
  t: InboundTransport
): Promise<InboundResult | null> {
  if (!(await tryHandlePonto(ctx, msg, t))) {
    return null;
  }
  if (isStopText(msg.text ?? "")) {
    try {
      await revokeConsentAndCancelAiSequence(ctx, msg);
    } catch (err) {
      ctx.log.warn(
        { err },
        `${t.channelLabel}: revogação STOP no ponto falhou`
      );
      return stopCancellationRetryResult();
    }
  }
  return {
    reply: { customerName: null, escalate: false, jobId: null, text: "" },
    sent: true,
  };
}

export async function revokeConsentForStop(
  prisma: PrismaClient,
  phone: string,
  text: string | null | undefined,
  route?: { channel: string; externalId?: string }
): Promise<void> {
  if (!(text && isStopText(text))) {
    return;
  }
  await revokeConsentAndCancelAiSequenceForPhone(prisma, {
    channel: route?.channel ?? "whatsapp",
    externalId: route?.externalId,
    phone,
  });
}

async function applyConversationAiLimit(
  ctx: BotReplyCtx,
  msg: InboundMessage,
  out: BotReply,
  conversationId: string,
  currentCount: number,
  reserve?: (limit: number, now: Date) => Promise<boolean>
): Promise<{
  aiReplies: number;
  limitHandled: boolean;
  limitPausedAt?: Date;
}> {
  const limit = ctx.ai?.maxRepliesPerConv ?? DEFAULT_AI_MAX_REPLIES_PER_CONV;
  const now = new Date();
  let claimed: boolean;
  try {
    claimed = reserve
      ? await reserve(limit, now)
      : await claimAiReplySlot(ctx.prisma, conversationId, limit, now);
  } catch (err) {
    if (reserve) {
      throw err;
    }
    ctx.log.warn({ err }, "bot: claimAiReplySlot falhou (fail-closed)");
    out.text = "";
    out.escalate = true;
    return { aiReplies: currentCount, limitHandled: false };
  }
  if (claimed) {
    return { aiReplies: currentCount + 1, limitHandled: false };
  }
  const fresh = await ctx.prisma.inboxConversation
    .findUnique({
      select: { aiReplyCount: true },
      where: { id: conversationId },
    })
    .catch(() => null);
  const authoritativeCount = fresh?.aiReplyCount ?? currentCount;
  const summary = buildHandoffSummary({
    aiReplies: authoritativeCount,
    jobCode: out.jobCode ?? null,
    lastMessage: msg.text,
    reason: "ai_limit",
  });
  let triggered: boolean;
  try {
    triggered = await tryTriggerLimitHandoff(
      ctx.prisma,
      conversationId,
      limit,
      summary,
      now
    );
  } catch (err) {
    ctx.log.warn({ err }, "bot: tryTriggerLimitHandoff falhou");
    out.text = "";
    out.escalate = true;
    return { aiReplies: authoritativeCount, limitHandled: false };
  }
  if (triggered) {
    out.text = limitReachedMessage(detectReplyLang(msg.text, ctx.locale));
    out.escalate = true;
    return {
      aiReplies: authoritativeCount,
      limitHandled: true,
      limitPausedAt: now,
    };
  }
  out.text = "";
  out.escalate = false;
  return { aiReplies: authoritativeCount, limitHandled: false };
}

function botReplyExternalId(msg: InboundMessage, text: string): string {
  // Uma geração da sequência é por si só a chave idempotente: o texto pode
  // ser regenerado depois de um crash e a reentrega tem de bater na mesma
  // mensagem outbound. Mensagens imediatas mantêm o digest do texto.
  if (
    msg.id.startsWith("bot-ai-sequence:") ||
    msg.id.startsWith("bot-ai-quote-decision:")
  ) {
    return `bot-reply:${msg.id}`;
  }
  const digest = createHash("sha256").update(text).digest("hex").slice(0, 16);
  return `bot-reply:${msg.id}:${digest}`;
}

function waErrorFields(channel: string, metaError?: TransportMetaError) {
  if (channel !== "whatsapp" || !metaError) {
    return {};
  }
  return {
    waErrorCategory: metaError.category ?? "unknown",
    waErrorCode: metaError.code ?? null,
    waErrorFbtraceId: metaError.fbtraceId ?? null,
    waErrorRetryable: metaError.retryable ?? null,
    waErrorSubcode: metaError.subcode ?? null,
  };
}

async function sendAndRecordReply(
  ctx: BotReplyCtx,
  msg: InboundMessage,
  t: InboundTransport,
  text: string,
  handledBy: string = INBOX_HANDLED_BOT,
  allowedPause?: Date,
  conversationId?: string
): Promise<{ preSendFailure: boolean; sent: boolean; uncertain: boolean }> {
  if (text.length === 0) {
    return { preSendFailure: false, sent: true, uncertain: false };
  }
  const externalId = botReplyExternalId(msg, text);
  if (ctx.inbox?.enabled && !t.silentSend) {
    const alreadySent = await ctx.prisma.businessMessage
      .findFirst({
        select: { id: true },
        where: {
          channel: ctx.inbox.channel,
          deliveryStatus: "SENT",
          direction: "OUTBOUND",
          externalId,
        },
      })
      .catch(() => null);
    if (alreadySent) {
      return { preSendFailure: false, sent: true, uncertain: false };
    }
  }
  let sent = true;
  let uncertain = false;
  let messageId: string | undefined;
  let metaError: TransportMetaError | undefined;
  let preSendFailure = false;
  try {
    if (t.sendWithId) {
      const result = await t.sendWithId(
        text,
        allowedPause,
        msg.submissionExternalIds,
        msg.submissionMessageIds
      );
      sent = result.success;
      uncertain = result.uncertain === true;
      messageId = result.messageId;
      metaError = result.metaError;
      preSendFailure = result.preSendFailure === true;
    } else {
      sent = await t.send(text);
    }
  } catch (err) {
    // Falha de transporte: sent=false deixa o poller re-tentar — e a
    // escalada ao staff em baixo tem de correr na mesma (um pedido de
    // ajuda que falha a enviar continua a ser um pedido de ajuda).
    sent = false;
    ctx.log.warn({ err }, `${t.channelLabel}-bot send threw`);
  }
  // §G — a resposta do bot também vai para a conversa (SENT/FAILED).
  // silentSend=true: envio suprimido, não há outbound a registar.
  if (ctx.inbox?.enabled && !t.silentSend && !preSendFailure) {
    await recordOutboundMessage(ctx.prisma, ctx.log, {
      channel: ctx.inbox.channel,
      conversationId,
      deliveryStatus: sent ? "SENT" : "FAILED",
      externalId,
      handledBy,
      phone: msg.fromPhone,
      text,
      ...(ctx.inbox.channel === "whatsapp" && messageId
        ? { waMessageId: messageId }
        : {}),
      ...waErrorFields(ctx.inbox.channel, metaError),
    }).catch((err) =>
      ctx.log.warn({ err }, `${t.channelLabel}: inbox outbound falhou`)
    );
  }
  return { preSendFailure, sent, uncertain };
}

async function handleEscalation(
  ctx: BotReplyCtx,
  msg: InboundMessage,
  t: InboundTransport,
  out: BotReply,
  inboxRecord: { conversationId: string } | null,
  limitHandled: boolean,
  aiReplies: number,
  handoffRequired = out.escalate
): Promise<boolean> {
  if (!handoffRequired) {
    return true;
  }
  let inboxEscalated = limitHandled;
  if (inboxRecord && !limitHandled) {
    const summary = buildHandoffSummary({
      aiReplies,
      jobCode: out.jobCode ?? null,
      lastMessage: msg.text,
      reason: out.via === "regra" ? "customer_request" : "ai_escalation",
    });
    inboxEscalated = await escalateConversation(
      ctx.prisma,
      inboxRecord.conversationId,
      summary
    ).then(
      () => true,
      (err) => {
        ctx.log.warn({ err }, `${t.channelLabel}: inbox escalation failed`);
        return false;
      }
    );
  }
  const staffNotified = await escalateToStaff(
    ctx,
    t.channelLabel,
    msg,
    out.customerName,
    out.jobId
  ).then(
    (notified) => notified,
    (err) => {
      ctx.log.warn({ err }, `${t.channelLabel}-bot escalate failed`);
      return false;
    }
  );
  return inboxEscalated || staffNotified;
}

async function markInboundAttempt(args: {
  ctx: BotReplyCtx;
  handoffRequired: boolean;
  handoffRetry: HandoffRetryState;
  msg: InboundMessage;
  out: BotReply;
  t: InboundTransport;
}): Promise<boolean> {
  const { ctx, handoffRequired, handoffRetry, msg, out, t } = args;
  const replyStarted = out.text.length > 0;
  const handoffPending = handoffRequired && !handoffRetry.completed;
  if (!(replyStarted || handoffPending)) {
    return true;
  }
  const now = new Date();
  return await upsertBotReceipt(ctx, msg, t, {
    jobCode: out.jobCode ?? null,
    jobId: out.jobId,
    silentReply: out.text.length === 0,
    ...(handoffPending ? { handoffPendingAt: now } : {}),
    ...(replyStarted ? { replyFailedAt: null, replyStartedAt: now } : {}),
  });
}

function sequenceArchiveTarget(externalId: string) {
  if (!externalId.startsWith("bot-ai-sequence:")) {
    return null;
  }
  const rest = externalId.slice("bot-ai-sequence:".length);
  const separator = rest.lastIndexOf(":");
  const generation = Number(rest.slice(separator + 1));
  if (separator <= 0 || !Number.isInteger(generation)) {
    return null;
  }
  return { generation, id: rest.slice(0, separator) };
}

async function archiveUncertainSequenceReply(
  ctx: BotReplyCtx,
  msg: InboundMessage,
  text: string
): Promise<void> {
  const target = sequenceArchiveTarget(msg.id);
  if (!(target && text)) {
    return;
  }
  // Mesmo quando a falha de handoff obriga a uma passagem de recuperação,
  // o fecho posterior não pode perder o texto necessário à reconciliação.
  await ctx.prisma.botAiReplySequence
    .updateMany({
      data: { uncertainReply: text, uncertainReplyAt: new Date() },
      where: {
        generation: target.generation,
        id: target.id,
        status: "PROCESSING",
      },
    })
    .catch((err) =>
      ctx.log.warn(
        { err },
        `${msg.messageType}: arquivo de entrega incerta falhou`
      )
    );
}

function failedReceiptState(now: Date, uncertain: boolean) {
  return {
    replyFailedAt: now,
    // Uma rejeição confirmada limpa a fronteira da tentativa anterior;
    // uma incógnita conserva `replyStartedAt`/`replySubmittedAt` para a
    // recuperação reconhecer que o provider pode já ter aceite o texto.
    ...(uncertain ? {} : { replyStartedAt: null, replySubmittedAt: null }),
  };
}

async function finalizeLimitedHandoffFailure(args: {
  ctx: BotReplyCtx;
  inboxRecord: { conversationId: string };
  limitPausedAt: Date;
  msg: InboundMessage;
  out: BotReply;
  t: InboundTransport;
  uncertainDelivery: boolean;
}): Promise<InboundResult> {
  const { ctx, inboxRecord, limitPausedAt, msg, out, t, uncertainDelivery } =
    args;
  await rollbackFailedLimitHandoff(
    ctx.prisma,
    inboxRecord.conversationId,
    limitPausedAt
  );
  const staffNotified = await escalateToStaff(
    ctx,
    t.channelLabel,
    msg,
    out.customerName,
    out.jobId
  ).then(
    (notified) => notified,
    (err) => {
      ctx.log.warn({ err }, `${t.channelLabel}-bot escalate failed`);
      return false;
    }
  );
  const receiptPersisted = await upsertBotReceipt(ctx, msg, t, {
    handoffCompletedAt: staffNotified ? new Date() : null,
    handoffPendingAt: staffNotified ? null : new Date(),
    jobCode: out.jobCode ?? null,
    jobId: out.jobId,
    ...failedReceiptState(new Date(), uncertainDelivery),
    ...(uncertainDelivery ? {} : { replyText: null }),
    silentReply: false,
  });
  return {
    handoffIncomplete: !staffNotified,
    receiptIncomplete: !receiptPersisted,
    reply: out,
    sent: false,
    transportFailed: out.text.length > 0,
    uncertainDelivery,
  };
}

async function rollbackLimitHandoffPause(args: {
  ctx: BotReplyCtx;
  inboxRecord: { conversationId: string } | null;
  limitHandled: boolean;
  limitPausedAt: Date | undefined;
}): Promise<void> {
  const { ctx, inboxRecord, limitHandled, limitPausedAt } = args;
  if (!(limitHandled && inboxRecord && limitPausedAt)) {
    return;
  }
  await rollbackFailedLimitHandoff(
    ctx.prisma,
    inboxRecord.conversationId,
    limitPausedAt
  );
}

async function finalizeInboundReply(args: {
  aiRepliesForSummary: number;
  ctx: BotReplyCtx;
  handoffRetry: HandoffRetryState;
  inboxRecord: { conversationId: string } | null;
  limitHandled: boolean;
  limitPausedAt: Date | undefined;
  msg: InboundMessage;
  out: BotReply;
  t: InboundTransport;
  /** Recuperação de uma submissão incerta: não volta a sair texto ao
   *  cliente, mas o recibo conserva o estado incerto até ao fecho da fila. */
  uncertainReplyText?: string;
}): Promise<InboundResult> {
  const {
    aiRepliesForSummary,
    ctx,
    handoffRetry,
    inboxRecord,
    limitHandled,
    limitPausedAt,
    msg,
    out,
    t,
    uncertainReplyText,
  } = args;
  const handoffRequired = out.escalate || handoffRetry.pending;
  const attemptMarked = uncertainReplyText
    ? true
    : await markInboundAttempt({
        ctx,
        handoffRequired,
        handoffRetry,
        msg,
        out,
        t,
      });
  if (!attemptMarked) {
    await rollbackLimitHandoffPause({
      ctx,
      inboxRecord,
      limitHandled,
      limitPausedAt,
    });
    return {
      preSendFailure: true,
      receiptIncomplete: true,
      reply: out,
      sent: false,
    };
  }
  const sendResult = uncertainReplyText
    ? { preSendFailure: false, sent: false, uncertain: true }
    : await sendAndRecordReply(
        ctx,
        msg,
        t,
        out.text,
        INBOX_HANDLED_BOT,
        limitPausedAt,
        inboxRecord?.conversationId
      );
  if (sendResult.preSendFailure) {
    // A pausa AT2 só pode ficar ativa se a confirmação obrigatória chegar
    // ao transporte. Uma recusa antes da submissão não é entrega ao
    // cliente, por isso o handoff de limite volta ao estado anterior com
    // o mesmo timestamp-guarda da falha de transporte.
    await rollbackLimitHandoffPause({
      ctx,
      inboxRecord,
      limitHandled,
      limitPausedAt,
    });
    return {
      preSendFailure: true,
      reply: out,
      sent: false,
    };
  }
  const sent = sendResult.sent;
  const uncertainDelivery =
    Boolean(uncertainReplyText) || (!sent && sendResult.uncertain);
  if (uncertainDelivery && out.text) {
    await archiveUncertainSequenceReply(ctx, msg, out.text);
  }
  if (limitHandled && !sent && inboxRecord && limitPausedAt) {
    return await finalizeLimitedHandoffFailure({
      ctx,
      inboxRecord,
      limitPausedAt,
      msg,
      out,
      t,
      uncertainDelivery,
    });
  }
  const handoffComplete =
    handoffRetry.completed ||
    (await handleEscalation(
      ctx,
      msg,
      t,
      out,
      inboxRecord,
      limitHandled,
      aiRepliesForSummary,
      handoffRequired && !handoffRetry.completed
    ));
  const receiptPersisted = await persistInboundReceipt({
    ctx,
    handoffComplete,
    handoffRequired,
    msg,
    out,
    preserveUncertainReceipt: Boolean(uncertainReplyText),
    sendUncertain: uncertainDelivery,
    sent,
    t,
  });
  return {
    handoffIncomplete: handoffRequired && !handoffComplete,
    receiptIncomplete: !receiptPersisted,
    reply: out,
    sent: sent && handoffComplete && receiptPersisted,
    transportFailed: out.text.length > 0 && !sent,
    uncertainDelivery,
    uncertainReplyText,
  };
}

async function persistInboundReceipt(args: {
  ctx: BotReplyCtx;
  handoffComplete: boolean;
  handoffRequired: boolean;
  msg: InboundMessage;
  out: BotReply;
  preserveUncertainReceipt: boolean;
  sendUncertain: boolean;
  sent: boolean;
  t: InboundTransport;
}): Promise<boolean> {
  const {
    ctx,
    handoffComplete,
    handoffRequired,
    msg,
    out,
    preserveUncertainReceipt,
    sendUncertain,
    sent,
    t,
  } = args;
  const replyDone =
    !preserveUncertainReceipt && (sent || out.text.length === 0);
  const now = new Date();
  const metadata = {
    jobCode: out.jobCode ?? null,
    jobId: out.jobId,
    silentReply: preserveUncertainReceipt ? false : out.text.length === 0,
  };
  const replyState = replyDone
    ? { replyDoneAt: now, replyFailedAt: null, replyStartedAt: null }
    : failedReceiptState(now, sendUncertain);
  const replyTextState = replyDone || !sendUncertain ? { replyText: null } : {};
  if (handoffRequired && !handoffComplete) {
    return await upsertBotReceipt(ctx, msg, t, {
      ...metadata,
      ...replyState,
      ...replyTextState,
      handoffPendingAt: now,
    });
  }
  if (replyDone) {
    return await upsertBotReceipt(ctx, msg, t, {
      ...metadata,
      ...replyState,
      ...replyTextState,
      handoffPendingAt: null,
      ...(handoffRequired ? { handoffCompletedAt: now } : {}),
    });
  }
  return await upsertBotReceipt(ctx, msg, t, {
    ...metadata,
    ...replyState,
    ...replyTextState,
    handoffPendingAt: null,
    ...(handoffRequired ? { handoffCompletedAt: now } : {}),
  });
}

async function recoverInboundReceipt(args: {
  convState: { aiPausedAt: Date | null; aiReplyCount: number } | null;
  ctx: BotReplyCtx;
  handoffRetry: HandoffRetryState;
  inboxRecord: { conversationId: string } | null;
  msg: InboundMessage;
  receipt: BotReceiptState | null;
  t: InboundTransport;
  uncertainReplyText?: string;
}): Promise<InboundResult> {
  const {
    convState,
    ctx,
    handoffRetry,
    inboxRecord,
    msg,
    receipt,
    t,
    uncertainReplyText,
  } = args;
  const retryCustomers = handoffRetry.pending
    ? await findCustomersByPhone(ctx.prisma, msg.fromPhone).catch(
        (): { id: string; name: string }[] => []
      )
    : [];
  const silentOut: BotReply = {
    customerName: retryCustomers[0]?.name ?? null,
    escalate: handoffRetry.pending,
    jobCode: receipt?.jobCode ?? null,
    jobId: receipt?.jobId ?? null,
    text: "",
    via: "regra",
  };
  return await finalizeInboundReply({
    aiRepliesForSummary: convState?.aiReplyCount ?? 0,
    ctx,
    handoffRetry,
    inboxRecord,
    limitHandled: false,
    limitPausedAt: undefined,
    msg,
    out: silentOut,
    t,
    ...(uncertainReplyText ? { uncertainReplyText } : {}),
  });
}

async function inboundReceiptGate(args: {
  convState: { aiPausedAt: Date | null; aiReplyCount: number } | null;
  ctx: BotReplyCtx;
  inboxRecord: { conversationId: string } | null;
  msg: InboundMessage;
  t: InboundTransport;
}): Promise<{
  handoffRetry: HandoffRetryState;
  result?: InboundResult;
}> {
  const { convState, ctx, inboxRecord, msg, t } = args;
  const lookup = await loadBotReceipt(ctx, msg, t);
  const receipt = lookup.receipt;
  const handoffRetry: HandoffRetryState = {
    completed: receipt?.handoffCompletedAt != null,
    pending: receipt?.handoffPendingAt != null,
    replyFailed: Boolean(
      receipt?.replyFailedAt != null && receipt.replyDoneAt == null
    ),
    suppressReply: receipt?.silentReply ?? false,
  };
  if (lookup.failed) {
    return {
      handoffRetry,
      result: {
        receiptIncomplete: true,
        reply: { customerName: null, escalate: false, jobId: null, text: "" },
        sent: false,
      },
    };
  }
  const receiptDone =
    receipt?.replyDoneAt != null && receipt.handoffPendingAt === null;
  const pendingWithoutReply = Boolean(
    handoffRetry.pending &&
      (receipt?.replyDoneAt != null || handoffRetry.suppressReply)
  );
  if (receiptDone && !handoffRetry.pending) {
    return {
      handoffRetry,
      result: {
        reply: { customerName: null, escalate: false, jobId: null, text: "" },
        sent: true,
      },
    };
  }
  const pausedHandoff = Boolean(
    handoffRetry.pending && convState?.aiPausedAt != null
  );
  const replyUncertain = Boolean(
    receipt?.replyStartedAt != null &&
      receipt.replyDoneAt == null &&
      // Para sequências diferidas há uma marcação explícita antes de chamar
      // o transporte: `replyStartedAt` sozinho é só preparação local e pode
      // repetir com segurança; o caminho imediato mantém a leitura anterior.
      (msg.id.startsWith("bot-ai-sequence:") ||
      msg.id.startsWith("bot-ai-quote-decision:")
        ? receipt.replySubmittedAt != null
        : true)
  );
  if (
    !(
      pendingWithoutReply ||
      (receiptDone && handoffRetry.pending) ||
      pausedHandoff ||
      replyUncertain
    )
  ) {
    return { handoffRetry };
  }
  return {
    handoffRetry,
    result: await recoverInboundReceipt({
      convState,
      ctx,
      handoffRetry,
      inboxRecord,
      msg,
      receipt,
      t,
      ...(replyUncertain && receipt?.replyText
        ? { uncertainReplyText: receipt.replyText }
        : {}),
    }),
  };
}

/** AT2b — conversa pausada (assumida por um humano ou no limite de
 *  respostas da IA): a IA fica calada, mas um SIM/NÃO a um orçamento
 *  por responder continua a ser registado. A Cloud corre em modo
 *  só-regras (`rulesOnly`) — só a ação `quote_decision` é aplicada,
 *  com a mesma validação do pipeline normal; qualquer outra resposta
 *  de regra (estado, código REP, FAQ) é ignorada porque quem responde
 *  é a equipa. Cloud em baixo, validação falhada ou orçamento já
 *  respondido → silêncio: a mensagem fica na caixa de entrada para
 *  quem assumiu. Nada aqui mexe na pausa, na atribuição nem no
 *  contador de respostas da IA. */
async function handlePausedConversationMessage(
  ctx: BotReplyCtx,
  msg: InboundMessage,
  t: InboundTransport,
  conversationId: string
): Promise<InboundResult> {
  const silent: { reply: BotReply; sent: boolean } = {
    reply: { customerName: null, escalate: false, jobId: null, text: "" },
    sent: true,
  };
  const ai = ctx.ai;
  if (!ai) {
    return silent;
  }
  const { customers, jobs } = await findCustomerJobs(ctx, msg.fromPhone);
  const customerName = customers[0]?.name ?? null;
  // O único desfecho aceite deste modo é aplicar uma decisão de
  // orçamento — e essa exige um orçamento por responder (o quotes[0]
  // SENT que a validação em executeCloudAction exige) numa interação
  // que o possa decidir. Sem isso o pedido à Cloud era só exposição
  // do texto do cliente e da vistaCliente sem benefício possível:
  // nem se manda nada (privacidade por omissão — no merge-base estas
  // mensagens nem saíam da loja).
  const decidable =
    t.allowQuoteDecision !== false &&
    jobs.some((j) => j.quotes[0]?.status === "SENT");
  if (!decidable) {
    return silent;
  }
  // O anti-flood continua a limitar a classificação na Cloud, mas num
  // balde separado: mensagens silenciadas numa conversa assumida não
  // podem gastar a quota de respostas normais deste remetente.
  if (!rateOk(msg.fromPhone, t.rateLimitPerHour, "bot-paused-rules")) {
    return silent;
  }
  const res = await askBotAi(buildToolCtx(ctx, ai, customers), ai, {
    channel: ai.channel,
    context: rulesContextInput(
      ctx,
      ai,
      msg,
      customerName,
      jobs,
      t.allowQuoteDecision
    ),
    phone: msg.fromPhone,
    rulesOnly: true,
    userText: (msg.text ?? "").trim(),
  });
  // Cloud em baixo/resposta inválida ou qualquer regra que não uma
  // decisão de orçamento — com a conversa assumida nada sai ao cliente.
  if (!res || res.action?.kind !== "quote_decision") {
    return silent;
  }
  const executed = await executeCloudAction(
    ctx,
    res,
    msg,
    jobs,
    t.allowQuoteDecision !== false,
    customers,
    res.reply
  );
  if (executed.quoteError) {
    // Exceção de infraestrutura a aplicar a decisão — nada ficou
    // gravado (decisão+auditoria são transacionais) e um retry repara
    // tudo: é falha local, por isso as filas SMS/Meta re-tentam sem
    // consumir o teto de tentativas de envio. Nada sai ao cliente —
    // a decisão ainda não existe. Distinta da recusa de negócio (já
    // respondido/substituído), que é terminal e fecha em silêncio.
    return {
      reply: { customerName: null, escalate: false, jobId: null, text: "" },
      sent: false,
    };
  }
  if (!executed.quoteApplied) {
    return silent;
  }
  // A decisão ficou registada: nota visível para a equipa na língua da
  // interface (mesmo que o envio da confirmação falhe — é aí que ela
  // mais faz falta) e ao cliente a mesma confirmação curta de sempre.
  if (ctx.inbox?.enabled) {
    await recordOutboundMessage(ctx.prisma, ctx.log, {
      channel: ctx.inbox.channel,
      conversationId,
      // NOTE e não OUTBOUND: é uma nota INTERNA da equipa — nunca saiu
      // ao cliente e fica excluída do histórico enviado à Cloud quando
      // o processamento normal retomar (fronteira de confiança: texto
      // interno, na língua da interface, não é contexto do cliente).
      direction: "NOTE",
      handledBy: INBOX_HANDLED_SYSTEM,
      phone: msg.fromPhone,
      text: quoteDecisionNote(
        res.action.decision,
        res.action.jobCode,
        ctx.locale
      ),
    }).catch((err) =>
      ctx.log.warn({ err }, `${t.channelLabel}: nota de decisão falhou`)
    );
  }
  const confirmText = t.plainText
    ? executed.text.replace(WA_BOLD_RE, "")
    : executed.text;
  // SYSTEM e não BOT: a IA está calada nesta conversa — a confirmação
  // é um ato automático determinístico, não uma resposta do bot. Uma
  // falha de envio fica visível como FAILED na conversa.
  const confirmSent = (
    await sendAndRecordReply(ctx, msg, t, confirmText, INBOX_HANDLED_SYSTEM)
  ).sent;
  // A confirmação é uma mensagem real ao cliente e tem de constar do
  // resultado como no pipeline normal: a Evolution reserva uma vaga do
  // teto diário ANTES do pipeline e devolve-a quando reply.text vem
  // vazio — sem o texto aqui, cada confirmação em conversa pausada era
  // uma mensagem grátis fora do teto. O sent honesto deixa as filas
  // (SMS/Meta) re-tentar dentro do teto de tentativas; a reentrada
  // recupera a decisão já commitada pela auditoria e recompõe a mesma
  // confirmação, sem propor outra decisão à Cloud.
  return {
    reply: {
      customerName: null,
      escalate: false,
      jobId: null,
      text: confirmText,
    },
    sent: confirmSent,
    transportFailed: confirmText.length > 0 && !confirmSent,
  };
}

/** Revoga o consentimento e cancela a fila da IA na mesma transação.
 *  Se qualquer parte falhar, a transação reverte as duas: a mensagem volta
 *  à fila e o opt-out nunca fica meio aplicado. */
export async function revokeConsentAndCancelAiSequenceForPhone(
  prisma: PrismaClient,
  input: {
    channel: string;
    externalId?: string;
    phone: string;
  }
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const settings = await tx.shopSettings.findUnique({
      select: { countryCode: true },
      where: { id: "default" },
    });
    const customers = await findCustomersByPhone(tx, input.phone);
    for (const customer of customers) {
      await tx.customer.update({
        data: { whatsappConsent: false, whatsappConsentAt: null },
        where: { id: customer.id },
      });
    }
    await cancelBotAiSequenceInTransaction(tx, {
      channel: input.channel,
      countryCode: settings?.countryCode ?? "PT",
      externalId: input.externalId,
      phone: input.phone,
    });
  });
}

async function revokeConsentAndCancelAiSequence(
  ctx: BotReplyCtx,
  msg: InboundMessage
): Promise<void> {
  await revokeConsentAndCancelAiSequenceForPhone(ctx.prisma, {
    channel: ctx.ai?.channel ?? ctx.inbox?.channel ?? "whatsapp",
    externalId: msg.id,
    phone: msg.fromPhone,
  });
}

/** Opt-out legal primeiro que tudo: nem inbox nem recibo podem impedir
 *  PARAR/STOP. Falha da revogação/cancelamento é infraestrutura local —
 *  volta à fila e nunca é tratada como mensagem envenenada. */
async function prepareStopRevocation(
  ctx: BotReplyCtx,
  msg: InboundMessage,
  t: InboundTransport
): Promise<{ failure?: InboundResult; isStop: boolean }> {
  const isStop = isStopText(msg.text ?? "");
  if (!isStop) {
    return { isStop };
  }
  try {
    await revokeConsentAndCancelAiSequence(ctx, msg);
  } catch (err) {
    ctx.log.warn({ err }, `${t.channelLabel}: revogação STOP falhou`);
    return {
      failure: {
        receiptIncomplete: true,
        reply: { customerName: null, escalate: false, jobId: null, text: "" },
        sent: false,
      },
      isStop,
    };
  }
  return { isStop };
}

async function recoverCommittedQuoteDecision(args: {
  convState: { aiPausedAt: Date | null; aiReplyCount: number } | null;
  ctx: BotReplyCtx;
  handoffRetry: HandoffRetryState;
  inboxRecord: { conversationId: string } | null;
  msg: InboundMessage;
  t: InboundTransport;
}): Promise<InboundResult | null> {
  const { convState, ctx, handoffRetry, inboxRecord, msg, t } = args;
  let committedQuote: CommittedQuoteDecision | null = null;
  try {
    committedQuote = await findCommittedQuoteDecision(ctx, msg);
  } catch (err) {
    ctx.log.warn(
      { err },
      `${t.channelLabel}: leitura da decisão commitada falhou`
    );
    return {
      receiptIncomplete: true,
      reply: { customerName: null, escalate: false, jobId: null, text: "" },
      sent: false,
    };
  }
  if (!committedQuote) {
    return null;
  }
  const recovered: BotReply = {
    customerName: committedQuote.customerName,
    escalate: false,
    jobCode: committedQuote.jobCode,
    jobId: committedQuote.jobId,
    text: committedQuoteConfirmation(ctx, committedQuote),
    via: "regra",
  };
  const recoveryMsg: InboundMessage = {
    ...msg,
    submissionExternalIds: [
      ...(msg.submissionExternalIds ?? []),
      quoteDecisionConfirmationExternalId(committedQuote.quoteId),
    ],
  };
  return finalizeInboundReply({
    aiRepliesForSummary: convState?.aiReplyCount ?? 0,
    ctx,
    handoffRetry,
    inboxRecord,
    limitHandled: false,
    limitPausedAt: undefined,
    msg: recoveryMsg,
    out: recovered,
    t,
  });
}

type SequenceSlotTx = Pick<
  DbClient,
  "$executeRaw" | "botAiReplySequence" | "botInboundReceipt"
>;

async function resolveSequenceSlotInheritance(
  tx: SequenceSlotTx,
  sequence: ClaimedBotAiSequence,
  owned: {
    aiReplySlotClaimedAt: Date | null;
    pendingAiReplySlotClaimedAt: Date | null;
    pendingAiReplySlotGeneration: number | null;
  }
): Promise<{
  clearPendingSlot: boolean;
  inheritedSlot: Date | null;
  needsClaim: boolean;
}> {
  if (owned.aiReplySlotClaimedAt != null) {
    return {
      clearPendingSlot: false,
      inheritedSlot: owned.aiReplySlotClaimedAt,
      needsClaim: false,
    };
  }
  let rejectedPriorSubmission = false;
  if (owned.pendingAiReplySlotClaimedAt != null) {
    const priorGeneration = owned.pendingAiReplySlotGeneration;
    if (priorGeneration == null) {
      throw new Error("Previous sequence submission is unresolved");
    }
    const priorReceipt = await tx.botInboundReceipt.findUnique({
      select: {
        replyDoneAt: true,
        replyFailedAt: true,
        replySubmittedAt: true,
      },
      where: {
        channel_externalId: {
          channel: sequence.channel,
          externalId: `bot-ai-sequence:${sequence.id}:${priorGeneration}`,
        },
      },
    });
    const priorInFlight = Boolean(
      priorReceipt?.replySubmittedAt &&
        priorReceipt.replyDoneAt == null &&
        priorReceipt.replyFailedAt == null
    );
    if (priorInFlight || !priorReceipt) {
      // A reserva da geração anterior só pode ser herdada ou consumida
      // quando o resultado do transporte estiver persistido. Esta
      // composição tenta de novo no próximo ciclo em vez de gastar AT2.
      throw new Error("Previous sequence submission is unresolved");
    }
    rejectedPriorSubmission = Boolean(
      priorReceipt?.replyFailedAt && priorReceipt.replySubmittedAt == null
    );
  }
  const canInherit = Boolean(
    rejectedPriorSubmission && owned.pendingAiReplySlotClaimedAt != null
  );
  return {
    clearPendingSlot:
      owned.pendingAiReplySlotClaimedAt != null && sequence.generation > 1,
    inheritedSlot: canInherit ? owned.pendingAiReplySlotClaimedAt : null,
    needsClaim: !canInherit,
  };
}

function reserveSequenceSlot(
  prisma: PrismaClient,
  sequence: ClaimedBotAiSequence,
  out: BotReply,
  conversationId: string,
  limit: number,
  now: Date
) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT "id" FROM "bot_ai_reply_sequences" WHERE "id" = ${sequence.id} FOR UPDATE`;
    const owned = await tx.botAiReplySequence.findUnique({
      select: {
        aiReplySlotClaimedAt: true,
        pendingAiReplySlotClaimedAt: true,
        pendingAiReplySlotGeneration: true,
        claimToken: true,
        generation: true,
        status: true,
      },
      where: { id: sequence.id },
    });
    if (
      !owned ||
      owned.status !== "PROCESSING" ||
      owned.claimToken !== sequence.claimToken ||
      owned.generation !== sequence.generation
    ) {
      throw new Error("Sequence claim expired");
    }
    const slot = await resolveSequenceSlotInheritance(tx, sequence, owned);
    if (
      slot.needsClaim &&
      !(await claimAiReplySlot(tx, conversationId, limit, now))
    ) {
      return false;
    }
    await tx.botAiReplySequence.update({
      data: {
        aiReplySlotClaimedAt: slot.inheritedSlot ?? now,
        pendingAiReplySlotClaimedAt: slot.clearPendingSlot
          ? null
          : owned.pendingAiReplySlotClaimedAt,
        pendingAiReplySlotGeneration: slot.clearPendingSlot
          ? null
          : owned.pendingAiReplySlotGeneration,
        reservedGeneration: sequence.generation,
        reservedReply: JSON.stringify(out),
      },
      where: { id: sequence.id },
    });
    return true;
  });
}

function latestPriorSubmittedGeneration(
  sequence: ClaimedBotAiSequence
): number | null {
  const generations = sequence.messages
    .filter(
      (message) =>
        message.submittedExternalId == null ||
        message.submittedExternalId.startsWith("bot-ai-sequence:")
    )
    .map((message) => message.submittedGeneration)
    .filter(
      (generation): generation is number =>
        typeof generation === "number" && generation < sequence.generation
    );
  return generations.length > 0 ? Math.max(...generations) : null;
}

/** Completa o recibo/handoff de uma submissão aceite cujo fecho local falhou.
 * A prova é a mensagem outbound SENT com a chave idempotente dessa geração;
 * sem ela a entrega continua incerta e a geração seguinte espera. */
async function recoverPriorSequenceSubmission(args: {
  conversation: { aiReplyCount: number; escalatedAt?: Date | null } | null;
  ctx: BotReplyCtx;
  /** `replyDoneAt` já prova entrega mesmo quando o registo inbox está off
   *  ou o outbound antigo já saiu pela retenção. */
  deliveryProven?: boolean;
  externalId: string;
  generation: number;
  inboxRecord: { conversationId: string } | null;
  receipt: {
    handoffCompletedAt: Date | null;
    handoffPendingAt: Date | null;
    jobCode: string | null;
    jobId: string | null;
    silentReply: boolean;
  };
  sequence: ClaimedBotAiSequence;
  t: InboundTransport;
}): Promise<"handoff-failed" | "no-proof" | "recovered"> {
  const {
    conversation,
    ctx,
    deliveryProven = false,
    externalId,
    generation,
    inboxRecord,
    receipt,
    sequence,
    t,
  } = args;
  if (!deliveryProven) {
    if (!ctx.inbox?.enabled) {
      return "no-proof";
    }
    const outbound = await ctx.prisma.businessMessage.findFirst({
      select: { id: true },
      where: {
        channel: ctx.inbox.channel,
        deliveryStatus: "SENT",
        direction: "OUTBOUND",
        externalId: `bot-reply:${externalId}`,
      },
    });
    if (!outbound) {
      return "no-proof";
    }
  }
  const coveredMessages = sequence.messages.filter(
    (message) =>
      message.submittedGeneration === generation &&
      (message.submittedExternalId == null ||
        message.submittedExternalId === externalId)
  );
  const lastCovered = coveredMessages.at(-1) ?? sequence.messages.at(-1);
  const handoffPending = receipt.handoffPendingAt != null;
  const customers = handoffPending
    ? await findCustomersByPhone(ctx.prisma, sequence.phone).catch(
        (): { id: string; name: string }[] => []
      )
    : [];
  const handoffRetry: HandoffRetryState = {
    completed:
      receipt.handoffCompletedAt != null || conversation?.escalatedAt != null,
    pending: handoffPending,
    replyFailed: false,
    suppressReply: receipt.silentReply,
  };
  const recoveryMsg: InboundMessage = {
    createdAt: (
      lastCovered?.messageCreatedAt ?? sequence.lastMessageAt
    ).toISOString(),
    fromPhone: lastCovered?.senderPhone ?? sequence.phone,
    id: externalId,
    messageType: "text",
    text: lastCovered?.text ?? "",
  };
  const result = await finalizeInboundReply({
    aiRepliesForSummary: conversation?.aiReplyCount ?? 0,
    ctx,
    handoffRetry,
    inboxRecord,
    limitHandled: false,
    limitPausedAt: undefined,
    msg: recoveryMsg,
    out: {
      customerName: customers[0]?.name ?? null,
      escalate: handoffPending,
      jobCode: receipt.jobCode,
      jobId: receipt.jobId,
      text: "",
      via: "regra",
    },
    t,
  });
  return result.receiptIncomplete || result.handoffIncomplete
    ? "handoff-failed"
    : "recovered";
}

const PRIOR_SUBMISSION_RECOVERY_GRACE_MS = 60_000;
const PRIOR_HANDOFF_MAX_RETRIES = 5;

/** Marca uma recuperação de handoff falhada. O contador vive no recibo e
 *  não é reposto pelo orçamento normal de resposta; quando esgota, a prova
 *  fica pendente para reconciliação sem bloquear perguntas novas. */
async function markPriorHandoffRetry(
  ctx: BotReplyCtx,
  sequence: ClaimedBotAiSequence,
  externalId: string
): Promise<"exhausted" | "retry" | "write-failed"> {
  const result = await ctx.prisma.botInboundReceipt
    .updateMany({
      data: { handoffRetryCount: { increment: 1 } },
      where: {
        channel: sequence.channel,
        externalId,
        handoffCompletedAt: null,
        handoffPendingAt: { not: null },
        handoffRetryCount: { lt: PRIOR_HANDOFF_MAX_RETRIES },
      },
    })
    .catch(() => null);
  if (!result) {
    return "write-failed";
  }
  return result.count === 1 ? "retry" : "exhausted";
}

/** Fecha uma submissão abandonada como incógnita: `replyFailedAt` sai do
 *  estado em voo, mas `replySubmittedAt` fica preservado porque o provider
 *  pode ter aceite o texto. Isto consome a reserva AT2 em vez de a libertar. */
async function resolveAbandonedPriorSequenceSubmission(
  ctx: BotReplyCtx,
  sequence: ClaimedBotAiSequence,
  externalId: string,
  t: InboundTransport
): Promise<boolean> {
  const result = await ctx.prisma.botInboundReceipt
    .updateMany({
      data: { replyFailedAt: new Date() },
      where: {
        channel: sequence.channel,
        externalId,
        replyDoneAt: null,
        replyFailedAt: null,
        replySubmittedAt: { not: null },
      },
    })
    .catch((err) => {
      ctx.log.warn(
        { err },
        `${t.channelLabel}: fecho de submissão abandonada falhou`
      );
      return { count: 0 };
    });
  return result.count === 1;
}

async function recoverHandoffOrCountRetry(args: {
  conversation: { aiReplyCount: number; escalatedAt?: Date | null } | null;
  ctx: BotReplyCtx;
  deliveryProven?: boolean;
  externalId: string;
  generation: number;
  inboxRecord: { conversationId: string } | null;
  receipt: {
    handoffCompletedAt: Date | null;
    handoffPendingAt: Date | null;
    jobCode: string | null;
    jobId: string | null;
    replyDoneAt: Date | null;
    replyFailedAt: Date | null;
    replySubmittedAt: Date | null;
    silentReply: boolean;
  };
  sequence: ClaimedBotAiSequence;
  t: InboundTransport;
}): Promise<"handoff" | null> {
  const recovered = await recoverPriorSequenceSubmission(args);
  if (recovered === "recovered") {
    return null;
  }
  if (recovered === "no-proof") {
    return "handoff";
  }
  const retry = await markPriorHandoffRetry(
    args.ctx,
    args.sequence,
    args.externalId
  );
  return retry === "exhausted" ? null : "handoff";
}

async function assertPriorSequenceSubmissionResolved(args: {
  conversation: { aiReplyCount: number; escalatedAt?: Date | null } | null;
  ctx: BotReplyCtx;
  inboxRecord: { conversationId: string } | null;
  sequence: ClaimedBotAiSequence;
  t: InboundTransport;
}): Promise<"handoff" | null> {
  const { conversation, ctx, inboxRecord, sequence, t } = args;
  const generation = latestPriorSubmittedGeneration(sequence);
  if (generation == null) {
    return null;
  }
  const externalId = `bot-ai-sequence:${sequence.id}:${generation}`;
  const receipt = await ctx.prisma.botInboundReceipt.findUnique({
    select: {
      handoffCompletedAt: true,
      handoffPendingAt: true,
      handoffRetryCount: true,
      jobCode: true,
      jobId: true,
      replyDoneAt: true,
      replyFailedAt: true,
      replySubmittedAt: true,
      silentReply: true,
    },
    where: {
      channel_externalId: {
        channel: sequence.channel,
        externalId,
      },
    },
  });
  if (!receipt) {
    return null;
  }
  const handoffPending = receipt.handoffPendingAt != null;
  const submissionInFlight = Boolean(
    receipt?.replySubmittedAt &&
      receipt.replyDoneAt == null &&
      receipt.replyFailedAt == null
  );
  if (!(handoffPending || submissionInFlight)) {
    return null;
  }
  if (
    handoffPending &&
    receipt.handoffRetryCount >= PRIOR_HANDOFF_MAX_RETRIES
  ) {
    return null;
  }
  if (handoffPending && receipt?.replyDoneAt != null) {
    return recoverHandoffOrCountRetry({
      conversation,
      ctx,
      deliveryProven: true,
      externalId,
      generation,
      inboxRecord,
      receipt,
      sequence,
      t,
    });
  }
  if (!(submissionInFlight && receipt.replySubmittedAt)) {
    return null;
  }
  const recovered = await recoverPriorSequenceSubmission({
    conversation,
    ctx,
    externalId,
    generation,
    inboxRecord,
    receipt,
    sequence,
    t,
  });
  if (recovered === "recovered") {
    return null;
  }
  if (recovered === "handoff-failed") {
    const retry = await markPriorHandoffRetry(ctx, sequence, externalId);
    return retry === "exhausted" ? null : "handoff";
  }
  const abandoned =
    receipt.replySubmittedAt.getTime() <=
    Date.now() - PRIOR_SUBMISSION_RECOVERY_GRACE_MS;
  if (
    abandoned &&
    (await resolveAbandonedPriorSequenceSubmission(
      ctx,
      sequence,
      externalId,
      t
    ))
  ) {
    return null;
  }
  throw new Error("Previous sequence submission is unresolved");
}

function sequenceClaimMatches(
  fresh: {
    claimToken: string | null;
    generation: number;
    status: string;
  } | null,
  sequence: ClaimedBotAiSequence
): boolean {
  return Boolean(
    fresh &&
      fresh.generation === sequence.generation &&
      fresh.claimToken === sequence.claimToken &&
      fresh.status === "PROCESSING"
  );
}

function deferredAiAvailable(
  conversation: { aiPausedAt: Date | null } | null,
  ctx: BotReplyCtx
): boolean {
  return Boolean(
    !conversation?.aiPausedAt &&
      ctx.ai?.enabled &&
      ctx.ai.modules.includes(ctx.ai.module)
  );
}

async function finishClaimedSequence(
  ctx: BotReplyCtx,
  sequence: ClaimedBotAiSequence,
  processedMessageIds: string[],
  uncertainReply?: string
): Promise<void> {
  const input = {
    claimToken: sequence.claimToken,
    generation: sequence.generation,
    processedMessageIds,
    sequenceId: sequence.id,
  };
  if (uncertainReply === undefined) {
    await finishBotAiSequenceSuccess(ctx.prisma, input);
    return;
  }
  await completeUncertainBotAiSequence(ctx.prisma, {
    ...input,
    uncertainReply,
  });
}

async function settleClaimedSequenceResult(
  ctx: BotReplyCtx,
  sequence: ClaimedBotAiSequence,
  result: InboundResult,
  processedMessageIds: string[]
): Promise<void> {
  if (
    result.uncertainDelivery &&
    !result.receiptIncomplete &&
    !result.handoffIncomplete
  ) {
    // Entrega incerta fica com a fronteira de submissão preservada no
    // recibo e o texto arquivado na sequência para reconciliação humana;
    // sem um ack do provider, repetir automaticamente podia duplicar.
    await finishClaimedSequence(
      ctx,
      sequence,
      processedMessageIds,
      result.uncertainReplyText ?? result.reply.text
    );
    return;
  }
  if (result.sent && !result.receiptIncomplete && !result.handoffIncomplete) {
    await finishClaimedSequence(ctx, sequence, processedMessageIds);
    return;
  }
  await retryClaimedBotAiSequence(ctx.prisma, sequence);
}

async function recoverSequenceQuoteDecision(args: {
  activeMessages: ClaimedBotAiSequence["messages"];
  conversation: { aiPausedAt: Date | null; aiReplyCount: number } | null;
  ctx: BotReplyCtx;
  handoffRetry: HandoffRetryState;
  inboxRecord: { conversationId: string } | null;
  sequence: ClaimedBotAiSequence;
  synthetic: InboundMessage;
  t: InboundTransport;
}): Promise<{ processedMessageIds?: string[]; result?: InboundResult }> {
  const {
    activeMessages,
    conversation,
    ctx,
    handoffRetry,
    inboxRecord,
    sequence,
    synthetic,
    t,
  } = args;
  let committedQuote: CommittedQuoteDecision | null = null;
  try {
    committedQuote = await findCommittedQuoteDecision(ctx, synthetic, {
      cancelVersion: sequence.cancelVersion,
      channel: sequence.channel,
      generation: sequence.generation,
      id: sequence.id,
    });
  } catch (err) {
    ctx.log.warn(
      { err },
      `${t.channelLabel}: leitura da decisão commitada falhou`
    );
    return {
      result: {
        receiptIncomplete: true,
        reply: { customerName: null, escalate: false, jobId: null, text: "" },
        sent: false,
      },
    };
  }
  if (!committedQuote) {
    return {};
  }
  const decisionGeneration = committedQuote.botAiSequenceGeneration;
  const coveredIds = activeMessages
    .filter(
      (message) =>
        decisionGeneration === undefined ||
        (message.sequenceGeneration ?? sequence.generation) <=
          decisionGeneration
    )
    .map((message) => message.id);
  // Mensagens já cobertas por uma submissão anterior não podem provar que a
  // confirmação ficou por enviar. Sem nada para cobrir, a decisão antiga é
  // histórico da sequência — não deve voltar a sair antes de perguntas novas.
  if (coveredIds.length === 0) {
    return {};
  }
  const recovered: BotReply = {
    customerName: committedQuote.customerName,
    escalate: false,
    jobCode: committedQuote.jobCode,
    jobId: committedQuote.jobId,
    text: committedQuoteConfirmation(ctx, committedQuote),
    via: "regra",
  };
  const confirmationExternalId = quoteDecisionConfirmationExternalId(
    committedQuote.quoteId
  );
  const recoveryMsg: InboundMessage = {
    ...synthetic,
    // A confirmação determinística é uma submissão própria: sem identidade
    // separada, o recibo da geração ficava consumido e as perguntas novas
    // eram descartadas como duplicado na passagem seguinte.
    id: confirmationExternalId,
    submissionExternalIds: [confirmationExternalId],
    submissionMessageIds: coveredIds,
  };
  const result = await finalizeInboundReply({
    aiRepliesForSummary: conversation?.aiReplyCount ?? 0,
    ctx,
    handoffRetry,
    inboxRecord,
    limitHandled: false,
    limitPausedAt: undefined,
    msg: recoveryMsg,
    out: recovered,
    t,
  });
  return { processedMessageIds: coveredIds, result };
}

async function restoreRejectedSequenceCoverage(
  ctx: BotReplyCtx,
  sequence: ClaimedBotAiSequence
): Promise<Set<string>> {
  const submissions = new Map<string, string[]>();
  for (const message of sequence.messages) {
    const generation = message.submittedGeneration;
    if (typeof generation !== "number" || generation > sequence.generation) {
      continue;
    }
    const externalId =
      message.submittedExternalId ??
      `bot-ai-sequence:${sequence.id}:${generation}`;
    const ids = submissions.get(externalId) ?? [];
    ids.push(message.id);
    submissions.set(externalId, ids);
  }
  const rejectedMessageIds: string[] = [];
  for (const [externalId, messageIds] of submissions) {
    const receipt = await ctx.prisma.botInboundReceipt.findUnique({
      select: { replyFailedAt: true, replySubmittedAt: true },
      where: {
        channel_externalId: {
          channel: sequence.channel,
          externalId,
        },
      },
    });
    if (receipt?.replyFailedAt && receipt.replySubmittedAt == null) {
      rejectedMessageIds.push(...messageIds);
    }
  }
  if (rejectedMessageIds.length === 0) {
    return new Set();
  }
  const restored = await ctx.prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT "id" FROM "bot_ai_reply_sequences" WHERE "id" = ${sequence.id} FOR UPDATE`;
    const fresh = await tx.botAiReplySequence.findUnique({
      select: { claimToken: true, generation: true, status: true },
      where: { id: sequence.id },
    });
    if (!sequenceClaimMatches(fresh, sequence)) {
      return false;
    }
    await tx.botAiReplySequenceMessage.updateMany({
      data: { submittedExternalId: null, submittedGeneration: null },
      where: {
        id: { in: rejectedMessageIds },
        sequenceId: sequence.id,
      },
    });
    return true;
  });
  return restored ? new Set(rejectedMessageIds) : new Set();
}

/** Uma rejeição definitiva preservada na BD garante UMA nova passagem de
 *  processamento. Ao entrar nessa passagem, a prova é consumida: se este
 *  ciclo também esgotar sem chegar ao provider, a mensagem sai para o estado
 *  terminal em vez de ganhar orçamentos ilimitados. */
async function consumeRejectedSubmissionRetries(
  ctx: BotReplyCtx,
  sequence: ClaimedBotAiSequence
): Promise<void> {
  if (!sequence.messages.some((message) => message.submissionRejectedAt)) {
    return;
  }
  await ctx.prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT "id" FROM "bot_ai_reply_sequences" WHERE "id" = ${sequence.id} FOR UPDATE`;
    const fresh = await tx.botAiReplySequence.findUnique({
      select: { claimToken: true, generation: true, status: true },
      where: { id: sequence.id },
    });
    if (!sequenceClaimMatches(fresh, sequence)) {
      return;
    }
    // Cada marcador é consumido pela sua versão exata: uma rejeição que
    // chegue depois do snapshot reclamado pertence à passagem seguinte e
    // não pode ser apagada por esta limpeza.
    const consumedAt = new Date();
    for (const message of sequence.messages) {
      if (!message.submissionRejectedAt) {
        continue;
      }
      await tx.botAiReplySequenceMessage.updateMany({
        data: {
          submissionRejectedAt: null,
          submissionRecoveryAt: message.submissionRecoveryAt ?? consumedAt,
        },
        where: {
          id: message.id,
          sequenceId: sequence.id,
          submissionRejectedAt: message.submissionRejectedAt,
          submittedExternalId: null,
          submittedGeneration: null,
        },
      });
    }
  });
}

async function restorableActiveSequenceMessages(
  ctx: BotReplyCtx,
  sequence: ClaimedBotAiSequence
): Promise<ClaimedBotAiSequence["messages"]> {
  await consumeRejectedSubmissionRetries(ctx, sequence);
  const restoredCoverage = await restoreRejectedSequenceCoverage(ctx, sequence);
  return sequence.messages.filter(
    (message) =>
      (message.submittedGeneration == null &&
        message.submittedExternalId == null) ||
      restoredCoverage.has(message.id)
  );
}

async function prepareSequenceReply(args: {
  activeMessages: ClaimedBotAiSequence["messages"];
  beforeAiCall?: () => Promise<void>;
  conversation: { aiReplyCount: number } | null;
  ctx: BotReplyCtx;
  inboxRecord: {
    conversationId: string;
    excludeMessageIds?: string[];
    messageId: string;
  } | null;
  sequence: ClaimedBotAiSequence;
  synthetic: InboundMessage;
  t: InboundTransport;
}): Promise<
  | {
      aiRepliesForSummary: number;
      interrupted: true;
      limitHandled: boolean;
      limitPausedAt?: Date;
      out?: undefined;
    }
  | {
      aiRepliesForSummary: number;
      interrupted: false;
      limitHandled: boolean;
      limitPausedAt?: Date;
      out: BotReply;
    }
> {
  const {
    activeMessages,
    beforeAiCall,
    conversation,
    ctx,
    inboxRecord,
    sequence,
    synthetic,
    t,
  } = args;
  const reserved =
    sequence.reservedGeneration === sequence.generation &&
    sequence.reservedReply;
  const out: BotReply = reserved
    ? JSON.parse(reserved)
    : await composeReply(ctx, synthetic, t.plainText, {
        beforeAiCall,
        additionalUserMessages: activeMessages.slice(0, -1).map((m) => m.text),
        allowQuoteDecision: t.allowQuoteDecision,
        inboxRecord: inboxRecord ?? undefined,
        sequenceAuthority: {
          cancelVersion: sequence.cancelVersion,
          claimToken: sequence.claimToken,
          generation: sequence.generation,
          sequenceId: sequence.id,
        },
      });
  // Texto novo ou cancelamento durante a chamada à IA invalida esta geração —
  // verificação imediatamente antes do envio.
  const fresh = await ctx.prisma.botAiReplySequence.findUnique({
    select: { generation: true, claimToken: true, status: true },
    where: { id: sequence.id },
  });
  if (!sequenceClaimMatches(fresh, sequence)) {
    return {
      aiRepliesForSummary: conversation?.aiReplyCount ?? 0,
      interrupted: true,
      limitHandled: false,
    };
  }

  let limitHandled = false;
  let limitPausedAt: Date | undefined;
  let aiRepliesForSummary = conversation?.aiReplyCount ?? 0;
  const isAiReply = out.via !== "regra" && out.text.length > 0 && !t.silentSend;
  if (inboxRecord && isAiReply && !reserved) {
    const res = await applyConversationAiLimit(
      ctx,
      synthetic,
      out,
      inboxRecord.conversationId,
      aiRepliesForSummary,
      (limit, now) =>
        reserveSequenceSlot(
          ctx.prisma,
          sequence,
          out,
          inboxRecord.conversationId,
          limit,
          now
        )
    );
    aiRepliesForSummary = res.aiReplies;
    limitHandled = res.limitHandled;
    limitPausedAt = res.limitPausedAt;
  }
  return {
    aiRepliesForSummary,
    interrupted: false,
    limitHandled,
    limitPausedAt,
    out,
  };
}

/**
 * Processa uma sequência já reclamada pelo worker. A resposta conta UMA
 * vez no limite AT2 e passa pelo mesmo finalize/recibos das respostas
 * imediatas; o id sintético por geração é a chave idempotente da sequência.
 */
export async function processClaimedBotAiSequence(
  ctx: BotReplyCtx,
  sequence: ClaimedBotAiSequence,
  t: InboundTransport,
  beforeAiCall?: () => Promise<void>
): Promise<void> {
  const activeMessages = await restorableActiveSequenceMessages(ctx, sequence);
  let processedMessageIds = activeMessages.map((message) => message.id);
  const finish = (uncertainReply?: string) =>
    finishClaimedSequence(ctx, sequence, processedMessageIds, uncertainReply);
  const settle = (result: InboundResult) =>
    settleClaimedSequenceResult(ctx, sequence, result, processedMessageIds);
  // Quando todas as mensagens já foram submetidas mas o handoff ao staff
  // ficou pendente, a reentrega/recuperação tem de usar a última mensagem
  // coberta como contexto — sem compor nem enviar outra resposta ao cliente.
  const coveredMessages = sequence.messages.filter(
    (message) =>
      message.submittedGeneration != null || message.submittedExternalId != null
  );
  const contextMessages =
    activeMessages.length > 0 ? activeMessages : coveredMessages;
  const latest = contextMessages.at(-1);
  if (!latest) {
    await finish();
    return;
  }

  const conversation = await ctx.prisma.inboxConversation.findUnique({
    select: {
      aiPausedAt: true,
      aiReplyCount: true,
      escalatedAt: true,
      id: true,
    },
    where: {
      conversationKey:
        sequence.inboxConversationKey ?? sequence.conversationKey,
    },
  });
  const synthetic: InboundMessage = {
    createdAt: latest.messageCreatedAt.toISOString(),
    fromPhone: latest.senderPhone ?? sequence.phone,
    id: `bot-ai-sequence:${sequence.id}:${sequence.generation}`,
    messageType: "text",
    submissionMessageIds: processedMessageIds,
    text: latest.text,
  };
  const sequenceMessageIds = sequence.messages
    .map((m) => m.inboxMessageId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  const latestInboxId = latest.inboxMessageId ?? synthetic.id;
  const inboxRecord =
    ctx.inbox?.enabled && conversation
      ? {
          conversationId: conversation.id,
          excludeMessageIds: sequenceMessageIds,
          messageId: latestInboxId,
        }
      : null;

  const gate = await inboundReceiptGate({
    ctx,
    convState: conversation,
    inboxRecord,
    msg: synthetic,
    t,
  });
  if (gate.result) {
    await settle(gate.result);
    return;
  }
  if (activeMessages.length === 0) {
    // Sem trabalho por responder e sem recuperação reconhecida pelo recibo,
    // nunca se recompõe texto a partir de mensagens já cobertas.
    await finish();
    return;
  }
  const priorBlocker = await assertPriorSequenceSubmissionResolved({
    conversation: conversation ?? null,
    ctx,
    inboxRecord,
    sequence,
    t,
  });
  if (priorBlocker === "handoff") {
    // Um handoff por concluir não é uma tentativa nova de resposta ao
    // cliente: a pergunta nova fica pendente em backoff e não entra no
    // orçamento de esgotamento que apagaria o trabalho por responder.
    const retryMs = Math.min(60_000, 10_000 * sequence.attemptCount);
    await requeueBotAiSequenceAwaitingHandoff(ctx.prisma, {
      claimToken: sequence.claimToken,
      generation: sequence.generation,
      retryAt: new Date(Date.now() + retryMs),
      sequenceId: sequence.id,
    });
    return;
  }
  // Uma decisão commitada envia primeiro a confirmação obrigatória e só
  // cobre as mensagens da geração dessa decisão; perguntas mais novas ficam
  // pendentes para a passagem seguinte da sequência.
  const recoveredQuote = await recoverSequenceQuoteDecision({
    activeMessages,
    conversation: conversation ?? null,
    ctx,
    handoffRetry: gate.handoffRetry,
    inboxRecord,
    sequence,
    synthetic,
    t,
  });
  if (recoveredQuote.processedMessageIds) {
    processedMessageIds = recoveredQuote.processedMessageIds;
  }
  if (recoveredQuote.result) {
    await settle(recoveredQuote.result);
    return;
  }
  if (!deferredAiAvailable(conversation ?? null, ctx)) {
    await finish();
    return;
  }
  const prepared = await prepareSequenceReply({
    activeMessages,
    beforeAiCall,
    conversation: conversation ?? null,
    ctx,
    inboxRecord,
    sequence,
    synthetic,
    t,
  });
  if (prepared.interrupted) {
    await requeueInterruptedBotAiSequence(
      ctx.prisma,
      sequence.id,
      sequence.claimToken
    );
    return;
  }

  const result = await finalizeInboundReply({
    aiRepliesForSummary: prepared.aiRepliesForSummary,
    ctx,
    handoffRetry: gate.handoffRetry,
    inboxRecord,
    limitHandled: prepared.limitHandled,
    limitPausedAt: prepared.limitPausedAt,
    msg: synthetic,
    out: prepared.out,
    t,
  });

  await settle(result);
}

export async function retryClaimedBotAiSequence(
  prisma: PrismaClient,
  sequence: ClaimedBotAiSequence
) {
  if (sequence.attemptCount >= 5) {
    await exhaustBotAiSequenceGeneration(prisma, {
      claimToken: sequence.claimToken,
      generation: sequence.generation,
      sequenceId: sequence.id,
      // O snapshot inteiro é o trabalho esgotado. Mensagens que chegarem
      // depois do claim não constam deste array e sobrevivem na BD com orçamento próprio.
      exhaustedMessageIds: sequence.messages.map((message) => message.id),
    });
    return;
  }
  const retryMs = Math.min(60_000, 10_000 * sequence.attemptCount);
  await requeueBotAiSequence(prisma, {
    claimToken: sequence.claimToken,
    generation: sequence.generation,
    retryAt: new Date(Date.now() + retryMs),
    sequenceId: sequence.id,
  });
}

type AiSequenceClassification =
  | { kind: "deferred"; result: InboundResult }
  | { kind: "immediate"; out: BotReply }
  | { kind: "normal" };

/**
 * Decide se uma mensagem entra na espera da IA. A classificação usa uma
 * ronda rulesOnly da Cloud — nunca chama IA nem consome quota. Regras
 * determinísticas continuam imediatas; falha da Cloud cai no comportamento
 * anterior (resposta imediata) em vez de prender a mensagem numa fila.
 */
async function classifyMessageForAiSequence(args: {
  convState: { aiPausedAt: Date | null; aiReplyCount: number } | null;
  ctx: BotReplyCtx;
  handoffRetry: HandoffRetryState;
  inboxRecord: { conversationId: string; messageId: string } | null;
  isStop: boolean;
  msg: InboundMessage;
  t: InboundTransport;
}): Promise<AiSequenceClassification> {
  const { convState, ctx, handoffRetry, inboxRecord, isStop, msg, t } = args;
  const ai = ctx.ai;
  const waitSeconds = ai?.replyDebounceSeconds ?? 0;
  const aiOpen = Boolean(ai?.enabled && ai.modules.includes(ai.module));
  const text = (msg.text ?? "").trim();
  if (
    !(ai && aiOpen) ||
    waitSeconds <= 0 ||
    waitSeconds > 30 ||
    isStop ||
    convState?.aiPausedAt ||
    handoffRetry.pending ||
    handoffRetry.replyFailed ||
    t.silentSend ||
    msg.messageType !== "text" ||
    text.length === 0
  ) {
    return { kind: "normal" };
  }

  let countryCode: string;
  let cancelVersion: number;
  try {
    const settings = await ctx.prisma.shopSettings.findUnique({
      select: { countryCode: true },
      where: { id: "default" },
    });
    countryCode = settings?.countryCode ?? "PT";
    cancelVersion = await readCancellationVersion(
      ctx.prisma,
      ai.channel,
      msg.fromPhone,
      countryCode
    );
  } catch (err) {
    ctx.log.warn({ err }, "bot-ai-sequence: ordering marker unavailable");
    return { kind: "normal" };
  }
  const { customers, jobs } = await findCustomerJobs(ctx, msg.fromPhone);
  const customerName = customers[0]?.name ?? null;
  const toolCtx = buildToolCtx(ctx, ai, customers);
  const probe = await probeBotRules(toolCtx, ai, {
    channel: ai.channel,
    context: rulesContextInput(
      ctx,
      ai,
      msg,
      customerName,
      jobs,
      t.allowQuoteDecision
    ),
    phone: msg.fromPhone,
    userText: text,
  }).catch((err) => {
    ctx.log.warn({ err }, `${t.channelLabel}: classificação rulesOnly falhou`);
    return "failure" as const;
  });

  if (probe === "failure") {
    return { kind: "normal" };
  }
  if (probe !== "none") {
    const out = await replyFromCloudResult({
      allowQuoteDecision: t.allowQuoteDecision,
      ctx,
      customerName,
      customers,
      jobs,
      msg,
      plainText: t.plainText === true,
      res: probe,
    });
    return { kind: "immediate", out };
  }

  try {
    const sentAt = msg.sentAt ? new Date(msg.sentAt) : null;
    const createdAt =
      sentAt && !Number.isNaN(sentAt.getTime())
        ? sentAt
        : new Date(msg.createdAt);
    await enqueueBotAiSequenceMessage(ctx.prisma, {
      aiCloudAccount:
        ai.apiUrl && ai.cloudShopId
          ? botAiCloudPairingAccount(ai.apiUrl, ai.cloudShopId)
          : null,
      channel: ai.channel,
      countryCode,
      cancelVersion,
      debounceSeconds: waitSeconds,
      externalId: msg.id,
      inboxMessageId: inboxRecord?.messageId,
      messageCreatedAt: Number.isNaN(createdAt.getTime())
        ? new Date()
        : createdAt,
      phone: msg.fromPhone,
      replyRoute: t.replyRoute,
      text,
    });
  } catch (err) {
    ctx.log.warn({ err }, `${t.channelLabel}: sequência da IA falhou`);
    return { kind: "normal" };
  }

  const silent: BotReply = {
    customerName,
    escalate: false,
    jobId: null,
    text: "",
    via: "regra",
  };
  return {
    kind: "deferred",
    result: {
      reply: silent,
      sent: true,
    },
  };
}

async function composeAndFinalizeInbound(args: {
  convState: { aiPausedAt: Date | null; aiReplyCount: number } | null;
  ctx: BotReplyCtx;
  handoffRetry: HandoffRetryState;
  inboxRecord: { conversationId: string; messageId: string } | null;
  isStop: boolean;
  msg: InboundMessage;
  t: InboundTransport;
  withinLimit: boolean;
}): Promise<InboundResult> {
  const {
    convState,
    ctx,
    handoffRetry,
    inboxRecord,
    isStop,
    msg,
    t,
    withinLimit,
  } = args;
  const classified = await classifyMessageForAiSequence({
    convState,
    ctx,
    handoffRetry,
    inboxRecord,
    isStop,
    msg,
    t,
  });
  if (classified.kind === "deferred") {
    return classified.result;
  }
  const out =
    classified.kind === "immediate"
      ? classified.out
      : await composeReply(ctx, msg, t.plainText, {
          allowQuoteDecision: t.allowQuoteDecision,
          inboxRecord: inboxRecord ?? undefined,
          onAiStart: t.onAiStart,
        });
  if (isStop && !withinLimit) {
    out.text = "";
  }
  let limitHandled = false;
  let limitPausedAt: Date | undefined;
  let aiRepliesForSummary = convState?.aiReplyCount ?? 0;
  const isAiReply =
    out.via !== "regra" && out.text.length > 0 && !isStop && !t.silentSend;
  if (inboxRecord && isAiReply) {
    const res = await applyConversationAiLimit(
      ctx,
      msg,
      out,
      inboxRecord.conversationId,
      aiRepliesForSummary
    );
    aiRepliesForSummary = res.aiReplies;
    limitHandled = res.limitHandled;
    limitPausedAt = res.limitPausedAt;
  }
  return finalizeInboundReply({
    aiRepliesForSummary,
    ctx,
    handoffRetry,
    inboxRecord,
    limitHandled,
    limitPausedAt,
    msg,
    out,
    t,
  });
}

export async function handleInboundMessage(
  ctx: BotReplyCtx,
  msg: InboundMessage,
  t: InboundTransport
): Promise<InboundResult | null> {
  const pontoReply = await pontoClaimedReply(ctx, msg, t);
  if (pontoReply) {
    return pontoReply;
  }
  if (ctx.pontoOnly) {
    // O bot de clientes não responde nem regista neste modo, mas STOP/PARAR
    // continua a ser uma revogação legal de consentimento de contactos já
    // existentes — nunca pode ser engolido pela mudança de modo. A fila
    // diferida cancela-se na mesma transação; a confirmação fica suprimida.
    if (isStopText(msg.text ?? "")) {
      try {
        await revokeConsentAndCancelAiSequence(ctx, msg);
      } catch (err) {
        ctx.log.warn(
          { err },
          `${t.channelLabel}: revogação STOP em modo ponto falhou`
        );
        return stopCancellationRetryResult();
      }
    }
    return null;
  }
  const stop = await prepareStopRevocation(ctx, msg, t);
  if (stop.failure) {
    return stop.failure;
  }
  const isStop = stop.isStop;
  // §G — caixa de entrada: grava TODAS as mensagens inbound antes de
  // qualquer decisão. A mensagem floodada por rate-limit também fica
  // registada — o limite é sobre respostas, não sobre o que a loja vê.
  const inboxRecord = await recordInboundForChannel(ctx, msg, t);
  const convState =
    inboxRecord && !isStop
      ? await ctx.prisma.inboxConversation
          .findUnique({
            select: { aiPausedAt: true, aiReplyCount: true },
            where: { id: inboxRecord.conversationId },
          })
          .catch(() => null)
      : null;
  const gate = await inboundReceiptGate({
    convState,
    ctx,
    inboxRecord,
    msg,
    t,
  });
  if (gate.result) {
    return gate.result;
  }
  const handoffRetry = gate.handoffRetry;
  const recoveredQuote = isStop
    ? null
    : await recoverCommittedQuoteDecision({
        convState,
        ctx,
        handoffRetry,
        inboxRecord,
        msg,
        t,
      });
  if (recoveredQuote) {
    return recoveredQuote;
  }
  if (convState?.aiPausedAt && inboxRecord) {
    // Conversa assumida/pausada: a IA fica calada, mas um SIM/NÃO a um
    // orçamento por responder continua a ser registado (AT2b).
    return handlePausedConversationMessage(
      ctx,
      msg,
      t,
      inboxRecord.conversationId
    );
  }
  const withinLimit =
    handoffRetry.pending ||
    handoffRetry.replyFailed ||
    rateOk(msg.fromPhone, t.rateLimitPerHour);
  if (!(isStop || withinLimit)) {
    return null;
  }
  return composeAndFinalizeInbound({
    convState,
    ctx,
    handoffRetry,
    inboxRecord,
    isStop,
    msg,
    t,
    withinLimit,
  });
}
