import type { CreditNote, Prisma, PrismaClient } from "@generated/client";
import { AppError, isAppError } from "@shared/errors/app-error.js";
import type { FastifyBaseLogger } from "fastify";
import { getOrCreateShopSettings } from "../repositories/settings.repository.js";
import { createStockMovement } from "../repositories/stock-movement.repository.js";
import { isModuleEnabled } from "../utils/modules.js";
import { confirmedCreditedCents } from "./balance.service.js";
import type {
  CreditNoteSummary,
  ExternalDocument,
  ExternalDocumentLine,
  InvoicingProvider,
} from "./invoicing/provider.js";
import { ProviderError } from "./invoicing/provider.js";
import {
  acquireInvoicingWriteAuthorization,
  callInvoicingProvider,
  JOB_LINE_ORDER,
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
  refundMethod?: string;
  returnStock: boolean;
}

interface TradeInSnapshot {
  code: string;
  deviceBrand: string;
  deviceModel: string;
  id: string;
  purchasePrice: number | null;
}

interface LocalLine {
  /** Linha de catálogo com devolução de stock, quando é artigo. */
  partId: string | null;
  quantity: number;
  /** Equipamento de retoma vendido nesta linha (sempre quantidade 1). */
  tradeIn: TradeInSnapshot | null;
}

interface EntityData {
  code: string;
  creditNotes: { creditTotalCents: number; status: string }[];
  depositAmount: number;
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
  // Só números e strings são valores fiscais — booleanos, arrays e objetos
  // de uma resposta malformada não podem chegar ao Number(): false virava
  // 0 e um taxTotal false era aceite como IVA 0.
  if (typeof value !== "number" && typeof value !== "string") {
    return null;
  }
  // Uma string vazia ou só com espaços não é zero — Number(" ") dá 0 e
  // aceitava-se um total fiscal em branco como se fosse IVA 0.
  if (typeof value === "string" && value.trim().length === 0) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Um agregado presente mas inválido (em branco ou não numérico) NÃO é um
 * agregado ausente — é um total fiscal por verificar. Só a ausência real
 * (null/undefined) permite o fallback das linhas; o valor inválido falha
 * fechado, senão uma NC com netTotal em branco era creditada pela soma
 * bruta das linhas como se fosse autoritativa. */
function presentButInvalidAggregate(
  value: number | string | null | undefined
): boolean {
  return value !== null && value !== undefined && asNumber(value) === null;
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

/** Total bruto por linha do documento, ou null quando alguma linha não
 * traz o detalhe completo — o fallback da soma das linhas só é válido
 * com as linhas todas legíveis. */
function lineGrossesOrNull(document: ExternalDocument): number[] | null {
  const grosses = (document.lines ?? []).map((line) => {
    const net = asNumber(line.unitPriceNet);
    const qty = asNumber(line.quantity);
    const rate = asNumber(line.taxRateValue);
    if (net === null || qty === null || rate === null) {
      return null;
    }
    return net * qty * (1 + rate / 100);
  });
  if (grosses.some((gross) => gross === null)) {
    return null;
  }
  return grosses as number[];
}

export function creditTotalsFromDocument(
  document: ExternalDocument,
  selections: CreditNoteLineInput[]
): { lineAmountsCents: number[]; totalCents: number } | null {
  const docLines = document.lines ?? [];
  const grossesOrNull = lineGrossesOrNull(document);
  if (!grossesOrNull) {
    return null;
  }
  const grosses = grossesOrNull;
  const sumLines = grosses.reduce((s, g) => s + g, 0);
  if (sumLines <= 0) {
    return null;
  }
  const net = asNumber(document.netTotal);
  if (
    presentButInvalidAggregate(document.netTotal) ||
    presentButInvalidAggregate(document.taxTotal)
  ) {
    return null;
  }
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
  return allocateScaledCreditCents(docLines, grosses, selections, scale);
}

/** Rateio em cêntimos da seleção: valor exato (fracionário) por linha,
 * distribuído pelo método do maior resto com o índice a desempatar — uma
 * seleção de TODAS as linhas totaliza exatamente o total do documento
 * original, nunca um cêntimo a mais ou a menos por arredondamentos
 * independentes. */
function allocateScaledCreditCents(
  docLines: ExternalDocumentLine[],
  grosses: number[],
  selections: CreditNoteLineInput[],
  scale: number
): { lineAmountsCents: number[]; totalCents: number } | null {
  const exacts: number[] = [];
  for (const selection of selections) {
    const gross = grosses[selection.lineIndex];
    const docQty = asNumber(docLines[selection.lineIndex]?.quantity);
    if (gross === undefined || docQty === null || docQty <= 0) {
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

/** Total bruto fiscal do documento tal como devolvido pelo serviço —
 * usado para medir o collectible original e o total autoritativo da NC. */
function documentGrossTotalCents(document: ExternalDocument): number | null {
  const net = asNumber(document.netTotal);
  const tax = asNumber(document.taxTotal);
  if (
    presentButInvalidAggregate(document.netTotal) ||
    presentButInvalidAggregate(document.taxTotal)
  ) {
    return null;
  }
  // O par agregado é autoritativo por si só: com netTotal explícito o total
  // fiscal não depende do detalhe das linhas. A ausência de taxTotal nesse
  // caso não é IVA 0% — é um total por verificar e falha fechado.
  if (net !== null) {
    if (tax === null) {
      return null;
    }
    const aggregate = net + tax;
    if (!Number.isFinite(aggregate) || aggregate < 0) {
      return null;
    }
    return Math.round(aggregate * 100);
  }
  // Sem netTotal o fallback é a soma bruta das linhas — só representa o
  // total fiscal quando não há desconto global por ratear, e exige o
  // detalhe completo de todas as linhas.
  if (unresolvedGlobalDiscount(document)) {
    return null;
  }
  const grossesOrNull = lineGrossesOrNull(document);
  if (!grossesOrNull) {
    return null;
  }
  const sumLines = grossesOrNull.reduce((sum, gross) => sum + gross, 0);
  if (!Number.isFinite(sumLines) || sumLines < 0) {
    return null;
  }
  return Math.round(sumLines * 100);
}

function paidTotalCents(entity: EntityData): number {
  const deposit = Math.round(entity.depositAmount * 100);
  const payments = entity.payments.reduce(
    (sum, payment) => sum + Math.round(payment.amount * 100),
    0
  );
  return deposit + payments;
}

/** Dinheiro efetivamente a devolver: nunca o valor creditado inteiro quando
 * parte da fatura continua por cobrar. */
function refundableCreditCents(input: {
  creditedBeforeCents: number;
  creditTotalCents: number;
  originalTotalCents: number;
  paidCents: number;
}): number {
  const collectibleAfter = Math.max(
    0,
    input.originalTotalCents -
      input.creditedBeforeCents -
      input.creditTotalCents
  );
  return Math.max(
    0,
    Math.min(input.creditTotalCents, input.paidCents - collectibleAfter)
  );
}

async function authoritativeCreditTotalCents(
  provider: InvoicingProvider,
  document: ExternalDocument
): Promise<number | null> {
  const direct = documentGrossTotalCents(document);
  if (direct !== null && direct > 0) {
    return direct;
  }
  if (!(document.externalId && provider.getDocument)) {
    return null;
  }
  const reread = await callInvoicingProvider(() =>
    provider.getDocument(document.externalId as string, "NC")
  );
  const total = documentGrossTotalCents(reread);
  return total !== null && total > 0 ? total : null;
}

function predominantPaymentMethod(
  payments: { amount: number; method: string }[]
): string {
  const totals = new Map<string, number>();
  // O método predominante é o do dinheiro que ainda está na caixa — os
  // reembolsos (linhas negativas) abatem ao total do método. Sem o líquido,
  // uma venda 60€ numerário + 40€ cartão já reembolsada dos 60€ continuava
  // a propor numerário quando só resta o cartão.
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

type StockReturn =
  | { partId: string; quantity: number }
  | { quantity: 1; tradeIn: TradeInSnapshot };

interface PreparedCreditNote {
  creditAmountsCents: number[];
  creditTotalCents: number;
  originalTotalCents: number;
  reference: string;
  stockReturns: StockReturn[];
}

function assertCreditableOriginalTotal(
  originalTotalCents: number | null
): number {
  if (originalTotalCents === null) {
    throw new AppError("VALIDATION_ERROR", {
      message: "Não foi possível verificar o total fiscal da fatura original.",
    });
  }
  if (originalTotalCents <= 0) {
    throw new AppError("VALIDATION_ERROR", {
      message: "Esta fatura tem total 0 €; não há nada a creditar.",
    });
  }
  // Verificado antes do POST fiscal: um original fora do limite inteiro
  // faria a escrita local falhar com a NC já emitida no serviço.
  if (originalTotalCents > MAX_POSTGRES_INT) {
    throw new AppError("VALIDATION_ERROR", {
      message:
        "O total da fatura original excede o limite suportado pela aplicação.",
    });
  }
  return originalTotalCents;
}

function stockReturnsForSelection(
  entity: EntityData,
  input: CreateCreditNoteInput
): StockReturn[] {
  const stockReturns: StockReturn[] = [];
  if (!input.returnStock) {
    return stockReturns;
  }
  for (const selection of input.lines) {
    const local = entity.lines[selection.lineIndex];
    if (local?.partId) {
      stockReturns.push({
        partId: local.partId,
        quantity: Math.min(selection.quantity, local.quantity),
      });
    } else if (local?.tradeIn) {
      stockReturns.push({ quantity: 1, tradeIn: local.tradeIn });
    }
  }
  return stockReturns;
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
    callInvoicingProvider(() =>
      provider.getDocument(entity.invoiceDocId as string, docKind)
    ),
    callInvoicingProvider(() =>
      (
        provider.listCreditNotes as NonNullable<typeof provider.listCreditNotes>
      )(entity.invoiceDocId as string, docKind)
    ),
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

  const originalTotalCents = assertCreditableOriginalTotal(
    documentGrossTotalCents(document)
  );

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

  const stockReturns = stockReturnsForSelection(entity, input);

  const reference = await nextCreditReference(prisma, entityKey, entity.code);
  return {
    creditAmountsCents: totals.lineAmountsCents,
    creditTotalCents: totals.totalCents,
    originalTotalCents,
    providerDocKind: docKind,
    reference,
    stockReturns,
  };
}

async function lockCreditNoteEntityRow(
  tx: Prisma.TransactionClient,
  entityKey: { jobId?: string; saleId?: string }
): Promise<void> {
  if (entityKey.saleId) {
    await tx.$queryRaw`SELECT "id" FROM "sales" WHERE "id" = ${entityKey.saleId} FOR UPDATE`;
  } else if (entityKey.jobId) {
    await tx.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${entityKey.jobId} FOR UPDATE`;
  }
}

async function lockAndLoadCreditNoteEntity(
  tx: Prisma.TransactionClient,
  entityKey: { jobId?: string; saleId?: string }
): Promise<EntityData | null> {
  await lockCreditNoteEntityRow(tx, entityKey);
  return await loadEntityForCreditNoteKey(
    tx as unknown as PrismaClient,
    entityKey
  );
}

async function applyStockReturns(
  tx: Prisma.TransactionClient,
  input: {
    prepared: PreparedCreditNote;
    userId: string;
  }
): Promise<string[]> {
  const dirtyPartIds: string[] = [];
  for (const stock of input.prepared.stockReturns) {
    if ("partId" in stock) {
      const updated = await tx.partsCatalog.update({
        data: { stockQuantity: { increment: stock.quantity } },
        select: { stockQuantity: true },
        where: { id: stock.partId },
      });
      await createStockMovement(tx, {
        balanceAfter: updated.stockQuantity,
        createdById: input.userId,
        note: `Devolução ${input.prepared.reference}`,
        partId: stock.partId,
        quantity: stock.quantity,
        reference: input.prepared.reference,
        type: "RETURN",
      });
      dirtyPartIds.push(stock.partId);
    } else {
      // A transição condicionada não ressuscita uma retoma que entretanto
      // já tenha sido vendida noutro documento: nesse caso toda a NC falha
      // antes de qualquer efeito parcial de stock ou caixa.
      const returned = await tx.tradeIn.updateMany({
        data: { status: "PURCHASED" },
        where: { id: stock.tradeIn.id, status: "SOLD" },
      });
      if (returned.count !== 1) {
        throw new AppError("TRADE_IN_INVALID_STATE");
      }
      await createStockMovement(tx, {
        balanceAfter: 1,
        createdById: input.userId,
        note: `Retoma devolvida ${stock.tradeIn.code}`,
        partCategory: "TRADE_IN",
        partCode: stock.tradeIn.code,
        partId: null,
        // O snapshot cabe no limite da coluna do livro de stock (120) — a
        // retoma fica ligada pelo tradeInId, onde está o nome completo.
        partName:
          `${stock.tradeIn.deviceBrand} ${stock.tradeIn.deviceModel}`.slice(
            0,
            120
          ),
        quantity: 1,
        reference: input.prepared.reference,
        tradeInId: stock.tradeIn.id,
        type: "RETURN",
        unitCost: stock.tradeIn.purchasePrice,
      });
    }
  }
  return dirtyPartIds;
}

async function writeCreditNoteRefund(
  tx: Prisma.TransactionClient,
  input: {
    createdById: string;
    entityKey: { jobId?: string; saleId?: string };
    reference: string;
    refundCents: number;
    refundMethod: string;
  }
): Promise<void> {
  if (input.refundCents <= 0) {
    return;
  }
  const negativeAmount = -(input.refundCents / 100);
  if (input.entityKey.saleId) {
    await tx.salePayment.create({
      data: {
        amount: negativeAmount,
        method: input.refundMethod as never,
        reference: input.reference,
        saleId: input.entityKey.saleId,
      },
    });
  } else if (input.entityKey.jobId) {
    await tx.payment.create({
      data: {
        amount: negativeAmount,
        createdById: input.createdById,
        method: input.refundMethod as never,
        note: `Reembolso ${input.reference}`,
        reference: input.reference,
        jobId: input.entityKey.jobId,
      },
    });
  }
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
  status: "issuing" | "issued";
  creditDocId?: string | null;
  creditDocNumber?: string | null;
  creditIssuanceId?: string | null;
  userId: string;
}) {
  const { prisma, prepared } = input;
  const dirtyPartIds: string[] = [];
  const note = await prisma.$transaction(async (tx) => {
    // A mesma linha de entidade serializa pagamentos e reembolsos: o cálculo
    // do dinheiro relê pagamentos/créditos já com a linha bloqueada, não uma
    // fotografia anterior ao POST fiscal externo.
    const freshEntity = await lockAndLoadCreditNoteEntity(tx, input.entityKey);
    if (!freshEntity) {
      throw new AppError("VALIDATION_ERROR", {
        message: "A entidade da nota de crédito já não existe.",
      });
    }
    const refundCents =
      input.status === "issued"
        ? refundableCreditCents({
            creditTotalCents: prepared.creditTotalCents,
            creditedBeforeCents: confirmedCreditedCents(
              freshEntity.creditNotes
            ),
            originalTotalCents: prepared.originalTotalCents,
            paidCents: paidTotalCents(freshEntity),
          })
        : 0;
    const refundMethod =
      input.input.refundMethod ??
      predominantPaymentMethod(freshEntity.payments);

    dirtyPartIds.push(
      ...(await applyStockReturns(tx, {
        prepared,
        userId: input.userId,
      }))
    );
    await writeCreditNoteRefund(tx, {
      createdById: input.userId,
      entityKey: input.entityKey,
      reference: prepared.reference,
      refundCents,
      refundMethod,
    });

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
        originalTotalCents: prepared.originalTotalCents,
        reason: input.input.reason,
        reference: prepared.reference,
        refundMethod,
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

interface CreditNoteEmissionResult {
  ambiguous: boolean;
  issuanceId: string | null;
  issuedDocument: ExternalDocument | null;
}

async function requestCreditNoteEmission(input: {
  config: Awaited<ReturnType<typeof loadCreditNoteProviderConfig>>;
  docKind: "FR" | "FS" | "FT";
  invoiceDocId: string;
  lines: CreditNoteLineInput[];
  prisma: PrismaClient;
  reason: string;
  reference: string;
}): Promise<CreditNoteEmissionResult> {
  const { provider } = input.config;
  let issuedDocument: ExternalDocument | null = null;
  let issuanceId: string | null = null;
  let ambiguous = false;
  try {
    const created = await withInvoicingWriteGuard(
      () =>
        acquireInvoicingWriteAuthorization(
          input.prisma,
          provider,
          input.config
        ),
      () => {
        if (!provider.createCreditNote) {
          throw new AppError("INVOICING_CAPABILITY_UNAVAILABLE");
        }
        return callInvoicingProvider(() =>
          (
            provider.createCreditNote as NonNullable<
              typeof provider.createCreditNote
            >
          )(input.invoiceDocId, input.docKind, {
            lines: input.lines,
            reason: input.reason,
            reference: input.reference,
          })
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
  return { ambiguous, issuanceId, issuedDocument };
}

/** Lê o total fiscal da NC criada. Qualquer falha de leitura ou documento
 * incompleto devolve null — o chamador conserva a operação como incógnita,
 * nunca fecha dinheiro com a estimativa local. */
async function readAuthoritativeCreditTotalCents(
  provider: InvoicingProvider,
  document: ExternalDocument | null
): Promise<number | null> {
  if (!document?.externalId || document.externalId.trim().length === 0) {
    return null;
  }
  try {
    return await authoritativeCreditTotalCents(provider, document);
  } catch {
    return null;
  }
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
  const emission = await requestCreditNoteEmission({
    config,
    docKind: prepared.providerDocKind,
    invoiceDocId: input.entity.invoiceDocId as string,
    lines: input.input.lines,
    prisma,
    reason: input.input.reason,
    reference: prepared.reference,
  });
  const readTotalCents = emission.ambiguous
    ? null
    : await readAuthoritativeCreditTotalCents(
        config.provider,
        emission.issuedDocument
      );
  // Um total devolvido fora do intervalo da coluna falharia a escrita local
  // depois do POST fiscal — a NC existiria no serviço sem linha recuperável.
  // Tal como uma leitura inconclusiva, fica por verificar: a linha grava-se
  // como incógnita e a reconciliação decide com o documento real.
  const authoritativeTotalCents =
    readTotalCents !== null && readTotalCents <= MAX_POSTGRES_INT
      ? readTotalCents
      : null;
  const ambiguous = emission.ambiguous || authoritativeTotalCents === null;

  // Enquanto o desfecho fiscal é incógnito não existe ainda um total
  // autoritativo da NC. O stock devolvido registra-se já (a devolução física
  // aconteceu), mas o valor local fica zero e NENHUM reembolso sai da caixa:
  // ambos são fechados na reconciliação, a partir do documento fiscal real.
  const effectivePrepared: PreparedCreditNote = {
    ...prepared,
    creditTotalCents: authoritativeTotalCents ?? 0,
  };
  // Mesmo na escrita incerta a devolução física aconteceu — o stock
  // registra-se já e a reconciliação fiscal segue pela referência na leitura
  // das notas, que nunca emite uma segunda NC nem repete esse movimento.
  const note = await recordLocalEffects({
    creditDocId: emission.issuedDocument?.externalId ?? null,
    creditDocNumber: emission.issuedDocument?.number ?? null,
    creditIssuanceId: emission.issuanceId,
    entityKey: input.entityKey,
    input: input.input,
    originalDocId: input.entity.invoiceDocId as string,
    originalDocType: prepared.providerDocKind,
    prepared: effectivePrepared,
    prisma,
    status: ambiguous ? "issuing" : "issued",
    userId: input.userId,
  });
  return { ambiguous, note };
}

async function refundAlreadyRecordedCents(
  tx: Prisma.TransactionClient,
  entityKey: { jobId?: string; saleId?: string },
  reference: string
): Promise<number> {
  const rows = entityKey.saleId
    ? await tx.salePayment.findMany({
        select: { amount: true },
        where: {
          amount: { lt: 0 },
          reference,
          saleId: entityKey.saleId,
        },
      })
    : await tx.payment.findMany({
        select: { amount: true },
        where: {
          amount: { lt: 0 },
          reference,
          jobId: entityKey.jobId,
        },
      });
  return rows.reduce(
    (sum, row) => sum + Math.abs(Math.round(Number(row.amount) * 100)),
    0
  );
}

async function loadEntityForCreditNoteKey(
  prisma: PrismaClient,
  entityKey: { jobId?: string; saleId?: string }
): Promise<EntityData | null> {
  if (entityKey.saleId) {
    return await loadSaleEntity(prisma, entityKey.saleId);
  }
  if (entityKey.jobId) {
    return await loadJobEntity(prisma, entityKey.jobId);
  }
  return null;
}

function creditNoteEntityKey(
  note: CreditNote
): { jobId?: string; saleId?: string } | null {
  if (note.saleId) {
    return { saleId: note.saleId };
  }
  if (note.jobId) {
    return { jobId: note.jobId };
  }
  return null;
}

/** Fecha uma operação cuja NC já existe no serviço: copia o total fiscal
 * autoritativo para a linha local e só então escreve o reembolso calculado
 * desse total. Reembolsos antigos com a mesma referência contam para o
 * já registado — a reconciliação nunca duplica a saída de caixa. */
async function finalizeCreditNoteAsIssued(input: {
  creditDocId: string | null;
  creditDocNumber: string | null;
  creditIssuanceId: string | null;
  document: ExternalDocument;
  note: CreditNote;
  prisma: PrismaClient;
  provider: InvoicingProvider;
}): Promise<CreditNote | null> {
  // As leituras fiscais dentro da finalização são inconclusivas quando
  // falham — nunca derrubam a retomada: o chamador conserva a operação
  // como incógnita (issuing) e a reconciliação volta a tentar. Apenas as
  // falhas da transação local continuam a propagar-se.
  let creditTotalCents: number | null = null;
  try {
    creditTotalCents = await authoritativeCreditTotalCents(
      input.provider,
      input.document
    );
  } catch {
    creditTotalCents = null;
  }
  if (
    creditTotalCents === null ||
    creditTotalCents <= 0 ||
    creditTotalCents > MAX_POSTGRES_INT
  ) {
    return null;
  }
  const entityKey = creditNoteEntityKey(input.note);
  if (!entityKey) {
    return null;
  }
  let originalTotalCents = input.note.originalTotalCents;
  if (originalTotalCents === null || originalTotalCents === undefined) {
    try {
      const original = await callInvoicingProvider(() =>
        input.provider.getDocument(
          input.note.originalDocId,
          input.note.originalDocType as "FR" | "FS" | "FT"
        )
      );
      originalTotalCents = documentGrossTotalCents(original);
    } catch {
      return null;
    }
  }
  if (
    originalTotalCents === null ||
    originalTotalCents === undefined ||
    originalTotalCents <= 0 ||
    originalTotalCents > MAX_POSTGRES_INT
  ) {
    return null;
  }

  return await input.prisma.$transaction(async (tx) => {
    const entity = await lockAndLoadCreditNoteEntity(tx, entityKey);
    if (!entity) {
      return null;
    }
    const alreadyRefundedCents = await refundAlreadyRecordedCents(
      tx,
      entityKey,
      input.note.reference
    );
    // A nota em finalização nunca está 'issued' nesta leitura, por isso a
    // soma dos créditos confirmados é já o creditado antes desta nota —
    // incógnitas e falhadas não abatem ao collectible.
    const creditedBeforeThisNoteCents = confirmedCreditedCents(
      entity.creditNotes
    );
    // O pago lido inclui reembolsos já registados com esta referência. Para
    // calcular o reembolso devido retira-se esse efeito; depois compara-se o
    // devido com o que já saiu e escreve-se apenas a diferença em falta.
    const paidBeforeThisRefundCents =
      paidTotalCents(entity) + alreadyRefundedCents;
    const refundDueCents = refundableCreditCents({
      creditedBeforeCents: creditedBeforeThisNoteCents,
      creditTotalCents,
      originalTotalCents,
      paidCents: paidBeforeThisRefundCents,
    });
    const refundToWriteCents = Math.max(
      0,
      refundDueCents - alreadyRefundedCents
    );
    const refundMethod =
      input.note.refundMethod ?? predominantPaymentMethod(entity.payments);
    await writeCreditNoteRefund(tx, {
      createdById: input.note.createdById,
      entityKey,
      reference: input.note.reference,
      refundCents: refundToWriteCents,
      refundMethod,
    });
    return await tx.creditNote.update({
      data: {
        creditDocId: input.creditDocId,
        creditDocNumber: input.creditDocNumber,
        creditIssuanceId: input.creditIssuanceId,
        creditTotalCents,
        originalTotalCents,
        status: "issued",
      },
      where: { id: input.note.id },
    });
  });
}

/** Retoma a emissão fiscal de uma operação já registada, sem repetir os
 * efeitos locais. A seleção, o motivo e a decisão de stock TÊM de ser os da
 * operação original. A referência é a mesma: o serviço de faturação
 * deduplica pela chave de idempotência e a escrita efetiva acontece uma
 * única vez. */
/** Uma retomada incógnita mantém a operação reconciliável. Um POST
 * confirmado sem total verificável conserva a identidade fiscal do
 * documento na linha — a reconciliação parte dela e nunca emite uma
 * segunda NC. Sem confirmação não se sobrepõe o que já lá estava. */
async function markCreditNoteUncertainAgain(input: {
  issuanceId: string | null;
  issuedDocument: ExternalDocument | null;
  pending: CreditNote;
  prisma: PrismaClient;
}): Promise<CreditNote> {
  const { issuanceId, issuedDocument, pending, prisma } = input;
  const confirmedDocId =
    issuedDocument?.externalId && issuedDocument.externalId.trim().length > 0
      ? issuedDocument.externalId
      : null;
  if (!(pending.status === "failed" || confirmedDocId)) {
    return pending;
  }
  return await prisma.creditNote.update({
    data: {
      ...(confirmedDocId
        ? {
            creditDocId: confirmedDocId,
            creditDocNumber: issuedDocument?.number ?? null,
            creditIssuanceId: issuanceId,
          }
        : {}),
      status: "issuing",
    },
    where: { id: pending.id },
  });
}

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
  const emission = await requestCreditNoteEmission({
    config,
    docKind,
    invoiceDocId: input.entity.invoiceDocId as string,
    lines: input.input.lines,
    prisma,
    reason: input.input.reason,
    reference: pending.reference,
  });
  const { issuanceId, issuedDocument } = emission;
  let ambiguous = emission.ambiguous;

  if (!ambiguous) {
    if (
      !issuedDocument?.externalId ||
      issuedDocument.externalId.trim().length === 0
    ) {
      ambiguous = true;
    } else {
      const finalized = await finalizeCreditNoteAsIssued({
        creditDocId: issuedDocument.externalId,
        creditDocNumber: issuedDocument.number ?? null,
        creditIssuanceId: issuanceId,
        document: issuedDocument,
        note: pending,
        prisma,
        provider,
      });
      if (finalized) {
        return { ambiguous: false, note: finalized };
      }
      // O POST foi confirmado mas o documento lido não traz um total fiscal
      // verificável: a operação continua incógnita, nunca fecha com estimativa.
      ambiguous = true;
    }
  }

  if (ambiguous) {
    input.log.warn(
      { reference: pending.reference },
      "credit note re-emission still uncertain — stays reconciling"
    );
    const note = await markCreditNoteUncertainAgain({
      issuanceId,
      issuedDocument,
      pending,
      prisma,
    });
    return { ambiguous: true, note };
  }

  throw new AppError("INVOICING_PROVIDER_FAILED");
}

async function loadSaleEntity(
  prisma: PrismaClient,
  saleId: string
): Promise<EntityData | null> {
  const sale = await prisma.sale.findUnique({
    include: {
      creditNotes: { select: { creditTotalCents: true, status: true } },
      items: {
        include: {
          tradeIn: {
            select: {
              code: true,
              deviceBrand: true,
              deviceModel: true,
              id: true,
              purchasePrice: true,
            },
          },
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      },
      payments: { select: { amount: true, method: true } },
    },
    where: { id: saleId },
  });
  if (!sale) {
    return null;
  }
  return {
    code: sale.saleCode,
    creditNotes: sale.creditNotes.map((note) => ({
      creditTotalCents: note.creditTotalCents,
      status: note.status,
    })),
    depositAmount: 0,
    invoiceDocId: sale.invoiceDocId,
    invoiceDocType: sale.invoiceDocType,
    lines: sale.items.map((item) => ({
      partId: item.partId ?? null,
      quantity: item.quantity,
      tradeIn: item.tradeIn
        ? {
            code: item.tradeIn.code,
            deviceBrand: item.tradeIn.deviceBrand,
            deviceModel: item.tradeIn.deviceModel,
            id: item.tradeIn.id,
            purchasePrice: Number(item.tradeIn.purchasePrice),
          }
        : null,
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
        creditNotes: { select: { creditTotalCents: true, status: true } },
        payments: { select: { amount: true, method: true } },
      },
      where: { id: jobId },
    }),
    prisma.jobRepair.findMany({
      orderBy: JOB_LINE_ORDER,
      where: { jobId },
    }),
    prisma.jobPart.findMany({
      include: {
        tradeIn: {
          select: {
            code: true,
            deviceBrand: true,
            deviceModel: true,
            id: true,
            purchasePrice: true,
          },
        },
      },
      orderBy: JOB_LINE_ORDER,
      where: { jobId },
    }),
  ]);
  if (!job) {
    return null;
  }
  // A fatura da reparação emite os serviços primeiro e as peças depois —
  // a mesma ordem do invoiceLinesFromJobRows da emissão.
  const lines: LocalLine[] = [
    ...repairs.map(() => ({ partId: null, quantity: 1, tradeIn: null })),
    ...parts.map((part) => ({
      partId: part.partId ?? null,
      quantity: part.quantity,
      tradeIn: part.tradeIn
        ? {
            code: part.tradeIn.code,
            deviceBrand: part.tradeIn.deviceBrand,
            deviceModel: part.tradeIn.deviceModel,
            id: part.tradeIn.id,
            purchasePrice: Number(part.tradeIn.purchasePrice),
          }
        : null,
    })),
  ];
  const payments = job.payments.map((p) => ({
    amount: Number(p.amount),
    method: p.method,
  }));
  return {
    code: job.jobCode,
    creditNotes: job.creditNotes.map((note) => ({
      creditTotalCents: note.creditTotalCents,
      status: note.status,
    })),
    depositAmount: Number(job.depositAmount),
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

async function reconcilePendingCreditNote(
  prisma: PrismaClient,
  provider: InvoicingProvider,
  note: CreditNote,
  remote: CreditNoteSummary
): Promise<void> {
  if (remote.state === "failed") {
    await prisma.creditNote.update({
      data: { status: "failed" },
      where: { id: note.id, status: "issuing" },
    });
    note.status = "failed";
    return;
  }
  if (!(remote.state === "created" || remote.state === "finalized")) {
    return;
  }
  if (!remote.externalId || remote.externalId.trim().length === 0) {
    return;
  }
  const document = await callInvoicingProvider(() =>
    provider.getDocument(remote.externalId as string, "NC")
  );
  const finalized = await finalizeCreditNoteAsIssued({
    creditDocId: remote.externalId,
    creditDocNumber: remote.number ?? note.creditDocNumber,
    creditIssuanceId: remote.issuanceId ?? note.creditIssuanceId,
    document,
    note,
    prisma,
    provider,
  });
  if (!finalized) {
    return;
  }
  note.status = finalized.status as CreditNote["status"];
  note.creditDocId = finalized.creditDocId;
  note.creditDocNumber = finalized.creditDocNumber;
  note.creditIssuanceId = finalized.creditIssuanceId;
  note.creditTotalCents = finalized.creditTotalCents;
}

/** Lista as NCs locais de uma entidade e reconcilia as que ficaram incertas
 * com o estado que o serviço conhece — a referência é única por loja, por
 * isso a correspondência nunca admite uma segunda nota. */
async function listCreditNotesForEntityLocked(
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
    const list = await callInvoicingProvider(() =>
      (
        provider.listCreditNotes as NonNullable<typeof provider.listCreditNotes>
      )(notes[0].originalDocId, notes[0].originalDocType as "FR" | "FS" | "FT")
    );
    const byReference = new Map(
      list.creditNotes.map((row) => [row.reference, row])
    );
    for (const note of pending) {
      const remote = byReference.get(note.reference);
      if (remote) {
        await reconcilePendingCreditNote(prisma, provider, note, remote);
      }
    }
  } catch {
    // A reconciliação é oportunista — a lista local é sempre servida.
  }
  return { items: notes };
}

export async function listCreditNotesForEntity(
  prisma: PrismaClient,
  entityKey: { jobId?: string; saleId?: string }
) {
  const key = entityKey.jobId
    ? `job:${entityKey.jobId}`
    : `sale:${entityKey.saleId}`;
  const release = await acquireCreditNoteOperationLock(key);
  try {
    return await listCreditNotesForEntityLocked(prisma, entityKey);
  } finally {
    release();
  }
}
