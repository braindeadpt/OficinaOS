import type {
  Prisma,
  TimeEntryDecision,
  TimeEntryStatus,
  TimeEntryType,
} from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import type {
  PontoEffectiveStatus,
  PontoEntriesResponse,
  PontoEntryDTO,
  PontoEntryType,
  PontoHoursResponse,
  PontoMissingExitDTO,
  PontoNowState,
  PontoNowUserDTO,
  PontoPendingEntryDTO,
  PontoProofs,
  PontoUserDayHoursDTO,
} from "@shared/types/ponto";
import type { DbClient } from "../repositories/types.js";
import { dayRange, localDayRange, todayRange } from "../utils/time-range.js";

/**
 * Painel "Livro de Ponto" — leitura e escritas manuais sobre
 * time_entries/time_entry_validations.
 *
 * STATUS EFETIVO (append-only): entry.status é a avaliação da máquina e
 * nunca muda; a decisão da validação MAIS RECENTE sobrepõe-na. Uma entry
 * que é alvo de uma correção (correctsId) sai dos cálculos — a linha de
 * correção entra no fluxo como um evento normal na sua própria hora.
 * Registos com status efetivo RECUSADO também não contam para horas,
 * estado atual nem saídas em falta (foram rejeitados por um humano).
 */

const ENTRY_INCLUDE = {
  corrects: { select: { at: true, id: true, type: true } },
  corrections: {
    orderBy: [{ at: "desc" }, { id: "desc" }],
    select: { at: true, id: true, type: true },
    take: 1,
  },
  createdBy: { select: { id: true, name: true, username: true } },
  user: {
    select: { id: true, name: true, phoneE164: true, username: true },
  },
  validations: {
    orderBy: [{ at: "desc" }, { id: "desc" }],
    select: {
      at: true,
      byUser: { select: { name: true, username: true } },
      decision: true,
      id: true,
      note: true,
    },
  },
} satisfies Prisma.TimeEntryInclude;

type EntryRow = Prisma.TimeEntryGetPayload<{ include: typeof ENTRY_INCLUDE }>;

export interface PontoRange {
  end: Date;
  fromDate: string;
  start: Date;
  toDate: string;
}

const DEFAULT_RANGE_DAYS = 30;

function ymdOf(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** from/to são dias civis da loja (YYYY-MM-DD). Defaults: últimos 30 dias. */
export function resolvePontoRange(
  from: string | undefined,
  to: string | undefined,
  tz: string
): PontoRange {
  const today = dayRange(tz).date;
  const toDate = to ?? today;
  const fromDate =
    from ??
    ymdOf(
      new Date(
        Date.parse(`${toDate}T00:00:00Z`) - DEFAULT_RANGE_DAYS * 86_400_000
      )
    );
  return {
    end: localDayRange(tz, toDate).end,
    fromDate,
    start: localDayRange(tz, fromDate).start,
    toDate,
  };
}

// Formatadores Intl são caros de construir — o agrupamento por dia
// chama localDateKey por cada picagem (2× por consulta), por isso os
// formatadores ficam em cache por fuso em vez de criados por chamada.
const DTF_CACHE = new Map<string, Intl.DateTimeFormat>();

function cachedDtf(
  cacheKey: string,
  locale: string,
  options: Intl.DateTimeFormatOptions
): Intl.DateTimeFormat {
  let fmt = DTF_CACHE.get(cacheKey);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, options);
    DTF_CACHE.set(cacheKey, fmt);
  }
  return fmt;
}

/** "YYYY-MM-DD" do instante no fuso da loja (mesmo truque de customer-job-view). */
export function localDateKey(tz: string, d: Date): string {
  return cachedDtf(`date|${tz}`, "en-CA", { timeZone: tz }).format(d);
}

function localMinutesOfDay(tz: string, d: Date): number {
  const parts = cachedDtf(`minutes|${tz}`, "en-US", {
    hour: "2-digit",
    hour12: false,
    minute: "2-digit",
    timeZone: tz,
  }).formatToParts(d);
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  const hour = get("hour") % 24;
  return hour * 60 + get("minute");
}

/** "HH:MM" → minutos desde a meia-noite; null se inválido. */
function scheduleMinutes(hhmm: string | null | undefined): number | null {
  if (!hhmm) {
    return null;
  }
  const [h, m] = hhmm.split(":").map(Number);
  if (!(Number.isInteger(h) && Number.isInteger(m))) {
    return null;
  }
  return h * 60 + m;
}

export function effectiveStatusOf(entry: {
  status: TimeEntryStatus;
  validations: { decision: TimeEntryDecision }[];
}): PontoEffectiveStatus {
  return entry.validations[0]?.decision ?? entry.status;
}

/** Uma entry "substituída" por correção não entra nos cálculos. */
export function isSuperseded(entry: { corrections: unknown[] }): boolean {
  return entry.corrections.length > 0;
}

/**
 * Entries que contam para estado/horas/saídas em falta: não substituídas
 * por correção e sem rejeição humana. Ordenadas por `at` ascendente.
 * Tipo estrutural mínimo — não exige o payload completo do Prisma.
 */
export function usableEntries<
  T extends {
    at: Date;
    corrections: unknown[];
    status: TimeEntryStatus;
    type: TimeEntryType;
    validations: { decision: TimeEntryDecision }[];
  },
>(entries: T[]): T[] {
  return entries
    .filter((e) => !isSuperseded(e) && effectiveStatusOf(e) !== "RECUSADO")
    .sort((a, b) => a.at.getTime() - b.at.getTime());
}

function toDTO(entry: EntryRow): PontoEntryDTO {
  return {
    at: entry.at.toISOString(),
    corrects: entry.corrects
      ? {
          at: entry.corrects.at.toISOString(),
          id: entry.corrects.id,
          type: entry.corrects.type,
        }
      : null,
    correctsId: entry.correctsId,
    correctedBy: entry.corrections[0]
      ? {
          at: entry.corrections[0].at.toISOString(),
          id: entry.corrections[0].id,
          type: entry.corrections[0].type,
        }
      : null,
    createdAt: entry.createdAt.toISOString(),
    createdByName: entry.createdBy?.name || entry.createdBy?.username || null,
    effectiveStatus: effectiveStatusOf(entry),
    hasCorrection: isSuperseded(entry),
    id: entry.id,
    proofs: (entry.proofs ?? {}) as PontoProofs,
    reason: entry.reason,
    status: entry.status,
    transport: entry.transport,
    type: entry.type,
    user: entry.user,
    validations: entry.validations.map((v) => ({
      at: v.at.toISOString(),
      byUserName: v.byUser.name || v.byUser.username,
      decision: v.decision,
      id: v.id,
      note: v.note,
    })),
  };
}

async function findEntries(
  prisma: DbClient,
  where: Prisma.TimeEntryWhereInput,
  order: Prisma.TimeEntryOrderByWithRelationInput[] = [
    { at: "desc" },
    { id: "desc" },
  ]
): Promise<EntryRow[]> {
  return await prisma.timeEntry.findMany({
    include: ENTRY_INCLUDE,
    orderBy: order,
    where,
  });
}

// ── GET /now ────────────────────────────────────────────────────────────

const NOW_STATE_ORDER: Record<PontoNowState, number> = {
  a_trabalhar: 0,
  em_pausa: 1,
  saiu: 2,
  sem_registo: 3,
};

export async function listNow(
  prisma: DbClient,
  tz: string
): Promise<PontoNowUserDTO[]> {
  const today = todayRange(tz);
  const [users, entries] = await Promise.all([
    prisma.user.findMany({
      orderBy: { name: "asc" },
      select: { id: true, name: true, phoneE164: true, username: true },
      where: { pontoEnabled: true },
    }),
    findEntries(prisma, {
      at: { gte: today.start, lt: today.end },
    }),
  ]);

  const byUser = new Map<string, EntryRow[]>();
  for (const e of entries) {
    const list = byUser.get(e.userId) ?? [];
    list.push(e);
    byUser.set(e.userId, list);
  }

  const items: PontoNowUserDTO[] = users.map((u) => {
    const usable = usableEntries(byUser.get(u.id) ?? []);
    const last = usable.at(-1);
    let state: PontoNowState = "sem_registo";
    if (last) {
      if (last.type === "PAUSA") {
        state = "em_pausa";
      } else if (last.type === "SAIDA") {
        state = "saiu";
      } else {
        state = "a_trabalhar";
      }
    }
    return {
      lastAt: last?.at.toISOString() ?? null,
      lastEntryId: last?.id ?? null,
      lastType: last?.type ?? null,
      name: u.name || u.username,
      phoneE164: u.phoneE164,
      state,
      userId: u.id,
    };
  });

  return items.sort(
    (a, b) =>
      NOW_STATE_ORDER[a.state] - NOW_STATE_ORDER[b.state] ||
      a.name.localeCompare(b.name)
  );
}

// ── GET /entries ────────────────────────────────────────────────────────

export async function listEntries(
  prisma: DbClient,
  range: PontoRange,
  query: {
    limit: number;
    offset: number;
    status?: PontoEffectiveStatus;
    userId?: string;
  }
): Promise<PontoEntriesResponse> {
  const rows = await findEntries(prisma, {
    at: { gte: range.start, lt: range.end },
    ...(query.userId ? { userId: query.userId } : {}),
  });

  const filtered = query.status
    ? rows.filter((e) => effectiveStatusOf(e) === query.status)
    : rows;
  const total = filtered.length;
  const page = filtered.slice(query.offset, query.offset + query.limit);

  return {
    items: page.map(toDTO),
    limit: query.limit,
    offset: query.offset,
    total,
  };
}

// ── GET /pending ────────────────────────────────────────────────────────

export async function listPending(
  prisma: DbClient
): Promise<PontoPendingEntryDTO[]> {
  // status POR_VALIDAR na máquina e ainda sem qualquer validação —
  // uma vez validada (aprovada ou recusada) deixa de estar pendente.
  // Linha já corrigida (a correção é outra entrada — aprovada ou ela
  // própria na fila) também sai: validá-la já não muda o apuramento.
  const rows = await findEntries(
    prisma,
    {
      corrections: { none: {} },
      status: "POR_VALIDAR",
      validations: { none: {} },
    },
    [{ at: "asc" }, { id: "asc" }]
  );

  return rows.map(toDTO);
}

// ── GET /decided ────────────────────────────────────────────────────────

/** Decisões dos últimos 7 dias — a recusa é reversível (decisão do
 *  produto): sem esta lista a linha decidida desaparecia do painel e a
 *  re-aprovação que a API aceita era inatingível. Mais recente primeiro,
 *  limite 50; linhas já substituídas por correção ficam de fora — mudar
 *  a decisão sobre elas já não muda o apuramento. */
export async function listRecentDecisions(
  prisma: DbClient,
  now = new Date()
): Promise<PontoPendingEntryDTO[]> {
  const since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const rows = await findEntries(
    prisma,
    {
      corrections: { none: {} },
      validations: { some: { at: { gte: since } } },
    },
    [{ at: "desc" }, { id: "desc" }]
  );
  // Ordena pelo instante da DECISÃO mais recente, não da picagem —
  // por `at` uma decisão acabada de tomar sobre uma picagem antiga
  // ficava enterrada (ou fora do corte de 50) e o gestor não a
  // conseguia reverter.
  const recent = rows
    .filter((e) => (e.validations[0]?.at.getTime() ?? 0) >= since.getTime())
    .sort(
      (a, b) =>
        (b.validations[0]?.at.getTime() ?? 0) -
        (a.validations[0]?.at.getTime() ?? 0)
    )
    .slice(0, 50);

  return recent.map(toDTO);
}

// ── POST /entries/:id/validate ──────────────────────────────────────────

export async function createValidation(
  prisma: DbClient,
  entryId: string,
  actorId: string,
  decision: TimeEntryDecision,
  note: string | null | undefined
) {
  const entry = await prisma.timeEntry.findUnique({
    select: { id: true },
    where: { id: entryId },
  });
  if (!entry) {
    throw new AppError("NOT_FOUND");
  }
  return await prisma.timeEntryValidation.create({
    data: {
      at: new Date(),
      byUserId: actorId,
      decision,
      entryId,
      ...(note ? { note } : {}),
    },
    select: {
      at: true,
      byUser: { select: { name: true, username: true } },
      decision: true,
      id: true,
      note: true,
    },
  });
}

// ── POST /entries (registo manual do gestor) ────────────────────────────

export async function createManualEntry(
  prisma: DbClient,
  actorId: string,
  input: {
    at: string;
    correctsId?: string;
    reason?: string;
    type: TimeEntryType;
    userId: string;
  }
) {
  const user = await prisma.user.findUnique({
    select: { id: true },
    where: { id: input.userId },
  });
  if (!user) {
    throw new AppError("USER_NOT_FOUND");
  }

  const at = new Date(input.at);
  if (Number.isNaN(at.getTime())) {
    throw new AppError("VALIDATION_ERROR", {
      errors: { at: ["validations.invalid_date"] },
    });
  }
  if (at.getTime() > Date.now()) {
    throw new AppError("VALIDATION_ERROR", {
      errors: { at: ["validations.ponto_at_future"] },
    });
  }

  if (input.correctsId) {
    const target = await prisma.timeEntry.findUnique({
      select: { id: true, userId: true },
      where: { id: input.correctsId },
    });
    if (!target) {
      throw new AppError("NOT_FOUND");
    }
    // Uma correção só faz sentido sobre um registo da mesma pessoa.
    if (target.userId !== input.userId) {
      throw new AppError("VALIDATION_ERROR", {
        errors: { correctsId: ["validations.ponto_corrects_other_user"] },
      });
    }
  }

  const created = await prisma.timeEntry.create({
    data: {
      at,
      createdById: actorId,
      proofs: { manual: true },
      reason: input.reason ?? null,
      status: "APROVADO",
      transport: "MANUAL",
      type: input.type,
      userId: input.userId,
      ...(input.correctsId ? { correctsId: input.correctsId } : {}),
    },
    select: { id: true },
  });

  const row = await findEntries(prisma, { id: created.id });
  const dto = row[0] ? toDTO(row[0]) : null;
  return { entry: dto };
}

// ── Agregação por utilizador×dia (horas / esquecimentos / exportar) ─────
//
// Os eventos são primeiro emparelhados em intervalos trabalhados
// (ENTRADA/VOLTEI → PAUSA/SAIDA) e só depois repartidos pelas fronteiras
// dos dias civis da loja. Dividir os eventos por dia ANTES de emparelhar
// perdia as horas de turnos que atravessam a meia-noite: a saída do dia
// seguinte não encontrava a entrada aberta do dia anterior.

/**
 * Projeção leve para os cálculos — chega para o status efetivo e para
 * detectar correções, sem os joins de user/createdBy/corrects que o DTO
 * precisa. O histórico completo por trabalhador é lido, porque o estado
 * "turno aberto" no início do período depende de eventos anteriores.
 */
const COMPUTE_INCLUDE = {
  corrections: { select: { id: true }, take: 1 },
  corrects: { select: { at: true, proofs: true } },
  validations: {
    orderBy: [{ at: "desc" }, { id: "desc" }],
    select: { decision: true },
    take: 1,
  },
} satisfies Prisma.TimeEntryInclude;

type ComputeRow = Prisma.TimeEntryGetPayload<{
  include: typeof COMPUTE_INCLUDE;
}>;

async function findComputeEntries(
  prisma: DbClient,
  where: Prisma.TimeEntryWhereInput
): Promise<ComputeRow[]> {
  return await prisma.timeEntry.findMany({
    include: COMPUTE_INCLUDE,
    orderBy: [{ at: "asc" }, { id: "asc" }],
    where,
  });
}

/** distinct userId com eventos em [start,end) — barato, sem joins. */
async function findUserIdsInRange(
  prisma: DbClient,
  range: PontoRange,
  userId: string | undefined
): Promise<string[]> {
  const rows = await prisma.timeEntry.findMany({
    distinct: ["userId"],
    select: { userId: true },
    where: {
      at: { gte: range.start, lt: range.end },
      ...(userId ? { userId } : {}),
    },
  });
  return rows.map((r) => r.userId);
}

interface WorkInterval {
  endMs: number;
  startMs: number;
}

/**
 * Emparelha os eventos utilizáveis de UM trabalhador em intervalos
 * [abertura → fecho). Um intervalo ainda aberto conta só até ao fim do
 * dia civil em que abriu (ou até agora, se esse dia ainda não acabou):
 * uma saída esquecida não pode inflar todos os dias seguintes até que
 * alguém registe a correção — os dias intermédios sem eventos continuam
 * sem linha, como antes.
 *
 * Uma abertura (ENTRADA/VOLTEI) JÁ NOUTRO dia civil com o turno ainda
 * aberto fecha o intervalo anterior no fim do dia em que ele abriu: o
 * trabalhador esqueceu-se de picar a saída e voltou no dia seguinte,
 * não é um turno overnight. Sem este corte a SAIDA seguinte fechava o
 * turno antigo e contava também as horas antes da nova ENTRADA.
 */
function pairWorkIntervals(
  usable: ComputeRow[],
  tz: string,
  now: Date
): WorkInterval[] {
  const intervals: WorkInterval[] = [];
  let open: { atMs: number; entry: ComputeRow } | null = null;
  for (const e of usable) {
    if (e.type === "ENTRADA" || e.type === "VOLTEI") {
      if (open) {
        // Abertura noutro dia civil com o turno ainda aberto. As
        // fronteiras de dia só se calculam nesta via — fechada por
        // PAUSA/SAIDA ou no rabo final, a comparação de dias civis
        // (formatador em cache) chega para detetar a mudança.
        const openDay = localDateKey(tz, open.entry.at);
        if (localDateKey(tz, e.at) !== openDay) {
          intervals.push({
            endMs: localDayRange(tz, openDay).end.getTime(),
            startMs: open.atMs,
          });
          open = null;
        }
      }
      // A primeira abertura ganha; entradas/voltas duplicadas no mesmo
      // dia civil não reiniciam o intervalo.
      open ??= { atMs: e.at.getTime(), entry: e };
      continue;
    }
    // PAUSA e SAIDA fecham o intervalo aberto — só no MESMO dia civil.
    // Um fecho noutro dia civil nunca emparelha (decisão do dono,
    // 2026-11-25, alinhada com o §2.2: entradas não atravessam a
    // meia-noite): o turno corta no fim do dia em que abriu e o dia fica
    // esquecimento para o gestor fechar à mão — sem este corte a SAIDA
    // de terça fechava a ENTRADA de segunda e contava a noite (~33 h).
    if (open) {
      const openDay = localDateKey(tz, open.entry.at);
      const endMs =
        localDateKey(tz, e.at) === openDay
          ? e.at.getTime()
          : localDayRange(tz, openDay).end.getTime();
      intervals.push({ endMs, startMs: open.atMs });
      open = null;
    }
  }
  if (open) {
    intervals.push({
      endMs: Math.min(
        now.getTime(),
        localDayRange(tz, localDateKey(tz, open.entry.at)).end.getTime()
      ),
      startMs: open.atMs,
    });
  }
  return intervals;
}

/** Minutos de [dayStart,dayEnd) cobertos pelos intervalos (já em ms). */
function overlapMinutes(
  intervals: WorkInterval[],
  dayStartMs: number,
  dayEndMs: number
): number {
  let ms = 0;
  for (const i of intervals) {
    if (i.startMs >= dayEndMs) {
      break; // intervalos vêm ordenados por startMs
    }
    const s = Math.max(i.startMs, dayStartMs);
    const e = Math.min(i.endMs, dayEndMs);
    if (e > s) {
      ms += e - s;
    }
  }
  return Math.round(ms / 60_000);
}

interface DayScan {
  firstEntradaAt: Date | null;
  lastEntry: ComputeRow | null;
  lastSaidaAt: Date | null;
  lastType: PontoEntryType | null;
}

/** Campos do dia derivados dos eventos DO dia (ordem = cronológica). */
function scanDay(entries: ComputeRow[]): DayScan {
  const scan: DayScan = {
    firstEntradaAt: null,
    lastEntry: null,
    lastSaidaAt: null,
    lastType: null,
  };
  for (const e of entries) {
    scan.lastType = e.type;
    scan.lastEntry = e;
    if (e.type === "ENTRADA" || e.type === "VOLTEI") {
      if (e.type === "ENTRADA" && !scan.firstEntradaAt) {
        scan.firstEntradaAt = e.at;
      }
      continue;
    }
    if (e.type === "SAIDA") {
      scan.lastSaidaAt = e.at;
    }
  }
  return scan;
}

/** Dia ao qual uma correção de presumida pertence para efeitos de estado
 *  do dia: o dia do turno guardado na presumida (a ENTRADA), não o dia
 *  civil em que a resposta chegou. Só se aplica a correções de SAIDA de
 *  lembretes — correções manuais comuns continuam no seu dia civil. */
function presumedCorrectionShiftDay(
  entry: ComputeRow,
  tz: string
): string | null {
  if (entry.type !== "SAIDA" || !entry.corrects) {
    return null;
  }
  const proofs = entry.corrects.proofs;
  if (!proofs || typeof proofs !== "object" || Array.isArray(proofs)) {
    return null;
  }
  const p = proofs as Record<string, unknown>;
  if (p.exitReminderPresumed !== true) {
    return null;
  }
  const rawOpen = p.exitReminderShiftOpenAt;
  const shiftOpen =
    typeof rawOpen === "string" ? new Date(rawOpen) : entry.corrects.at;
  return localDateKey(tz, shiftOpen);
}

function groupByDay(entries: ComputeRow[], tz: string) {
  const map = new Map<string, ComputeRow[]>();
  for (const e of entries) {
    const date = presumedCorrectionShiftDay(e, tz) ?? localDateKey(tz, e.at);
    const list = map.get(date) ?? [];
    list.push(e);
    map.set(date, list);
  }
  return map;
}

function inRange(ymd: string, fromDate: string, toDate: string): boolean {
  return ymd >= fromDate && ymd <= toDate;
}

function pushDayHours(
  days: PontoUserDayHoursDTO[],
  args: {
    date: string;
    dayUsable: ComputeRow[];
    intervals: WorkInterval[];
    rawEntries: ComputeRow[];
    scheduleEnd: string | null;
    scheduleStart: string | null;
    todayKey: string;
    tz: string;
    userId: string;
    userName: string;
  }
) {
  const {
    date,
    dayUsable,
    intervals,
    rawEntries,
    scheduleEnd,
    scheduleStart,
    todayKey,
    tz,
    userId,
    userName,
  } = args;

  const scan = scanDay(dayUsable);
  const { end: dayEnd, start: dayStart } = localDayRange(tz, date);
  const workedMinutes = overlapMinutes(
    intervals,
    dayStart.getTime(),
    dayEnd.getTime()
  );

  const startMin = scheduleMinutes(scheduleStart);
  const endMin = scheduleMinutes(scheduleEnd);
  const lateMinutes =
    scan.firstEntradaAt && startMin !== null
      ? Math.max(0, localMinutesOfDay(tz, scan.firstEntradaAt) - startMin)
      : 0;
  // Uma correção de presumida pode estar agrupada neste dia apesar de
  // ter instante real depois da meia-noite. Nesse caso ela é posterior
  // ao fim previsto do turno — nunca uma saída antecipada. Comparar só
  // os minutos do relógio transformaria 00:10 em 1425 min de atraso do
  // relógio ao contrário. As horas continuam cortadas à meia-noite em
  // pairWorkIntervals; isto afeta apenas o indicador de saída antecipada.
  const saidaDepoisDoDia =
    scan.lastSaidaAt !== null && localDateKey(tz, scan.lastSaidaAt) > date;
  const earlyExitMinutes =
    scan.lastSaidaAt && endMin !== null && !saidaDepoisDoDia
      ? Math.max(0, endMin - localMinutesOfDay(tz, scan.lastSaidaAt))
      : 0;

  // "Saída em falta" = o dia acaba sem SAIDA. Um fecho comum no dia civil
  // seguinte nunca resolve (sem overnight — decisão 2026-11-25). A única
  // exceção é a correção de uma SAIDA presumida: ela pertence ao turno
  // deste dia, embora o instante real possa cair depois da meia-noite. O
  // dia civil atual fica de fora: um turno em curso não é um esquecimento.
  const missingExit =
    scan.lastType !== null &&
    scan.lastType !== "SAIDA" &&
    scan.lastEntry !== null &&
    date !== todayKey;

  days.push({
    date,
    hours: {
      workedMinutes,
      firstEntradaAt: scan.firstEntradaAt?.toISOString() ?? null,
      lastSaidaAt: scan.lastSaidaAt?.toISOString() ?? null,
      lateMinutes,
      earlyExitMinutes,
      missingExit,
      hasCorrection: rawEntries.some(
        (e) => isSuperseded(e) || e.correctsId !== null
      ),
      photoSentAts: rawEntries
        .map((e) =>
          typeof (e.proofs as Record<string, unknown> | null)?.photoSentAt ===
          "string"
            ? ((e.proofs as Record<string, unknown>).photoSentAt as string)
            : null
        )
        .filter((v): v is string => v !== null),
      recusadoCount: rawEntries.filter(
        (e) => effectiveStatusOf(e) === "RECUSADO"
      ).length,
    },
    userId,
    userName,
  });
}

/**
 * Eventos dos trabalhadores dentro do período pedido. O corte é exato:
 * sem emparelhamento overnight (decisão do dono 2026-11-25) um evento
 * anterior ao período está sempre noutro dia civil — nunca emparelha
 * nem suprime nada dentro dele —, e o estado de cada dia dentro do
 * período depende só dos eventos desse mesmo dia. Ler o histórico
 * completo crescia sem limite com a antiguidade da loja.
 */
async function loadUserHistories(
  prisma: DbClient,
  userIds: string[],
  range: PontoRange
): Promise<Map<string, ComputeRow[]>> {
  const rows = await findComputeEntries(prisma, {
    OR: [
      { at: { gte: range.start, lt: range.end } },
      // Correções fora do corte cujo alvo está dentro dele — uma SAIDA
      // 00:10 que substitui a presumida das 23:55 fecha o dia anterior.
      { corrects: { is: { at: { gte: range.start, lt: range.end } } } },
    ],
    userId: { in: userIds },
  });
  const byUser = new Map<string, ComputeRow[]>();
  for (const e of rows) {
    const list = byUser.get(e.userId) ?? [];
    list.push(e);
    byUser.set(e.userId, list);
  }
  return byUser;
}

// ── GET /hours ──────────────────────────────────────────────────────────

export async function getHours(
  prisma: DbClient,
  tz: string,
  range: PontoRange,
  userId: string | undefined
): Promise<PontoHoursResponse> {
  const now = new Date();
  const todayKey = localDateKey(tz, now);

  const userIds = await findUserIdsInRange(prisma, range, userId);
  if (userIds.length === 0) {
    return { days: [], from: range.fromDate, to: range.toDate };
  }

  const [byUser, users] = await Promise.all([
    loadUserHistories(prisma, userIds, range),
    prisma.user.findMany({
      select: {
        id: true,
        name: true,
        pontoScheduleEnd: true,
        pontoScheduleStart: true,
        username: true,
      },
      where: userId ? { id: userId } : {},
    }),
  ]);
  const userById = new Map(users.map((u) => [u.id, u]));

  const days: PontoUserDayHoursDTO[] = [];
  for (const [uid, rows] of byUser) {
    const u = userById.get(uid);
    const allUsable = usableEntries(rows);
    const intervals = pairWorkIntervals(allUsable, tz, now);
    const rawByDay = groupByDay(rows, tz);
    const usableByDay = groupByDay(allUsable, tz);
    const userName = u?.name || u?.username || uid;

    for (const [date, rawEntries] of rawByDay) {
      if (!inRange(date, range.fromDate, range.toDate)) {
        continue;
      }
      pushDayHours(days, {
        date,
        dayUsable: usableByDay.get(date) ?? [],
        intervals,
        rawEntries,
        scheduleEnd: u?.pontoScheduleEnd ?? null,
        scheduleStart: u?.pontoScheduleStart ?? null,
        todayKey,
        tz,
        userId: uid,
        userName,
      });
    }
  }

  days.sort(
    (a, b) =>
      b.date.localeCompare(a.date) || a.userName.localeCompare(b.userName)
  );
  return { days, from: range.fromDate, to: range.toDate };
}

// ── GET /missing-exits ──────────────────────────────────────────────────

export async function getMissingExits(
  prisma: DbClient,
  tz: string,
  range: PontoRange
): Promise<PontoMissingExitDTO[]> {
  const now = new Date();
  const todayKey = localDateKey(tz, now);

  const userIds = await findUserIdsInRange(prisma, range, undefined);
  if (userIds.length === 0) {
    return [];
  }

  const [byUser, users] = await Promise.all([
    loadUserHistories(prisma, userIds, range),
    prisma.user.findMany({
      select: { id: true, name: true, username: true },
      where: { id: { in: userIds } },
    }),
  ]);
  const nameById = new Map(users.map((u) => [u.id, u.name || u.username]));

  const items: PontoMissingExitDTO[] = [];
  for (const [uid, rows] of byUser) {
    const allUsable = usableEntries(rows);
    const usableByDay = groupByDay(allUsable, tz);

    for (const [date, dayUsable] of usableByDay) {
      if (!inRange(date, range.fromDate, range.toDate)) {
        continue;
      }
      const last = dayUsable.at(-1);
      if (
        !last ||
        last.type === "SAIDA" ||
        // O dia civil atual fica de fora — um turno em curso não é uma
        // saída esquecida.
        date === todayKey
      ) {
        continue;
      }
      items.push({
        date,
        lastAt: last.at.toISOString(),
        lastType: last.type,
        userId: uid,
        userName: nameById.get(uid) ?? uid,
      });
    }
  }

  return items.sort(
    (a, b) =>
      b.date.localeCompare(a.date) || a.userName.localeCompare(b.userName)
  );
}
