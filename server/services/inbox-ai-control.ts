import { redactFreeText } from "../mcp/mask.js";
import type { DbClient } from "../repositories/types.js";
import { INBOX_STATUS_OPEN } from "./inbox.service.js";

export const DEFAULT_AI_MAX_REPLIES_PER_CONV = 15;
export const MIN_AI_MAX_REPLIES_PER_CONV = 3;
export const MAX_AI_MAX_REPLIES_PER_CONV = 50;
export const AI_REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;

export type ReplyLang = "en" | "es" | "fr" | "pt";
export type HandoffReason = "ai_escalation" | "ai_limit" | "customer_request";

const LIMIT_MESSAGES: Record<ReplyLang, string> = {
  en: "I'm going to pass your conversation to a colleague, who will reply as soon as possible.",
  es: "Voy a pasar su conversación a un compañero, que le responderá lo antes posible.",
  fr: "Je vais transférer votre conversation à un collègue, qui vous répondra dès que possible.",
  pt: "Vou passar a sua conversa a um colega, que lhe responde assim que possível.",
};

const REASON_LABELS: Record<HandoffReason, string> = {
  ai_escalation: "Passagem pela IA",
  ai_limit: "Limite de respostas da IA atingido",
  customer_request: "Pedido de atendimento humano",
};

const PT_HINT_RE =
  /[ãõç]|\b(olá|obrigad|não|está|quero|posso|reparação|orçamento|telemóvel|peça|quando)\b/gi;
const EN_HINT_RE =
  /\b(hello|hi|thanks|please|repair|screen|phone|ready|price|quote|speak|human|when|how)\b/gi;
const ES_HINT_RE =
  /[¿¡ñ]|\b(hola|gracias|quiero|puedo|reparación|presupuesto|teléfono|pieza|cuándo|cuánto)\b/gi;
const FR_HINT_RE =
  /\b(bonjour|salut|merci|réparation|devis|téléphone|écran|pièce|quand|combien|humain|parler)\b/gi;

const MAX_SNIPPET_LEN = 160;
const WHITESPACE_COLLAPSE_RE = /\s+/g;

export function clampAiMaxReplies(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_AI_MAX_REPLIES_PER_CONV;
  }
  return Math.min(
    MAX_AI_MAX_REPLIES_PER_CONV,
    Math.max(MIN_AI_MAX_REPLIES_PER_CONV, Math.floor(value))
  );
}

export function detectReplyLang(
  text: string | null | undefined,
  fallbackLocale?: string
): ReplyLang {
  const sample = (text ?? "").trim();
  if (sample) {
    const scores: Record<ReplyLang, number> = {
      en: (sample.match(EN_HINT_RE) ?? []).length,
      es: (sample.match(ES_HINT_RE) ?? []).length,
      fr: (sample.match(FR_HINT_RE) ?? []).length,
      pt: (sample.match(PT_HINT_RE) ?? []).length,
    };
    const best = Math.max(scores.pt, scores.en, scores.es, scores.fr);
    if (best > 0) {
      const winners = (Object.keys(scores) as ReplyLang[]).filter(
        (lang) => scores[lang] === best
      );
      if (winners.length === 1 && winners[0]) {
        return winners[0];
      }
    }
  }
  const base = (fallbackLocale ?? "pt").slice(0, 2).toLowerCase();
  if (base === "en" || base === "es" || base === "fr" || base === "pt") {
    return base;
  }
  return "pt";
}

export function limitReachedMessage(lang: ReplyLang): string {
  return LIMIT_MESSAGES[lang];
}

// AT2b — nota interna na conversa quando o SIM/NÃO de um orçamento é
// registado com a conversa assumida por um humano: visível para a
// equipa, na língua da interface da loja. Não é enviada ao cliente —
// a ele chega só a confirmação curta composta na Cloud.
const QUOTE_DECISION_NOTES: Record<
  ReplyLang,
  Record<"approve" | "reject", (jobCode: string) => string>
> = {
  en: {
    approve: (c) => `Quote ${c} approved by the customer (automatic reply).`,
    reject: (c) => `Quote ${c} rejected by the customer (automatic reply).`,
  },
  es: {
    approve: (c) =>
      `Presupuesto ${c} aprobado por el cliente (respuesta automática).`,
    reject: (c) =>
      `Presupuesto ${c} rechazado por el cliente (respuesta automática).`,
  },
  fr: {
    approve: (c) => `Devis ${c} approuvé par le client (réponse automatique).`,
    reject: (c) => `Devis ${c} refusé par le client (réponse automatique).`,
  },
  pt: {
    approve: (c) =>
      `Orçamento ${c} aprovado pelo cliente (resposta automática).`,
    reject: (c) =>
      `Orçamento ${c} recusado pelo cliente (resposta automática).`,
  },
};

/** Nota de equipa para uma decisão de orçamento registada em modo
 *  só-regras — a língua é a da interface da loja, não a do cliente. */
export function quoteDecisionNote(
  decision: "approve" | "reject",
  jobCode: string,
  locale?: string
): string {
  return QUOTE_DECISION_NOTES[detectReplyLang(null, locale)][decision](jobCode);
}

export function buildHandoffSummary(args: {
  aiReplies: number;
  jobCode?: string | null;
  lastMessage?: string | null;
  reason: HandoffReason;
}): string {
  const parts: string[] = [
    REASON_LABELS[args.reason],
    `Respostas da IA (24h): ${Math.max(0, args.aiReplies)}`,
  ];
  if (args.jobCode) {
    parts.push(`Reparação: ${args.jobCode}`);
  }
  const cleaned = (args.lastMessage ?? "")
    .replace(WHITESPACE_COLLAPSE_RE, " ")
    .trim();
  if (cleaned) {
    let snippet = cleaned;
    if (cleaned.length > MAX_SNIPPET_LEN) {
      const cut = cleaned.slice(0, MAX_SNIPPET_LEN - 1);
      const lastSpace = cut.lastIndexOf(" ");
      snippet = `${(lastSpace > MAX_SNIPPET_LEN / 2 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
    }
    parts.push(`Última mensagem: "${snippet}"`);
  }
  return parts.join(" · ");
}

export function maskHandoffSummary(
  summary: string | null | undefined,
  canSeePii: boolean
): string | null {
  if (!summary) {
    return null;
  }
  return canSeePii ? summary : redactFreeText(summary);
}

export async function claimAiReplySlot(
  prisma: Pick<DbClient, "$executeRaw">,
  conversationId: string,
  limit: number,
  now = new Date()
): Promise<boolean> {
  const safeLimit = clampAiMaxReplies(limit);
  const cutoff = new Date(now.getTime() - AI_REPLY_WINDOW_MS);
  const affected = await prisma.$executeRaw`
    UPDATE "inbox_conversations"
    SET
      "aiReplyCount" = CASE
        WHEN "aiReplyWindowStart" IS NULL OR "aiReplyWindowStart" <= ${cutoff}
        THEN 1
        ELSE "aiReplyCount" + 1
      END,
      "aiReplyWindowStart" = CASE
        WHEN "aiReplyWindowStart" IS NULL OR "aiReplyWindowStart" <= ${cutoff}
        THEN ${now}
        ELSE "aiReplyWindowStart"
      END
    WHERE "id" = ${conversationId}
      AND "aiPausedAt" IS NULL
      AND (
        "aiReplyWindowStart" IS NULL
        OR "aiReplyWindowStart" <= ${cutoff}
        OR "aiReplyCount" < ${safeLimit}
      )
  `;
  return Number(affected) > 0;
}

export async function tryTriggerLimitHandoff(
  prisma: DbClient,
  conversationId: string,
  limit: number,
  summary: string,
  now = new Date()
): Promise<boolean> {
  const safeLimit = clampAiMaxReplies(limit);
  const cutoff = new Date(now.getTime() - AI_REPLY_WINDOW_MS);
  const res = await prisma.inboxConversation.updateMany({
    data: {
      aiPausedAt: now,
      escalatedAt: now,
      handoffSummary: summary,
      status: INBOX_STATUS_OPEN,
    },
    where: {
      aiPausedAt: null,
      aiReplyCount: { gte: safeLimit },
      aiReplyWindowStart: { gt: cutoff },
      id: conversationId,
    },
  });
  return res.count === 1;
}

export async function rollbackFailedLimitHandoff(
  prisma: DbClient,
  conversationId: string,
  pausedAt: Date
): Promise<void> {
  await prisma.inboxConversation
    .updateMany({
      data: {
        aiPausedAt: null,
        escalatedAt: null,
        handoffSummary: null,
      },
      where: {
        aiPausedAt: pausedAt,
        id: conversationId,
      },
    })
    .catch(() => undefined);
}

export async function takeoverConversation(
  prisma: DbClient,
  conversationId: string,
  userId: string,
  now = new Date()
): Promise<boolean> {
  const res = await prisma.inboxConversation.updateMany({
    data: {
      aiPausedAt: now,
      assignedToId: userId,
      status: INBOX_STATUS_OPEN,
    },
    where: { id: conversationId },
  });
  return res.count > 0;
}

export async function releaseConversationToAi(
  prisma: DbClient,
  conversationId: string
): Promise<boolean> {
  const res = await prisma.inboxConversation.updateMany({
    data: {
      aiPausedAt: null,
      aiReplyCount: 0,
      aiReplyWindowStart: null,
      assignedToId: null,
      escalatedAt: null,
      handoffSummary: null,
    },
    where: { id: conversationId },
  });
  return res.count > 0;
}
