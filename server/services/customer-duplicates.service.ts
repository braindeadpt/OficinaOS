import { createHmac, randomBytes } from "node:crypto";
import type { Prisma, PrismaClient } from "@generated/client";
import { effectiveDialCode } from "@shared/constants/countries.js";
import { AppError } from "@shared/errors/app-error.js";
import { CUSTOMER_NOTES_MAX } from "@shared/schemas/customer.schema";
import { normalizePhoneE164 } from "@shared/utils/phone";
import { purgeCustomerImportLineage } from "./import-lineage-privacy.service.js";

/**
 * Possíveis duplicados por número de telefone (issue #77): clientes cujo
 * número normaliza para o mesmo E.164 — com o indicativo da loja por
 * omissão, o que apanha pares legados "912345678" vs "+351912345678".
 * Nada é alterado automaticamente: o relatório é informativo e a junção
 * é sempre manual, par a par, com auditoria.
 */

export interface DuplicateCustomerRow {
  createdAt: string;
  email: string | null;
  id: string;
  jobCount: number;
  name: string;
  normalizedPhone: string;
  phone: string;
  saleCount: number;
  taxId: string | null;
  whatsappConsent: boolean;
}

export interface DuplicateGroup {
  customers: DuplicateCustomerRow[];
  normalizedPhone: string;
}

export async function findDuplicateGroups(
  prisma: PrismaClient
): Promise<DuplicateGroup[]> {
  const settings = await prisma.shopSettings.findUnique({
    select: { countryCode: true },
    where: { id: "default" },
  });
  const dial = effectiveDialCode(settings?.countryCode);
  const customers = await prisma.customer.findMany({
    orderBy: { createdAt: "asc" },
    select: {
      _count: { select: { jobs: true, sales: true } },
      createdAt: true,
      email: true,
      id: true,
      name: true,
      phone: true,
      taxId: true,
      whatsappConsent: true,
    },
  });
  const groups = new Map<string, DuplicateCustomerRow[]>();
  for (const c of customers) {
    const normalizedPhone = normalizePhoneE164(c.phone, dial);
    const row: DuplicateCustomerRow = {
      createdAt: c.createdAt.toISOString(),
      email: c.email,
      id: c.id,
      jobCount: c._count.jobs,
      name: c.name,
      normalizedPhone,
      phone: c.phone,
      saleCount: c._count.sales,
      taxId: c.taxId,
      whatsappConsent: c.whatsappConsent,
    };
    const list = groups.get(normalizedPhone) ?? [];
    list.push(row);
    groups.set(normalizedPhone, list);
  }
  return [...groups.entries()]
    .filter(([, list]) => list.length > 1)
    .map(([normalizedPhone, list]) => ({ customers: list, normalizedPhone }));
}

/** O que a junção produz — devolvido na pré-visualização e na execução. */
export interface MergePreview {
  address: string | null;
  addressFrom: "keep" | "merged" | null;
  consentConflict: boolean;
  email: string | null;
  emailFrom: "keep" | "merged" | null;
  jobCount: number;
  keep: { id: string; name: string; phone: string };
  merged: { id: string; name: string; phone: string };
  mergedNotesLost: boolean;
  notes: string | null;
  notesFingerprint: string;
  notesFrom: "keep" | "merged" | "combined" | null;
  saleCount: number;
  taxId: string | null;
  taxIdFrom: "keep" | "merged" | null;
  whatsappConsent: boolean;
}

/**
 * Consentimento WhatsApp na junção: não existe registo de retirada (STOP),
 * logo unir com OR pode reativar alguém que o retirou na ficha que morre.
 * Regra conservadora: valores iguais mantêm-se; conflito desliga, a não
 * ser que o operador confirme com o cliente (`confirmConsent`).
 */
export function resolveMergeConsent(
  keep: { whatsappConsent: boolean; whatsappConsentAt: Date | null },
  merged: { whatsappConsent: boolean; whatsappConsentAt: Date | null },
  confirmConsent = false
): { consent: boolean; consentAt: Date | null; conflict: boolean } {
  const conflict = keep.whatsappConsent !== merged.whatsappConsent;
  if (!conflict) {
    if (!keep.whatsappConsent) {
      return { consent: false, consentAt: null, conflict };
    }
    // A data mais antiga é a prova do opt-in — ordenação cronológica
    // explícita (o sort() por omissão compara strings, não datas).
    const oldest = [keep.whatsappConsentAt, merged.whatsappConsentAt]
      .filter((d): d is Date => Boolean(d))
      .sort((a, b) => a.getTime() - b.getTime())[0];
    return { consent: true, consentAt: oldest ?? new Date(), conflict };
  }
  if (confirmConsent) {
    // Confirmação nova junto do cliente — a prova é o momento da junção.
    return { consent: true, consentAt: new Date(), conflict };
  }
  return { consent: false, consentAt: null, conflict };
}

function fieldSource(
  keepValue: string | null,
  mergedValue: string | null
): "keep" | "merged" | null {
  if (keepValue) {
    return "keep";
  }
  return mergedValue ? "merged" : null;
}

const MERGED_NOTES_SEPARATOR = "\n\n---\n\n";

function resolveMergeNotes(
  keepNotes: string | null,
  mergedNotes: string | null
): {
  mergedLost: boolean;
  notes: string | null;
  source: "keep" | "merged" | "combined" | null;
} {
  if (!keepNotes) {
    return {
      mergedLost: false,
      notes: mergedNotes,
      source: mergedNotes ? "merged" : null,
    };
  }
  if (!mergedNotes || keepNotes === mergedNotes) {
    return { mergedLost: false, notes: keepNotes, source: "keep" };
  }
  const combined = `${keepNotes}${MERGED_NOTES_SEPARATOR}${mergedNotes}`;
  if (combined.length <= CUSTOMER_NOTES_MAX) {
    return { mergedLost: false, notes: combined, source: "combined" };
  }
  // O cliente mantido ganha quando juntar as duas ultrapassa o limite do
  // campo; a pré-visualização assinala a perda antes da confirmação.
  return { mergedLost: true, notes: keepNotes, source: "keep" };
}

type MergeNotesResolution = ReturnType<typeof resolveMergeNotes>;

// A chave vive só em memória: o selo identifica a decisão mostrada sem
// expor as notas a perfis que não podem ler dados pessoais. Se o servidor
// reiniciar, a pré-visualização expira e o operador pede outra.
const NOTES_PREVIEW_HMAC_KEY = randomBytes(32);

function fingerprintResolvedNotes(resolution: MergeNotesResolution): string {
  return createHmac("sha256", NOTES_PREVIEW_HMAC_KEY)
    .update(
      JSON.stringify({
        mergedLost: resolution.mergedLost,
        notes: resolution.notes,
        source: resolution.source,
      })
    )
    .digest("hex");
}

export function mergeNotesOutcomeFingerprint(
  keepNotes: string | null,
  mergedNotes: string | null
): string {
  return fingerprintResolvedNotes(resolveMergeNotes(keepNotes, mergedNotes));
}

function buildPreview(
  keep: {
    id: string;
    name: string;
    phone: string;
    email: string | null;
    address: string | null;
    notes: string | null;
    taxId: string | null;
    whatsappConsent: boolean;
    whatsappConsentAt: Date | null;
  },
  merged: {
    id: string;
    name: string;
    phone: string;
    email: string | null;
    address: string | null;
    notes: string | null;
    taxId: string | null;
    whatsappConsent: boolean;
    whatsappConsentAt: Date | null;
  },
  counts: { jobs: number; sales: number }
): MergePreview {
  // A pré-visualização não sabe se o operador vai confirmar — mostra o
  // resultado seguro (conflito desliga) e assinala o conflito ao painel.
  const consent = resolveMergeConsent(keep, merged, false);
  const notesResolution = resolveMergeNotes(keep.notes, merged.notes);
  return {
    address: keep.address ?? merged.address,
    addressFrom: fieldSource(keep.address, merged.address),
    consentConflict: consent.conflict,
    email: keep.email ?? merged.email,
    emailFrom: fieldSource(keep.email, merged.email),
    jobCount: counts.jobs,
    keep: { id: keep.id, name: keep.name, phone: keep.phone },
    merged: { id: merged.id, name: merged.name, phone: merged.phone },
    mergedNotesLost: notesResolution.mergedLost,
    notes: notesResolution.notes,
    notesFingerprint: fingerprintResolvedNotes(notesResolution),
    notesFrom: notesResolution.source,
    saleCount: counts.sales,
    taxId: keep.taxId ?? merged.taxId,
    taxIdFrom: fieldSource(keep.taxId, merged.taxId),
    whatsappConsent: consent.consent,
  };
}

const CUSTOMER_INCLUDE_COUNTS = {
  _count: { select: { jobs: true, sales: true } },
} as const;

export async function previewMerge(
  prisma: PrismaClient,
  keepId: string,
  mergedId: string
): Promise<MergePreview> {
  const [keep, merged] = await Promise.all([
    prisma.customer.findUnique({
      include: CUSTOMER_INCLUDE_COUNTS,
      where: { id: keepId },
    }),
    prisma.customer.findUnique({
      include: CUSTOMER_INCLUDE_COUNTS,
      where: { id: mergedId },
    }),
  ]);
  if (!(keep && merged)) {
    throw new AppError("NOT_FOUND", { resource: "customer" });
  }
  if (keep.id === merged.id) {
    throw new AppError("VALIDATION_ERROR", {
      message: "o cliente de destino e o juntado são o mesmo",
    });
  }
  await assertPhonesStillMatch(prisma, keep.phone, merged.phone);
  return buildPreview(keep, merged, {
    jobs: keep._count.jobs + merged._count.jobs,
    sales: keep._count.sales + merged._count.sales,
  });
}

/**
 * O par só é elegível enquanto os dois telefones normalizam para o mesmo
 * E.164. Corre no merge (dentro da transação) e na pré-visualização, para
 * o erro chegar antes da confirmação e não só depois dela.
 */
type DbLike = Pick<PrismaClient, "shopSettings">;

async function assertPhonesStillMatch(
  prisma: DbLike,
  keepPhone: string,
  mergedPhone: string
): Promise<void> {
  const settings = await prisma.shopSettings.findUnique({
    select: { countryCode: true },
    where: { id: "default" },
  });
  const dial = effectiveDialCode(settings?.countryCode);
  if (
    normalizePhoneE164(keepPhone, dial) !==
    normalizePhoneE164(mergedPhone, dial)
  ) {
    throw new AppError("VALIDATION_ERROR", {
      message:
        "os telefones já não coincidem — recarrega o relatório de duplicados",
    });
  }
}

async function readInitialCustomerPair(
  tx: Prisma.TransactionClient,
  keepId: string,
  mergedId: string
) {
  const [keep, merged] = await Promise.all([
    tx.customer.findUnique({
      include: CUSTOMER_INCLUDE_COUNTS,
      where: { id: keepId },
    }),
    tx.customer.findUnique({
      include: CUSTOMER_INCLUDE_COUNTS,
      where: { id: mergedId },
    }),
  ]);
  if (!(keep && merged)) {
    throw new AppError("NOT_FOUND", { resource: "customer" });
  }
  if (keep.id === merged.id) {
    throw new AppError("VALIDATION_ERROR", {
      message: "o cliente de destino e o juntado são o mesmo",
    });
  }
  return { keep, merged };
}

async function relinkCustomerHistory(
  tx: Prisma.TransactionClient,
  keepId: string,
  mergedId: string,
  keepPhone: string,
  mergedPhone: string
) {
  // O undo tranca os trabalhos importados por id antes das fichas de
  // cliente. A junção usa a mesma ordem aqui; como os locks ficam até ao
  // commit, o update seguinte não os volta a adquirir noutra ordem.
  const lockedJobs = await tx.$queryRaw<
    Array<{ id: string }>
  >`SELECT "id" FROM "jobs" WHERE "customerId" = ${mergedId} ORDER BY "id" FOR UPDATE`;
  const lockedJobIds = lockedJobs.map((job) => job.id);
  const relink = [
    tx.job.updateMany({
      data: { customerId: keepId },
      where: { id: { in: lockedJobIds } },
    }),
    tx.sale.updateMany({
      data: { customerId: keepId },
      where: { customerId: mergedId },
    }),
    tx.tradeIn.updateMany({
      data: { customerId: keepId },
      where: { customerId: mergedId },
    }),
    tx.purchaseOrder.updateMany({
      data: { customerId: keepId },
      where: { customerId: mergedId },
    }),
    tx.supportTicket.updateMany({
      data: { customerId: keepId },
      where: { customerId: mergedId },
    }),
    tx.businessMessage.updateMany({
      data: { customerId: keepId },
      where: { customerId: mergedId },
    }),
    tx.inboxConversation.updateMany({
      data: { customerId: keepId },
      where: { customerId: mergedId },
    }),
    tx.commercialAgreement.updateMany({
      data: { customerId: keepId },
      where: { customerId: mergedId },
    }),
  ];
  const keepSupplier = await tx.supplier.findUnique({
    where: { customerId: keepId },
  });
  if (!keepSupplier) {
    relink.push(
      tx.supplier.updateMany({
        data: { customerId: keepId },
        where: { customerId: mergedId },
      })
    );
  }
  await Promise.all(relink);

  // Mensagens ainda na fila com o telefone literal do juntado passam a
  // apontar para o número mantido — caso contrário a verificação de
  // consentimento na próxima tentativa não encontrava a ficha.
  await tx.notificationOutbox.updateMany({
    data: { recipientPhone: keepPhone },
    where: { recipientPhone: mergedPhone, status: "QUEUED" },
  });
}

async function lockCustomerPair(
  tx: Prisma.TransactionClient,
  keepId: string,
  mergedId: string
) {
  const lockOrder = [keepId, mergedId].sort();
  for (const lockId of lockOrder) {
    await tx.$queryRaw`SELECT "id" FROM "customers" WHERE "id" = ${lockId} FOR UPDATE`;
  }
}

async function readFreshCustomerPair(
  tx: Prisma.TransactionClient,
  keepId: string,
  mergedId: string
) {
  const freshRows = await tx.customer.findMany({
    select: {
      address: true,
      email: true,
      id: true,
      lastRemarketingAt: true,
      notes: true,
      phone: true,
      taxId: true,
      whatsappConsent: true,
      whatsappConsentAt: true,
    },
    where: { id: { in: [keepId, mergedId] } },
  });
  const freshKeep = freshRows.find((r) => r.id === keepId);
  const freshMerged = freshRows.find((r) => r.id === mergedId);
  if (!(freshKeep && freshMerged)) {
    throw new AppError("NOT_FOUND", { resource: "customer" });
  }
  return { freshKeep, freshMerged };
}

interface MergeFieldRow {
  address: string | null;
  email: string | null;
  lastRemarketingAt: Date | null;
  notes: string | null;
  taxId: string | null;
}

function resolveMergedFields(
  freshKeep: MergeFieldRow,
  freshMerged: MergeFieldRow
) {
  const lastRemarketing = [
    freshKeep.lastRemarketingAt,
    freshMerged.lastRemarketingAt,
  ]
    .filter((d): d is Date => Boolean(d))
    .sort((a, b) => b.getTime() - a.getTime())[0];
  const notesResolution = resolveMergeNotes(freshKeep.notes, freshMerged.notes);
  const fieldsFromMerged = [
    !freshKeep.email && freshMerged.email ? "email" : null,
    !freshKeep.taxId && freshMerged.taxId ? "taxId" : null,
    !freshKeep.address && freshMerged.address ? "address" : null,
    (!freshKeep.notes && freshMerged.notes) ||
    notesResolution.source === "combined"
      ? "notes"
      : null,
  ].filter((field): field is string => Boolean(field));
  return {
    address: freshKeep.address ?? freshMerged.address,
    email: freshKeep.email ?? freshMerged.email,
    fieldsFromMerged,
    lastRemarketing,
    notesResolution,
    taxId: freshKeep.taxId ?? freshMerged.taxId,
  };
}

function buildCustomerMergeUpdate(
  fields: ReturnType<typeof resolveMergedFields>,
  consent: { consent: boolean; consentAt: Date | null }
) {
  return {
    address: fields.address,
    email: fields.email,
    ...(fields.lastRemarketing
      ? { lastRemarketingAt: fields.lastRemarketing }
      : {}),
    notes: fields.notesResolution.notes,
    taxId: fields.taxId,
    whatsappConsent: consent.consent,
    whatsappConsentAt: consent.consentAt,
  };
}

function buildMergeResult(
  preview: MergePreview,
  fields: ReturnType<typeof resolveMergedFields>,
  consent: { consent: boolean },
  freshKeep: MergeFieldRow,
  freshMerged: MergeFieldRow
): MergePreview {
  return {
    ...preview,
    address: fields.address,
    addressFrom: fieldSource(freshKeep.address, freshMerged.address),
    email: fields.email,
    emailFrom: fieldSource(freshKeep.email, freshMerged.email),
    mergedNotesLost: fields.notesResolution.mergedLost,
    notes: fields.notesResolution.notes,
    notesFingerprint: fingerprintResolvedNotes(fields.notesResolution),
    notesFrom: fields.notesResolution.source,
    taxId: fields.taxId,
    taxIdFrom: fieldSource(freshKeep.taxId, freshMerged.taxId),
    whatsappConsent: consent.consent,
  };
}

function buildMergeAuditMetadata(input: {
  confirmConsent: boolean;
  consent: {
    conflict: boolean;
    consent: boolean;
  };
  fieldsFromMerged: string[];
  freshKeep: { whatsappConsent: boolean };
  freshMerged: { whatsappConsent: boolean };
  keepId: string;
  mergedId: string;
  result: MergePreview;
}) {
  return JSON.parse(
    JSON.stringify({
      consent: {
        conflict: input.consent.conflict,
        confirmedByUser: input.confirmConsent,
        keep: input.freshKeep.whatsappConsent,
        merged: input.freshMerged.whatsappConsent,
        result: input.consent.consent,
      },
      fieldsFromMerged: input.fieldsFromMerged,
      keepId: input.keepId,
      mergedId: input.mergedId,
      // Decisão e origem sem copiar valores pessoais para a auditoria:
      // nomes, telefones, email/NIF e os novos campos livres ficam só
      // na ficha viva do cliente.
      preview: {
        addressFrom: input.result.addressFrom,
        consentConflict: input.result.consentConflict,
        emailFrom: input.result.emailFrom,
        jobCount: input.result.jobCount,
        mergedNotesLost: input.result.mergedNotesLost,
        notesFrom: input.result.notesFrom,
        saleCount: input.result.saleCount,
        taxIdFrom: input.result.taxIdFrom,
        whatsappConsent: input.result.whatsappConsent,
      },
    })
  );
}

/**
 * Junção par a par: reatribui todo o histórico ao cliente de destino,
 * preenche campos vazios com os do juntado, apaga o juntado e regista a
 * auditoria. A auditoria guarda ids, decisões e nomes de campos — nunca
 * valores pessoais das fichas.
 */
export function mergeCustomers(
  prisma: PrismaClient,
  keepId: string,
  mergedId: string,
  userId: string,
  opts?: { confirmConsent?: boolean; expectedNotesFingerprint?: string }
): Promise<MergePreview> {
  return prisma.$transaction(async (tx) => {
    // Duas junções do mesmo par em sentidos opostos serializam aqui. O
    // lock é por par ordenado — não toca em locks de linhas, por isso não
    // interfere na ordem com a caixa de entrada. Sem ele, os KEY SHARE
    // das reatribuições (a FK passa a apontar para a ficha de destino)
    // cruzavam-se com os FOR UPDATE em sentidos opostos e podiam gerar
    // deadlock mesmo com a ordenação por id. O segundo pedido espera e
    // falha com NOT_FOUND — a ficha de origem já não existe.
    const pairKey = [keepId, mergedId].sort().join("|");
    // $executeRaw: pg_advisory_xact_lock devolve void, que o $queryRaw
    // não consegue desserializar — abortava a transação inteira.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${pairKey}, 0))`;
    const { keep, merged } = await readInitialCustomerPair(
      tx,
      keepId,
      mergedId
    );

    // O relatório pode estar aberto há dias: se entretanto alguém corrigiu
    // um dos telefones, o par já não é duplicado e juntar apagava uma ficha
    // de outra pessoa. Verifica dentro da transação, nunca confia no painel.
    await assertPhonesStillMatch(tx, keep.phone, merged.phone);

    const preview = buildPreview(keep, merged, {
      jobs: keep._count.jobs + merged._count.jobs,
      sales: keep._count.sales + merged._count.sales,
    });

    // Reatribuir todo o histórico. O Supplier é 1:1 — só migra se o
    // destino ainda não for fornecedor; caso contrário fica órfão por
    // SetNull ao apagar, o que é preferível a perder a ficha de fornecedor.
    // Corre DUAS vezes: aqui, antes do lock das fichas, para apanhar o
    // grosso das linhas na ordem de locks coerente com a caixa de entrada
    // (reatribuições primeiro, ficha no fim); e outra vez depois do lock,
    // para apanhar linhas criadas entretanto na ficha que morre — um
    // pedido de suporte aberto a meio da junção ficava órfão pelo
    // SetNull ao apagar, em vez de passar para a ficha mantida. Depois do
    // lock FOR UPDATE nenhuma linha nova consegue referenciar a ficha (a
    // verificação da FK bloqueia até ao fim da transação), por isso a
    // segunda passagem fecha a janela.
    const relinkHistory = () =>
      relinkCustomerHistory(tx, keepId, mergedId, keep.phone, merged.phone);
    await relinkHistory();

    // Preenche o que falta no destino. O consentimento NÃO se une com OR:
    // sem registo de retirada, um «true» herdado podia reativar quem
    // respondeu STOP na ficha que morre — ver resolveMergeConsent. A data
    // da última campanha de remarketing é a MAIS RECENTE das duas —
    // perdê-la faria o agendador voltar a contactar o número antes do
    // prazo da loja.
    // Lock tardio das duas fichas, só antes de escrever: cedo demais
    // invertia a ordem de locks com a caixa de entrada (que tranca a
    // conversa e depois referencia a ficha) e arriscava deadlock. Assim
    // a ordem fica coerente com o resto da app — reatribuições primeiro,
    // ficha no fim. O consentimento relê-se já com o lock, porque outro
    // operador pode ter registado/retirado opt-in desde a leitura inicial
    // (um PARAR por SMS, por exemplo) e a decisão tem de respeitar o valor
    // mais recente. Ordem por id contra deadlocks entre duas junções.
    await lockCustomerPair(tx, keepId, mergedId);
    // Segunda passagem da reatribuição, já sob lock — apanha o que foi
    // criado para a ficha que morre durante a primeira.
    await relinkHistory();
    const { freshKeep, freshMerged } = await readFreshCustomerPair(
      tx,
      keepId,
      mergedId
    );
    // Os telefones verificam-se outra vez com os valores sob lock: uma
    // correção gravada a meio da junção invalida o par, e continuar
    // apagava a ficha recém-corrigida.
    await assertPhonesStillMatch(tx, freshKeep.phone, freshMerged.phone);
    const consent = resolveMergeConsent(
      freshKeep,
      freshMerged,
      opts?.confirmConsent === true
    );
    // Email, NIF, morada, notas e remarketing calculam-se dos valores sob
    // lock — uma edição gravada entretanto na ficha mantida nunca é
    // sobrescrita pelos valores lidos no início.
    const fields = resolveMergedFields(freshKeep, freshMerged);
    if (
      opts?.expectedNotesFingerprint !== undefined &&
      opts.expectedNotesFingerprint !==
        fingerprintResolvedNotes(fields.notesResolution)
    ) {
      throw new AppError("MERGE_PREVIEW_STALE");
    }
    await tx.customer.update({
      data: buildCustomerMergeUpdate(fields, consent),
      where: { id: keepId },
    });

    await tx.customer.delete({ where: { id: mergedId } });
    await purgeCustomerImportLineage(tx, mergedId);

    // A execução devolve a decisão real (com a confirmação do operador, se
    // veio no pedido) — não o resultado seguro da pré-visualização.
    // O resumo reflete o que foi gravado — os valores relidos sob lock,
    // não os iniciais (uma edição a meio da junção não o desatualiza).
    const result = buildMergeResult(
      preview,
      fields,
      consent,
      freshKeep,
      freshMerged
    );

    await tx.auditLog.create({
      data: {
        action: "CUSTOMER_MERGED",
        metadata: buildMergeAuditMetadata({
          confirmConsent: opts?.confirmConsent === true,
          consent,
          fieldsFromMerged: fields.fieldsFromMerged,
          freshKeep,
          freshMerged,
          keepId,
          mergedId,
          result,
        }),
        note: `cliente duplicado ${merged.id} juntado a ${keep.id}`,
        userId,
      },
    });

    return result;
  });
}
