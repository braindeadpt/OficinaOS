import {
  CashSessionStatus,
  Prisma,
  type PrismaClient,
} from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import type { Scope } from "@shared/types/dashboard";
import type {
  CashReportDTO,
  CashSessionCounted,
  CashSessionDTO,
} from "@shared/types/reports";
import type { DbClient } from "../repositories/types.js";
import { dayRange, todayRange, toMoney } from "../utils/time-range.js";
import {
  computeCashReport,
  enrichWithCashSession,
} from "./cash-report.service.js";

type Db = DbClient;

interface CashSessionRow {
  cashDivergence: Prisma.Decimal | null;
  closedAt: Date | null;
  closedBy: { id: string; name: string; username: string } | null;
  countedCash: Prisma.Decimal | null;
  countedNonCash: Prisma.Decimal | null;
  countedTotalCollected: Prisma.Decimal | null;
  day: Date;
  id: string;
  note: string | null;
  openedAt: Date;
  openedBy: { id: string; name: string; username: string };
  reopenCount: number;
  report: unknown;
  signatureDataUrl: string | null;
  status: CashSessionStatus;
  timezone: string;
}

function userName(u: { name: string; username: string }): string {
  return u.name || u.username;
}

function toNumber(
  d: Prisma.Decimal | number | null | undefined
): number | null {
  return d === null || d === undefined ? null : toMoney(Number(d));
}

function toCounted(row: CashSessionRow): CashSessionCounted {
  return {
    cash: toNumber(row.countedCash),
    nonCash: toNumber(row.countedNonCash),
    totalCollected: toNumber(row.countedTotalCollected),
  };
}

function normalizeReport(report: unknown): CashReportDTO {
  // OPEN sessions carry an empty JSON object until first close; CLOSED ones
  // always hold a full snapshot. Guard against unexpected shapes.
  return (report && typeof report === "object" ? report : {}) as CashReportDTO;
}

function toSessionDTO(row: CashSessionRow): CashSessionDTO {
  return {
    id: row.id,
    day: row.day.toISOString(),
    timezone: row.timezone,
    status: row.status === CashSessionStatus.CLOSED ? "CLOSED" : "OPEN",
    openedBy: { id: row.openedBy.id, name: userName(row.openedBy) },
    openedAt: row.openedAt.toISOString(),
    closedBy: row.closedBy
      ? { id: row.closedBy.id, name: userName(row.closedBy) }
      : null,
    closedAt: row.closedAt ? row.closedAt.toISOString() : null,
    reopenCount: row.reopenCount,
    report: normalizeReport(row.report),
    counted: toCounted(row),
    divergence: { cash: toNumber(row.cashDivergence) },
    note: row.note,
    signatureDataUrl: row.signatureDataUrl,
  };
}

/**
 * The unique key is (day, timezone): the midnight timestamp alone is
 * ambiguous because DST shifts can produce the same UTC instant for
 * different local days. Sessions are always looked up within the
 * shop's current timezone so the key stays stable.
 */
async function findForDay(
  prisma: Db,
  day: Date,
  timezone: string
): Promise<CashSessionRow | null> {
  const row = await prisma.cashSession.findUnique({
    where: { day_timezone: { day, timezone } },
    include: {
      openedBy: { select: { id: true, name: true, username: true } },
      closedBy: { select: { id: true, name: true, username: true } },
    },
  });
  return row ?? null;
}

/**
 * Returns the formal cash session for the caller's shop-local day,
 * implicitly opening one on first access. The session record exists so
 * the day can be closed (cash count + signature) and reopened with a
 * full audit trail (who, when, how many times).
 */
export async function getSessionForDay(
  prisma: PrismaClient,
  scope: Scope,
  now: Date = new Date()
): Promise<CashSessionDTO> {
  const range = todayRange(scope.shopTz, now);
  const db = prisma as unknown as Db;

  const existing = await findForDay(db, range.start, scope.shopTz);
  if (existing) {
    return toSessionDTO(existing);
  }

  // Transição de fuso a meio do dia: a chave (dia, fuso) muda com o fuso
  // novo e o dia apareceria aberto mesmo já tendo sido fechado no fuso
  // anterior. Se há uma sessão recente cujo dia civil (no fuso em que foi
  // aberta) é o dia civil de hoje no fuso atual, é essa a sessão do dia —
  // preserva-se com os limites com que foi aberta até ao próximo dia
  // operacional, nunca se abre uma segunda.
  const todayCivil = dayRange(scope.shopTz, now).date;
  const recent = await db.cashSession.findMany({
    include: {
      openedBy: { select: { id: true, name: true, username: true } },
      closedBy: { select: { id: true, name: true, username: true } },
    },
    orderBy: { day: "desc" },
    where: {
      day: { gte: new Date(range.start.getTime() - 48 * 3_600_000) },
    },
    take: 10,
  });
  const transitional = recent.find(
    (row) => dayRange(row.timezone, row.day).date === todayCivil
  );
  if (transitional) {
    return toSessionDTO(transitional);
  }

  try {
    const created = await db.cashSession.create({
      data: {
        day: range.start,
        timezone: scope.shopTz,
        report: {} as Prisma.InputJsonValue,
        openedById: scope.userId,
      },
      include: {
        openedBy: { select: { id: true, name: true, username: true } },
        closedBy: { select: { id: true, name: true, username: true } },
      },
    });
    return toSessionDTO(created);
  } catch (err) {
    // Two owners opening the day at once: the unique key arbitrated.
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      const winner = await findForDay(db, range.start, scope.shopTz);
      if (winner) {
        return toSessionDTO(winner);
      }
    }
    throw err;
  }
}

/**
 * Report interval for a session: the civil day it was opened under, in its
 * own timezone — never "today at closing time", which after midnight in
 * that zone is already the next (empty) day. The start is clipped to the
 * end of the most recently closed overlapping session: when the timezone
 * changes mid-stream, the new session's civil day can reach back before
 * the previous session ended, and without the clip payments in the
 * overlap would be counted in both frozen reports.
 */
async function sessionReportRange(
  db: Db,
  session: CashSessionDTO
): Promise<{ start: Date; end: Date }> {
  const range = todayRange(session.timezone, new Date(session.day));
  const recentClosed = await db.cashSession.findMany({
    orderBy: { day: "desc" },
    take: 5,
    where: {
      day: { lt: range.end },
      id: { not: session.id },
      status: CashSessionStatus.CLOSED,
    },
  });
  // Tiling com a sessão fechada mais recente: se fechou dentro do
  // intervalo, corta a sobreposição; se fechou pouco antes do início
  // (mudança de fuso a meio do dia), estende o início para trás para
  // nenhum pagamento ficar fora dos dois fechos. A janela de 26h cobre
  // qualquer transição de fuso sem varrer fins de semana (48h+) em que
  // a loja esteve mesmo fechada.
  const TILE_WINDOW_MS = 26 * 3_600_000;
  let nearest: { end: Date; tz: string } | null = null;
  let clipped = false;
  for (const row of recentClosed) {
    const end = todayRange(row.timezone, row.day).end;
    if (end > range.start && end < range.end) {
      range.start = end;
      clipped = true;
      break;
    }
    if (
      end <= range.start &&
      range.start.getTime() - end.getTime() < TILE_WINDOW_MS &&
      (!nearest || end > nearest.end)
    ) {
      nearest = { end, tz: row.timezone };
    }
  }
  // A extensão para trás aplica-se apenas quando o fecho MAIS RECENTE antes
  // do início é de um fuso diferente (transição de fuso a meio do dia).
  // No mesmo fuso os dias civis já encostam certos: se o fecho mais
  // recente é contíguo não há nada a fazer, e se há um intervalo é porque
  // a loja saltou um fecho — a sessão anterior continua aberta e é dona
  // desses pagamentos. Ignorar os fechos do mesmo fuso aqui (em vez de
  // os considerar como referência) fazia o segundo dia com o fuso novo
  // recuar até ao fecho no fuso antigo e contar a véspera em duplicado.
  if (!clipped && nearest && nearest.tz !== session.timezone) {
    range.start = nearest.end;
  }
  return range;
}

export interface CloseCashSessionData {
  countedCash: number;
  countedNonCash?: number;
  countedTotalCollected?: number;
  note?: string;
  signatureDataUrl?: string;
}

/**
 * Closes the shop-local day: freezes the system report into the session
 * and records the counted cash, the divergence (counted − system) and an
 * optional signature. Idempotent-unfriendly on purpose: an already closed
 * day must be reopened explicitly first.
 */
export async function closeCashSession(
  prisma: PrismaClient,
  scope: Scope,
  data: CloseCashSessionData,
  now: Date = new Date()
): Promise<CashSessionDTO> {
  const session = await getSessionForDay(prisma, scope, now);

  if (session.status === "CLOSED") {
    throw new AppError("CASH_SESSION_ALREADY_CLOSED");
  }

  const db = prisma as unknown as Db;
  const reportRange = await sessionReportRange(db, session);
  const report = await computeCashReport(
    prisma,
    scope,
    session.timezone,
    now,
    reportRange
  );
  const cashDivergence = toMoney(data.countedCash - report.summary.cashTotal);

  const updated = await db.cashSession.update({
    // Pelo id, não pela chave (dia, fuso): numa transição de fuso a sessão
    // do dia pode ter sido aberta com o fuso anterior.
    where: { id: session.id },
    data: {
      status: CashSessionStatus.CLOSED,
      report: report as unknown as Prisma.InputJsonValue,
      countedCash: data.countedCash,
      countedNonCash: data.countedNonCash ?? null,
      countedTotalCollected: data.countedTotalCollected ?? null,
      cashDivergence,
      note: data.note ?? null,
      signatureDataUrl: data.signatureDataUrl ?? null,
      closedById: scope.userId,
      closedAt: now,
    },
    include: {
      openedBy: { select: { id: true, name: true, username: true } },
      closedBy: { select: { id: true, name: true, username: true } },
    },
  });
  return toSessionDTO(updated);
}

/**
 * Reopens a closed day so late corrections can be entered. The previous
 * signature is wiped (it no longer reflects the ledger) and the reopen is
 * counter-marked on the session — permanently visible in the audit trail.
 */
export async function reopenCashSession(
  prisma: PrismaClient,
  scope: Scope,
  now: Date = new Date()
): Promise<CashSessionDTO> {
  const session = await getSessionForDay(prisma, scope, now);

  if (session.status === "OPEN") {
    throw new AppError("CASH_SESSION_NOT_CLOSED");
  }

  const db = prisma as unknown as Db;
  const updated = await db.cashSession.update({
    where: { id: session.id },
    data: {
      status: CashSessionStatus.OPEN,
      reopenCount: { increment: 1 },
      countedCash: null,
      countedNonCash: null,
      countedTotalCollected: null,
      cashDivergence: null,
      note: null,
      signatureDataUrl: null,
      closedById: null,
      closedAt: null,
    },
    include: {
      openedBy: { select: { id: true, name: true, username: true } },
      closedBy: { select: { id: true, name: true, username: true } },
    },
  });
  return toSessionDTO(updated);
}

/**
 * Read-model used by the reports UI: today's session (auto-opened) plus
 * the live report figures. While OPEN the report is recomputed on every
 * read; after CLOSE the frozen snapshot in the session row wins.
 */
export async function getSessionWithReport(
  prisma: PrismaClient,
  scope: Scope,
  now: Date = new Date()
): Promise<CashSessionDTO & { liveReport: CashReportDTO }> {
  const session = await getSessionForDay(prisma, scope, now);
  // Mesmo intervalo do fecho — senão o utilizador vê uns totais ao vivo
  // e grava outros.
  const dbLive = prisma as unknown as Db;
  const liveReport = await computeCashReport(
    prisma,
    scope,
    session.timezone,
    now,
    await sessionReportRange(dbLive, session)
  );
  // session.report is the frozen snapshot once CLOSED and empty-ish while
  // OPEN; the UI compares it against liveReport to show live vs frozen.
  return enrichWithCashSession(session, liveReport);
}
