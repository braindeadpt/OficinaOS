import { Prisma, type PrismaClient } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import { marginVatCents, normalVatRatePercent } from "@shared/fiscal.js";
import type {
  CreateTradeInInput,
  UpdateTradeInInput,
} from "@shared/schemas/trade-in.schema.js";
import {
  count,
  create,
  findMany,
  findUnique,
  updateIfOffered,
} from "../repositories/trade-in.repository.js";
import { generateTradeInCode } from "../utils/trade-in-code.js";

const PAGE_SIZE_MAX = 100;

export interface TradeInListParams {
  limit?: number;
  page?: number;
  status?: string;
}

export async function listTradeIns(
  prisma: PrismaClient,
  params: TradeInListParams
) {
  const page = Math.max(1, params.page ?? 1);
  const limit = Math.min(PAGE_SIZE_MAX, Math.max(1, params.limit ?? 20));
  const where = params.status ? { status: params.status as never } : {};
  const [items, total] = await Promise.all([
    findMany(prisma, where, { createdAt: "desc" }, (page - 1) * limit, limit),
    count(prisma, where),
  ]);
  return { items, limit, page, total };
}

/** Campos pessoais do vendedor (morada e nº do documento de identificação)
 * e o preço de compra não saem da API sem a permissão respetiva — o que
 * não é devolvido não pode ser lido por clientes, XSS ou utilizadores
 * curiosos com acesso só operacional às retomas. */
export function projectTradeIn<T extends Record<string, unknown>>(
  tradeIn: T,
  options: { canViewCost: boolean; canViewPersonal: boolean }
): T {
  const {
    purchasePrice,
    sellerAddress,
    sellerIdNumber,
    sellerIdType,
    ...base
  } = tradeIn;
  return {
    ...base,
    ...(options.canViewPersonal
      ? { sellerAddress, sellerIdNumber, sellerIdType }
      : {}),
    ...(options.canViewCost ? { purchasePrice } : {}),
  } as T;
}

export async function getTradeIn(prisma: PrismaClient, id: string) {
  const tradeIn = await findUnique(prisma, id);
  if (!tradeIn) {
    throw new AppError("TRADE_IN_NOT_FOUND");
  }
  return tradeIn;
}

export async function createTradeIn(
  prisma: PrismaClient,
  input: CreateTradeInInput,
  createdById: string
) {
  const customer = await prisma.customer.findUnique({
    select: { id: true },
    where: { id: input.customerId },
  });
  if (!customer) {
    throw new AppError("CUSTOMER_NOT_FOUND");
  }
  const code = await generateTradeInCode(prisma);
  return await create(prisma, {
    code,
    condition: input.condition,
    createdById,
    customerId: input.customerId,
    color: input.color,
    deviceBrand: input.deviceBrand,
    deviceModel: input.deviceModel,
    functionalChecklist: input.functionalChecklist
      ? JSON.parse(JSON.stringify(input.functionalChecklist))
      : undefined,
    imei: input.imei,
    notes: input.notes,
    paymentMethod: input.paymentMethod,
    purchasePrice: input.purchasePrice,
    sellerAddress: input.sellerAddress,
    sellerIdNumber: input.sellerIdNumber,
    sellerIdType: input.sellerIdType,
    signatureDataUrl: input.signatureDataUrl,
    idDocumentVerified: input.idDocumentVerified ?? false,
    storage: input.storage,
  });
}

export async function getTradeInMarginReport(
  prisma: PrismaClient,
  params: { from?: string; to?: string }
) {
  const from = params.from
    ? new Date(`${params.from}T00:00:00.000Z`)
    : undefined;
  const to = params.to ? new Date(`${params.to}T23:59:59.999Z`) : undefined;
  const saleWhere = {
    tradeInId: { not: null },
    sale:
      from || to
        ? {
            createdAt: {
              ...(from ? { gte: from } : {}),
              ...(to ? { lte: to } : {}),
            },
          }
        : {},
  };
  const jobWhere = {
    tradeInId: { not: null },
    ...(from || to
      ? {
          createdAt: {
            ...(from ? { gte: from } : {}),
            ...(to ? { lte: to } : {}),
          },
        }
      : {}),
    job: {
      status: { not: "CANCELLED" as never },
    },
  };
  const [settings, saleLines, jobLines] = await Promise.all([
    prisma.shopSettings.findUnique({
      select: { fiscalRegion: true },
      where: { id: "default" },
    }),
    prisma.saleItem.findMany({
      include: {
        sale: { select: { createdAt: true } },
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
      where: saleWhere,
    }),
    prisma.jobPart.findMany({
      include: {
        job: { select: { createdAt: true } },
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
      where: jobWhere,
    }),
  ]);
  const ratePercent = normalVatRatePercent(settings?.fiscalRegion);
  const items = [
    ...saleLines.map((line) => ({
      date: line.sale.createdAt,
      device:
        `${line.tradeIn?.deviceBrand ?? ""} ${line.tradeIn?.deviceModel ?? ""}`.trim(),
      marginCents: Math.max(
        0,
        Math.round(Number(line.lineTotal) * 100) -
          frozenPurchaseCostCents(
            line.unitCostAtUse,
            line.tradeIn?.purchasePrice
          )
      ),
      purchasePriceCents: frozenPurchaseCostCents(
        line.unitCostAtUse,
        line.tradeIn?.purchasePrice
      ),
      salePriceCents: Math.round(Number(line.lineTotal) * 100),
      source: "SALE" as const,
      tradeInCode: line.tradeIn?.code ?? "",
      tradeInId: line.tradeIn?.id ?? "",
    })),
    ...jobLines.map((line) => ({
      date: line.createdAt,
      device:
        `${line.tradeIn?.deviceBrand ?? ""} ${line.tradeIn?.deviceModel ?? ""}`.trim(),
      marginCents: Math.max(
        0,
        Math.round(Number(line.unitPrice) * 100) -
          frozenPurchaseCostCents(
            line.unitCostAtUse,
            line.tradeIn?.purchasePrice
          )
      ),
      purchasePriceCents: frozenPurchaseCostCents(
        line.unitCostAtUse,
        line.tradeIn?.purchasePrice
      ),
      salePriceCents: Math.round(Number(line.unitPrice) * 100),
      source: "JOB" as const,
      tradeInCode: line.tradeIn?.code ?? "",
      tradeInId: line.tradeIn?.id ?? "",
    })),
  ]
    .filter((item) => item.tradeInId)
    .map((item) => ({
      ...item,
      vatOnMarginCents: marginVatCents(item.marginCents, ratePercent),
    }));
  return {
    items,
    ratePercent,
    totals: {
      marginCents: items.reduce((sum, item) => sum + item.marginCents, 0),
      vatOnMarginCents: items.reduce(
        (sum, item) => sum + item.vatOnMarginCents,
        0
      ),
    },
  };
}

function frozenPurchaseCostCents(
  unitCostAtUse: unknown,
  purchasePrice: unknown
): number {
  return Math.round(Number(unitCostAtUse ?? purchasePrice ?? 0) * 100);
}

/** Edits are only allowed while the offer hasn't been decided yet. */
export async function updateTradeIn(
  prisma: PrismaClient,
  id: string,
  input: UpdateTradeInInput
) {
  const tradeIn = await getTradeIn(prisma, id);
  if (tradeIn.status !== "OFFERED") {
    throw new AppError("TRADE_IN_INVALID_STATE");
  }
  const updatedCount = await updateIfOffered(prisma, id, {
    ...input,
    functionalChecklist: checklistForDb(input.functionalChecklist),
  } as Prisma.TradeInUpdateManyMutationInput);
  if (updatedCount === 0) {
    throw new AppError("TRADE_IN_INVALID_STATE");
  }
  const updated = await findUnique(prisma, id);
  if (!updated) {
    throw new AppError("TRADE_IN_NOT_FOUND");
  }
  return updated;
}

function checklistForDb(value: UpdateTradeInInput["functionalChecklist"]) {
  if (value === undefined) {
    return;
  }
  if (value === null) {
    return Prisma.JsonNull;
  }
  return JSON.parse(JSON.stringify(value));
}

const TRANSITIONS: Record<string, string[]> = {
  OFFERED: ["PURCHASED", "CANCELLED"],
  PURCHASED: [],
};

export async function transitionTradeIn(
  prisma: PrismaClient,
  id: string,
  target: string
) {
  const tradeIn = await getTradeIn(prisma, id);
  if (!(TRANSITIONS[tradeIn.status] ?? []).includes(target)) {
    throw new AppError("TRADE_IN_INVALID_STATE");
  }
  // The signed receipt is the legal proof of the purchase — a trade-in
  // cannot become PURCHASED without the seller's signature on file.
  if (target === "PURCHASED" && !tradeIn.signatureDataUrl) {
    throw new AppError("TRADE_IN_SIGNATURE_REQUIRED");
  }
  // A verificação da prova e a reclamação do estado correm na MESMA
  // transação: com o digitalId verificado fora, um apagamento/purga entre
  // a verificação e a conclusão completava a compra já sem a prova digital
  // que a habilitou. O SELECT … FOR UPDATE tranca a linha do anexo — um
  // apagamento concorrente ou espera por esta transação (e a compra
  // conclui com a prova verificada) ou commita primeiro (e a verificação
  // já não encontra o anexo ativo).
  return await prisma.$transaction(async (tx) => {
    if (target === "PURCHASED" && !tradeIn.idDocumentVerified) {
      const digitalIdRows = await tx.$queryRaw<{ id: string }[]>`
        SELECT id
        FROM trade_in_document_attachments
        WHERE "tradeInId" = ${id}
          AND kind = 'ID_DOCUMENT'
          AND "deletedAt" IS NULL
        LIMIT 1
        FOR UPDATE
      `;
      if (digitalIdRows.length === 0) {
        throw new AppError("TRADE_IN_ID_DOCUMENT_REQUIRED");
      }
    }
    // Conditional claim: two concurrent transitions must not both pass the
    // status check — the loser gets count 0 instead of a second transition.
    const claimed = await tx.tradeIn.updateMany({
      data: { status: target as never },
      where:
        target === "PURCHASED"
          ? {
              id,
              status: tradeIn.status,
              idDocumentVerified: tradeIn.idDocumentVerified,
              signatureDataUrl: tradeIn.signatureDataUrl,
            }
          : { id, status: tradeIn.status },
    });
    if (claimed.count === 0) {
      throw new AppError("TRADE_IN_INVALID_STATE");
    }
    return await tx.tradeIn.findUniqueOrThrow({ where: { id } });
  });
}
