import type { CreditNote, PrismaClient } from "@generated/client";
import { AppError, isAppError } from "@shared/errors/app-error.js";
import type { FastifyBaseLogger } from "fastify";
import { getOrCreateShopSettings } from "../repositories/settings.repository.js";
import { createStockMovement } from "../repositories/stock-movement.repository.js";
import { isModuleEnabled } from "../utils/modules.js";
import type {
  ExternalDocument,
  ExternalDocumentLine,
} from "./invoicing/provider.js";
import { ProviderError } from "./invoicing/provider.js";
import {
  acquireInvoicingWriteAuthorization,
  loadCreditNoteProviderConfig,
  withInvoicingWriteGuard,
} from "./invoicing.service.js";
import { markStoreDirtyIfListed } from "./storefront.service.js";

// A app corre numa única instância; este mutex por entidade impede que dois
// cliques/submissões sobrepostas escolham referências diferentes para a mesma
// devolução antes de a primeira existir na BD. O segundo pedido entra só depois
// da primeira operação terminar e passa então pela deduplicação/registo local.
const creditNoteOperationTails = new Map<string, Promise<void>>();

async function acquireCreditNoteOperationLock(
  key: string
): Promise<() => void> {
  const previous = creditNoteOperationTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  creditNoteOperationTails.set(key, current);
  await previous;
  return () => {
    release();
    if (creditNoteOperationTails.get(key) === current) {
      creditNoteOperationTails.delete(key);
    }
  };
}

const MAX_POSTGRES_INT = 2_147_483_647;

export interface CreditNoteLineInput {
  lineIndex: number;
  quantity: number;
}

export interface CreateCreditNoteInput {
  lines: CreditNoteLineInput[];
  reason: string;
  returnStock: boolean;
}

interface LocalLine {
  /** Linha de catálogo com devolução de stock, quando é artigo. */
  partId: string | null;
  quantity: number;
}

interface EntityData {
  code: string;
  invoiceDocId: string | null;
  invoiceDocType: string | null;
  lines: LocalLine[];
  payments: { amount: number; method: string }[];
}

/** Quantidade já creditada por linha, somando as NCs que o serviço conhece. */
function creditedByLineMap(
  entries: { lineIndex: number; quantity: number }[]
): Map<number, number> {
  const map = new Map<number, number>();
  for (const entry of entries) {
    map.set(entry.lineIndex, (map.get(entry.lineIndex) ?? 0) + entry.quantity);
  }
  return map;
}

function asNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Total a creditar em cêntimos (com IVA), calculado das linhas do documento
 * original tal como ficou no serviço de faturação. O desconto global não vem
 * nas linhas — é distribuído proporcionalmente escalando pelo rácio entre o
 * total do documento e a soma bruta das linhas, como os serviços fazem.
 */
function unresolvedGlobalDiscount(document: ExternalDocument): boolean {
  return (
    document.hasUnrecognizedGlobalDiscount === true ||
    (document.globalDiscount !== null &&
      document.globalDiscount !== undefined &&
      Number(document.globalDiscount.value) !== 0)
  );
}

export function creditTotalsFromDocument(
  document: ExternalDocument,
  selections: CreditNoteLineInput[]
): { lineAmountsCents: number[]; totalCents: number } | null {
  const docLines = document.lines ?? [];
  const lineGross = (line: ExternalDocumentLine): number | null => {
    const net = asNumber(line.unitPriceNet);
    const qty = asNumber(line.quantity);
    if (net === null || qty === null) {
      return null;
    }
    const rate = asNumber(line.taxRateValue);
    if (rate === null) {
      return null;
    }
    return net * qty * (1 + rate / 100);
  };
  const grosses = docLines.map(lineGross);
  if (grosses.some((g) => g === null)) {
    return null;
  }
  const sumLines = (grosses as number[]).reduce((s, g) => s + g, 0);
  if (sumLines <= 0) {
    return null;
  }
  const net = asNumber(document.netTotal);
  // Um documento explicitamente sem base tributável (tipicamente desconto
  // de 100%) não pode originar crédito calculado das linhas brutas. Sem
  // netTotal lido mantém-se o fallback anterior para a soma das linhas.
  if (net !== null && net <= 0) {
    return null;
  }
  const tax = asNumber(document.taxTotal);
  // Com netTotal explícito, a ausência de taxTotal não é IVA 0% — é um
  // total fiscal por verificar. Tratar como zero reduzia o crédito pelo
  // rácio de desconto e emitia uma NC com valor errado.
  if (net !== null && tax === null) {
    return null;
  }
  // Sem netTotal o fallback é a soma bruta das linhas. Se houver desconto
  // global, esse fallback não representa o total fiscal e inflacionava o
  // crédito; falha fechada até haver um total autoritativo.
  if (net === null && unresolvedGlobalDiscount(document)) {
    return null;
  }
  const docTotal = net === null ? sumLines : net + (tax ?? 0);
  // O rácio só distribui desconto; nunca se afasta de 1 por arredondamentos
  // de leitura além de um cêntimo relativo.
  const scale = docTotal > 0 ? docTotal / sumLines : 1;

  // Valor exato em cêntimos (fracionário) por linha selecionada — os
  // arredondamentos são distribuídos pelo método do maior resto, com o
  // índice da linha a desempatar: uma seleção de TODAS as linhas totaliza
  // exatamente o total do documento original, nunca um cêntimo a mais ou
  // a menos por acumulação de arredondamentos independentes.
  const exacts: number[] = [];
  for (const selection of selections) {
    const gross = grosses[selection.lineIndex];
    const docLine = docLines[selection.lineIndex];
    const docQty = asNumber(docLine?.quantity);
    if (
      gross === null ||
      gross === undefined ||
      docQty === null ||
      docQty <= 0
    ) {
      return null;
    }
    exacts.push(gross * (selection.quantity / docQty) * scale * 100);
  }
  const totalCents = Math.round(exacts.reduce((sum, exact) => sum + exact, 0));
  const floors = exacts.map((exact) => Math.floor(exact));
  let remainder = totalCents - floors.reduce((sum, cents) => sum + cents, 0);
  const order = exacts
    .map((exact, index) => ({ fraction: exact - Math.floor(exact), index }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index);
  const lineAmountsCents = [...floors];
  for (const { index } of order) {
    if (remainder <= 0) {
      break;
    }
    lineAmountsCents[index] += 1;
    remainder -= 1;
  }
  return { lineAmountsCents, totalCents };
}

function predominantPaymentMethod(
  payments: { amount: number; method: string }[]
): string {
  const totals = new Map<string, number>();
  for (const payment of payments) {
    totals.set(
      payment.method,
      (totals.get(payment.method) ?? 0) + payment.amount
    );
  }
  let best = "CASH";
  let bestAmount = -1;
  for (const [method, amount] of totals) {
    if (amount > bestAmount) {
      best = method;
      bestAmount = amount;
    }
  }
  return best;
}

/**
 * Valida a seleção contra o documento original e o que já foi creditado —
 * a Cloud volta a impor o teto dentro da reserva, esta leitura prévia é o
 * que evita registar efeitos locais (stock/caixa) num pedido condenado.
 */
function assertSelectionWithinCaps(input: {
  credited: Map<number, number>;
  document: ExternalDocument;
  selections: CreditNoteLineInput[];
}): void {
  const docLines = input.document.lines ?? [];
  for (const selection of input.selections) {
    const line = docLines[selection.lineIndex];
    const docQty = asNumber(line?.quantity);
    if (!line || docQty === null || docQty <= 0) {
      throw new AppError("VALIDATION_ERROR", {
        message: "A linha escolhida não existe no documento original.",
      });
    }
    const already = input.credited.get(selection.lineIndex) ?? 0;
    if (selection.quantity + already - docQty > 1e-9) {
      throw new AppError("VALIDATION_ERROR", {
        message: "A quantidade a creditar ultrapassa o que resta na linha.",
      });
    }
  }
}

async function nextCreditReference(
  prisma: PrismaClient,
  entity: { jobId?: string; saleId?: string },
  code: string
): Promise<string> {
  const count = await prisma.creditNote.count({
    where: entity.jobId ? { jobId: entity.jobId } : { saleId: entity.saleId },
  });
  for (let offset = 1; offset <= 20; offset += 1) {
    const candidate = `${code}-NC${count + offset}`;
    // O unique da referência é a última linha de defesa; esta leitura evita
    // a corrida comum entre duas janelas abertas na mesma loja.
    const existing = await prisma.creditNote.findUnique({
      select: { id: true },
      where: { reference: candidate },
    });
    if (!existing) {
      return candidate;
    }
  }
  throw new AppError("VALIDATION_ERROR", {
    message: "Não foi possível reservar a referência da nota de crédito.",
  });
}

interface PreparedCreditNote {
  creditAmountsCents: number[];
  creditTotalCents: number;
  reference: string;
  stockReturns: { partId: string; quantity: number }[];
}

async function prepareCreditNote(
  prisma: PrismaClient,
  entity: EntityData,
  entityKey: { jobId?: string; saleId?: string },
  input: CreateCreditNoteInput,
  config: Awaited<ReturnType<typeof loadCreditNoteProviderConfig>>
): Promise<PreparedCreditNote & { providerDocKind: "FR" | "FS" | "FT" }> {
  const settings = await getOrCreateShopSettings(prisma);
  if (!isModuleEnabled(settings as never, "invoicing")) {
    throw new AppError("CLOUD_MODULE_REQUIRED");
  }
  if (!(entity.invoiceDocId && entity.invoiceDocType)) {
    throw new AppError("VALIDATION_ERROR", {
      message: "A venda ou reparação ainda não está faturada.",
    });
  }
  const { provider } = config;
  if (!(provider.createCreditNote && provider.listCreditNotes)) {
    throw new AppError("INVOICING_CAPABILITY_UNAVAILABLE");
  }
  const docKind = entity.invoiceDocType as "FR" | "FS" | "FT";
  const [document, list] = await Promise.all([
    provider.getDocument(entity.invoiceDocId, docKind),
    provider.listCreditNotes(entity.invoiceDocId, docKind),
  ]);
  const credited = creditedByLineMap(list.creditedByLine);
  assertSelectionWithinCaps({
    credited,
    document,
    selections: input.lines,
  });

  // As linhas do documento no serviço foram emitidas pela app pela mesma
  // ordem das linhas locais — um comprimento diferente significa um
  // documento alterado fora da app, onde o mapeamento posicional deixava
  // de ser seguro.
  const docLines = document.lines ?? [];
  if (docLines.length !== entity.lines.length) {
    throw new AppError("VALIDATION_ERROR", {
      message:
        "As linhas do documento no serviço de faturação não correspondem às linhas locais.",
    });
  }

  const totals = creditTotalsFromDocument(document, input.lines);
  if (!totals || totals.totalCents <= 0) {
    throw new AppError("VALIDATION_ERROR", {
      message: "Não foi possível calcular o total a creditar.",
    });
  }
  if (totals.totalCents > MAX_POSTGRES_INT) {
    throw new AppError("VALIDATION_ERROR", {
      message: "O total a creditar excede o limite suportado pela aplicação.",
    });
  }

  const stockReturns: { partId: string; quantity: number }[] = [];
  if (input.returnStock) {
    for (const selection of input.lines) {
      const local = entity.lines[selection.lineIndex];
      if (local?.partId) {
        stockReturns.push({
          partId: local.partId,
          quantity: Math.min(selection.quantity, local.quantity),
        });
      }
    }
  }

  const reference = await nextCreditReference(prisma, entityKey, entity.code);
  return {
    creditAmountsCents: totals.lineAmountsCents,
    creditTotalCents: totals.totalCents,
    providerDocKind: docKind,
    reference,
    stockReturns,
  };
}

/** Efeitos locais da confirmação — artigos de volta ao stock e o reembolso
 * no movimento da caixa — registados UMA vez, na mesma transação da linha
 * da nota. Uma retomada da emissão fiscal nunca os repete. */
async function recordLocalEffects(input: {
  entityKey: { jobId?: string; saleId?: string };
  input: CreateCreditNoteInput;
  originalDocId: string;
  originalDocType: string;
  prisma: PrismaClient;
  prepared: PreparedCreditNote;
  refundMethod: string;
  status: "issuing" | "issued";
  creditDocId?: string | null;
  creditDocNumber?: string | null;
  creditIssuanceId?: string | null;
  userId: string;
}) {
  const { prisma, prepared } = input;
  const dirtyPartIds: string[] = [];
  const note = await prisma.$transaction(async (tx) => {
    for (const stock of prepared.stockReturns) {
      const updated = await tx.partsCatalog.update({
        data: { stockQuantity: { increment: stock.quantity } },
        select: { stockQuantity: true },
        where: { id: stock.partId },
      });
      await createStockMovement(tx, {
        balanceAfter: updated.stockQuantity,
        createdById: input.userId,
        note: `Devolução ${prepared.reference}`,
        partId: stock.partId,
        quantity: stock.quantity,
        reference: prepared.reference,
        type: "RETURN",
      });
      dirtyPartIds.push(stock.partId);
    }

    const negativeAmount = -(prepared.creditTotalCents / 100);
    if (input.entityKey.saleId) {
      await tx.salePayment.create({
        data: {
          amount: negativeAmount,
          method: input.refundMethod as never,
          reference: prepared.reference,
          saleId: input.entityKey.saleId,
        },
      });
    } else if (input.entityKey.jobId) {
      await tx.payment.create({
        data: {
          amount: negativeAmount,
          createdById: input.userId,
          method: input.refundMethod as never,
          note: `Reembolso ${prepared.reference}`,
          reference: prepared.reference,
          jobId: input.entityKey.jobId,
        },
      });
    }

    return tx.creditNote.create({
      data: {
        ...input.entityKey,
        creditDocId: input.creditDocId ?? null,
        creditDocNumber: input.creditDocNumber ?? null,
        creditIssuanceId: input.creditIssuanceId ?? null,
        creditTotalCents: prepared.creditTotalCents,
        createdById: input.userId,
        lines: input.input.lines.map((line, index) => ({
          amountCents: prepared.creditAmountsCents[index] ?? 0,
          lineIndex: line.lineIndex,
          quantity: line.quantity,
        })),
        originalDocId: input.originalDocId,
        originalDocType: input.originalDocType,
        reason: input.input.reason,
        reference: prepared.reference,
        refundMethod: input.refundMethod,
        returnStock: input.input.returnStock,
        status: input.status,
      },
    });
  });
  for (const partId of dirtyPartIds) {
    await markStoreDirtyIfListed(prisma, partId);
  }
  return note;
}

function creditNoteLinesMatch(
  storedLines: unknown,
  selections: CreditNoteLineInput[]
): boolean {
  const lines = Array.isArray(storedLines)
    ? (storedLines as { lineIndex: number; quantity: number }[])
    : [];
  return (
    lines.length === selections.length &&
    lines.every((line) =>
      selections.some(
        (candidate) =>
          candidate.lineIndex === line.lineIndex &&
          candidate.quantity === line.quantity
      )
    )
  );
}

function sameCreditNoteOperation(
  note: CreditNote,
  input: CreateCreditNoteInput
): boolean {
  return (
    creditNoteLinesMatch(note.lines, input.lines) &&
    note.reason === input.reason &&
    note.returnStock === input.returnStock
  );
}

interface CreditNoteOperationInput {
  entity: EntityData;
  entityKey: { jobId?: string; saleId?: string };
  input: CreateCreditNoteInput;
  log: FastifyBaseLogger;
  prisma: PrismaClient;
  userId: string;
}

interface CreditNoteOperationResult {
  ambiguous: boolean;
  note: CreditNote;
}

function resumeOperation(
  input: CreditNoteOperationInput,
  pending: CreditNote
): Promise<CreditNoteOperationResult> {
  return resumeCreditNoteEmission({
    entity: input.entity,
    entityKey: input.entityKey,
    input: input.input,
    log: input.log,
    pending,
    prisma: input.prisma,
    userId: input.userId,
  });
}

async function recoverExistingCreditNoteOperation(
  input: CreditNoteOperationInput,
  existingNotes: CreditNote[]
): Promise<CreditNoteOperationResult | null> {
  // A repetição exata de uma devolução reutiliza sempre a operação já
  // registada, qualquer que seja o estado fiscal conhecido: uma emitida é
  // apenas devolvida; uma incógnita/falhada retoma pela mesma referência.
  // Assim a chave de idempotência enviada ao serviço nunca muda no retry.
  const sameOperation = existingNotes.find((note) =>
    sameCreditNoteOperation(note, input.input)
  );
  if (sameOperation?.status === "issued") {
    return { ambiguous: false, note: sameOperation };
  }
  if (sameOperation?.status === "issuing") {
    return await resumeOperation(input, sameOperation);
  }
  if (sameOperation?.status === "failed") {
    const otherPending = existingNotes.find(
      (note) => note.status === "issuing" && note.id !== sameOperation.id
    );
    if (otherPending) {
      throw new AppError("VALIDATION_ERROR", {
        message:
          "Há uma nota de crédito por reconciliar neste documento — resolve o estado dela antes de retomar outra operação.",
      });
    }
    return await resumeOperation(input, sameOperation);
  }

  // Uma operação diferente enquanto há uma incógnita continua proibida —
  // primeiro reconcilia-se o desfecho da referência já reservada.
  const pending = existingNotes.find((note) => note.status === "issuing");
  if (pending) {
    return await resumeOperation(input, pending);
  }

  // Uma nota falhada já teve devolução física/reembolso registados. Até ser
  // retomada pela mesma operação (ou existir reversão explícita), as suas
  // quantidades ficam reservadas: uma operação diferente não pode consumir o
  // teto fiscal nem duplicar os efeitos locais dessa devolução.
  const failedWithEffects = existingNotes.find(
    (note) => note.status === "failed"
  );
  if (failedWithEffects) {
    throw new AppError("VALIDATION_ERROR", {
      message:
        "Há uma nota de crédito falhada com efeitos locais por retomar neste documento — retoma a operação original antes de uma operação nova.",
    });
  }
  return null;
}

async function createCreditNoteForEntity(input: CreditNoteOperationInput) {
  const { prisma } = input;
  const existingNotes = await prisma.creditNote.findMany({
    orderBy: { createdAt: "asc" },
    where: input.entityKey,
  });
  const recovered = await recoverExistingCreditNoteOperation(
    input,
    existingNotes
  );
  if (recovered) {
    return recovered;
  }

  const config = await loadCreditNoteProviderConfig(prisma);
  const prepared = await prepareCreditNote(
    prisma,
    input.entity,
    input.entityKey,
    input.input,
    config
  );
  const { provider } = config;
  const refundMethod = predominantPaymentMethod(input.entity.payments);

  let issuedDocument: ExternalDocument | null = null;
  let issuanceId: string | null = null;
  let ambiguous = false;
  try {
    const created = await withInvoicingWriteGuard(
      () =>
        acquireInvoicingWriteAuthorization(prisma, provider, config, {
          ambiguousOnFailure: true,
        }),
      () => {
        if (!provider.createCreditNote) {
          throw new AppError("INVOICING_CAPABILITY_UNAVAILABLE");
        }
        return provider.createCreditNote(
          input.entity.invoiceDocId as string,
          prepared.providerDocKind,
          {
            lines: input.input.lines,
            reason: input.input.reason,
            reference: prepared.reference,
          }
        );
      }
    );
    issuedDocument = created?.document ?? null;
    issuanceId = created?.issuanceId ?? null;
  } catch (err) {
    if (err instanceof ProviderError && err.ambiguous) {
      ambiguous = true;
    } else if (isAppError(err) && err.details?.ambiguous === true) {
      ambiguous = true;
    } else {
      throw err;
    }
  }

  // Mesmo na escrita incerta a devolução física aconteceu — os efeitos
  // locais registam-se já e a reconciliação fiscal segue pela referência
  // na leitura das notas, que nunca emite uma segunda NC.
  const note = await recordLocalEffects({
    creditDocId: issuedDocument?.externalId ?? null,
    creditDocNumber: issuedDocument?.number ?? null,
    creditIssuanceId: issuanceId,
    entityKey: input.entityKey,
    input: input.input,
    originalDocId: input.entity.invoiceDocId as string,
    originalDocType: prepared.providerDocKind,
    prepared,
    prisma,
    refundMethod,
    status: ambiguous ? "issuing" : "issued",
    userId: input.userId,
  });
  return { ambiguous, note };
}

/** Retoma a emissão fiscal de uma operação já registada, sem repetir os
 * efeitos locais. A seleção, o motivo e a decisão de stock TÊM de ser os da
 * operação original. A referência é a mesma: o serviço de faturação
 * deduplica pela chave de idempotência e a escrita efetiva acontece uma
 * única vez. */
async function resumeCreditNoteEmission(input: {
  entity: EntityData;
  entityKey: { jobId?: string; saleId?: string };
  input: CreateCreditNoteInput;
  log: FastifyBaseLogger;
  pending: CreditNote;
  prisma: PrismaClient;
  userId: string;
}) {
  const { pending, prisma } = input;
  if (!sameCreditNoteOperation(pending, input.input)) {
    throw new AppError("VALIDATION_ERROR", {
      message:
        "Há uma nota de crédito por reconciliar neste documento — resolve o estado dela antes de uma operação nova.",
    });
  }

  const config = await loadCreditNoteProviderConfig(prisma);
  const { provider } = config;
  if (!provider.createCreditNote) {
    throw new AppError("INVOICING_CAPABILITY_UNAVAILABLE");
  }
  const docKind = input.entity.invoiceDocType as "FR" | "FS" | "FT";
  let issuedDocument: ExternalDocument | null = null;
  let issuanceId: string | null = null;
  let ambiguous = false;
  try {
    const created = await withInvoicingWriteGuard(
      () =>
        acquireInvoicingWriteAuthorization(prisma, provider, config, {
          ambiguousOnFailure: true,
        }),
      () => {
        if (!provider.createCreditNote) {
          throw new AppError("INVOICING_CAPABILITY_UNAVAILABLE");
        }
        return provider.createCreditNote(
          input.entity.invoiceDocId as string,
          docKind,
          {
            lines: input.input.lines,
            reason: input.input.reason,
            reference: pending.reference,
          }
        );
      }
    );
    issuedDocument = created?.document ?? null;
    issuanceId = created?.issuanceId ?? null;
  } catch (err) {
    if (err instanceof ProviderError && err.ambiguous) {
      ambiguous = true;
    } else if (isAppError(err) && err.details?.ambiguous === true) {
      ambiguous = true;
    } else {
      throw err;
    }
  }

  if (ambiguous) {
    input.log.warn(
      { reference: pending.reference },
      "credit note re-emission still uncertain — stays reconciling"
    );
    if (pending.status === "failed") {
      const uncertainAgain = await prisma.creditNote.update({
        data: { status: "issuing" },
        where: { id: pending.id },
      });
      return { ambiguous: true, note: uncertainAgain };
    }
    return { ambiguous: true, note: pending };
  }
  const note = await prisma.creditNote.update({
    data: {
      creditDocId: issuedDocument?.externalId ?? null,
      creditDocNumber: issuedDocument?.number ?? null,
      creditIssuanceId: issuanceId,
      status: "issued",
    },
    where: { id: pending.id },
  });
  return { ambiguous: false, note };
}

async function loadSaleEntity(
  prisma: PrismaClient,
  saleId: string
): Promise<EntityData | null> {
  const sale = await prisma.sale.findUnique({
    include: {
      items: true,
      payments: { select: { amount: true, method: true } },
    },
    where: { id: saleId },
  });
  if (!sale) {
    return null;
  }
  return {
    code: sale.saleCode,
    invoiceDocId: sale.invoiceDocId,
    invoiceDocType: sale.invoiceDocType,
    lines: sale.items.map((item) => ({
      partId: item.partId ?? null,
      quantity: item.quantity,
    })),
    payments: sale.payments.map((p) => ({
      amount: Number(p.amount),
      method: p.method,
    })),
  };
}

async function loadJobEntity(
  prisma: PrismaClient,
  jobId: string
): Promise<EntityData | null> {
  const [job, repairs, parts] = await Promise.all([
    prisma.job.findUnique({
      include: {
        payments: { select: { amount: true, method: true } },
      },
      where: { id: jobId },
    }),
    // A emissão lê repairs e parts com estes mesmos findMany sem ordem — as
    // linhas são imutáveis desde a criação, por isso a ordem natural é a
    // mesma nas duas leituras.
    prisma.jobRepair.findMany({ where: { jobId } }),
    prisma.jobPart.findMany({ where: { jobId } }),
  ]);
  if (!job) {
    return null;
  }
  // A fatura da reparação emite os serviços primeiro e as peças depois —
  // a mesma ordem do invoiceLinesFromJobRows da emissão.
  const lines: LocalLine[] = [
    ...repairs.map(() => ({ partId: null, quantity: 1 })),
    ...parts.map((part) => ({
      partId: part.partId ?? null,
      quantity: part.quantity,
    })),
  ];
  const payments = job.payments.map((p) => ({
    amount: Number(p.amount),
    method: p.method,
  }));
  return {
    code: job.jobCode,
    invoiceDocId: job.invoiceDocId,
    invoiceDocType: job.invoiceDocType,
    lines,
    payments,
  };
}

export async function createCreditNoteForSale(
  prisma: PrismaClient,
  saleId: string,
  input: CreateCreditNoteInput,
  userId: string,
  log: FastifyBaseLogger
) {
  const release = await acquireCreditNoteOperationLock(`sale:${saleId}`);
  try {
    const entity = await loadSaleEntity(prisma, saleId);
    if (!entity) {
      throw new AppError("SALE_NOT_FOUND");
    }
    return await createCreditNoteForEntity({
      entity,
      entityKey: { saleId },
      input,
      log,
      prisma,
      userId,
    });
  } finally {
    release();
  }
}

export async function createCreditNoteForJob(
  prisma: PrismaClient,
  jobId: string,
  input: CreateCreditNoteInput,
  userId: string,
  log: FastifyBaseLogger
) {
  const release = await acquireCreditNoteOperationLock(`job:${jobId}`);
  try {
    const entity = await loadJobEntity(prisma, jobId);
    if (!entity) {
      throw new AppError("JOB_NOT_FOUND");
    }
    return await createCreditNoteForEntity({
      entity,
      entityKey: { jobId },
      input,
      log,
      prisma,
      userId,
    });
  } finally {
    release();
  }
}

/** Lista as NCs locais de uma entidade e reconcilia as que ficaram incertas
 * com o estado que o serviço conhece — a referência é única por loja, por
 * isso a correspondência nunca admite uma segunda nota. */
export async function listCreditNotesForEntity(
  prisma: PrismaClient,
  entityKey: { jobId?: string; saleId?: string }
) {
  const notes = await prisma.creditNote.findMany({
    orderBy: { createdAt: "asc" },
    where: entityKey.jobId
      ? { jobId: entityKey.jobId }
      : { saleId: entityKey.saleId },
  });
  if (notes.length === 0) {
    return { items: notes };
  }
  const pending = notes.filter((n) => n.status === "issuing");
  if (pending.length === 0) {
    return { items: notes };
  }
  try {
    const { provider } = await loadCreditNoteProviderConfig(prisma);
    if (!provider.listCreditNotes) {
      return { items: notes };
    }
    const list = await provider.listCreditNotes(
      notes[0].originalDocId,
      notes[0].originalDocType as "FR" | "FS" | "FT"
    );
    const byReference = new Map(
      list.creditNotes.map((row) => [row.reference, row])
    );
    for (const note of pending) {
      const remote = byReference.get(note.reference);
      if (!remote) {
        continue;
      }
      if (remote.state === "created" || remote.state === "finalized") {
        await prisma.creditNote.update({
          data: {
            creditDocId: remote.externalId ?? note.creditDocId,
            creditDocNumber: remote.number ?? note.creditDocNumber,
            creditIssuanceId: remote.issuanceId ?? note.creditIssuanceId,
            status: "issued",
          },
          where: { id: note.id, status: "issuing" },
        });
        note.status = "issued";
        note.creditDocId = remote.externalId ?? note.creditDocId;
        note.creditDocNumber = remote.number ?? note.creditDocNumber;
      } else if (remote.state === "failed") {
        await prisma.creditNote.update({
          data: { status: "failed" },
          where: { id: note.id, status: "issuing" },
        });
        note.status = "failed";
      }
    }
  } catch {
    // A reconciliação é oportunista — a lista local é sempre servida.
  }
  return { items: notes };
}
