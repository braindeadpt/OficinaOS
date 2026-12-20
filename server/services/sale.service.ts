import type { Prisma, PrismaClient } from "@generated/client";
import { AppError } from "@shared/errors/app-error.js";
import { normalVatRatePercent } from "@shared/fiscal.js";
import type { CreateSaleInput } from "@shared/schemas/sale.schema";
import { resolveShopTimezone } from "@shared/timezones";
import type { FastifyInstance } from "fastify";
import {
  createSale,
  decrementStock,
  findCatalogPartsByIds,
  findSaleSortKey,
} from "../repositories/sale.repository.js";
import { getOrCreateShopSettings } from "../repositories/settings.repository.js";
import { createStockMovement } from "../repositories/stock-movement.repository.js";
import {
  keysetOrderBy,
  requireKeysetCursor,
  withKeyset,
} from "../utils/keyset.js";
import { generateSaleCode } from "../utils/sale-code.js";
import {
  addCalendarDays,
  dayRange,
  localDayRange,
} from "../utils/time-range.js";
import { alertLowStock } from "./low-stock.service.js";
import { markStoreDirty } from "./storefront.service.js";

export interface CreateSaleResult {
  id: string;
  saleCode: string;
}

interface PreparedSaleItem {
  balanceAfter: number;
  category: string;
  itemCode: string | null;
  lineCents: number;
  lineTotal: number;
  marginScheme: boolean;
  name: string;
  partId: string | null;
  quantity: number;
  tradeInId: string | null;
  unitCostAtUse: number | null;
  unitPrice: number;
}

function resolveSaleItemCode(
  catalogCode: string | undefined,
  tradeInCode: string | undefined,
  partId: string | undefined
): string | null {
  if (catalogCode) {
    return catalogCode;
  }
  if (tradeInCode) {
    return tradeInCode;
  }
  return partId ? null : "ACC-GENERICO";
}

async function decrementSaleStock(
  tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0],
  items: PreparedSaleItem[]
): Promise<void> {
  for (const item of items) {
    if (!item.partId) {
      continue;
    }
    const updated = await decrementStock(tx, item.partId, item.quantity);
    if (!updated) {
      throw new AppError("INSUFFICIENT_STOCK");
    }
    item.balanceAfter = updated.balanceAfter;
    if (!item.tradeInId) {
      item.unitCostAtUse = updated.costPrice;
    }
  }
}

async function writeSaleStockMovements(
  tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0],
  items: PreparedSaleItem[],
  userId: string
): Promise<void> {
  // Sequential writes preserve balanceAfter order when two lines share a
  // partId — parallel creates in one transaction can interleave out of order.
  for (const item of items) {
    if (!item.partId) {
      continue;
    }
    await createStockMovement(tx, {
      balanceAfter: item.balanceAfter,
      createdById: userId,
      partId: item.partId,
      quantity: -item.quantity,
      type: "CONSUMPTION",
    });
  }
}

async function claimTradeInsForSale(
  tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0],
  tradeInIds: string[]
): Promise<void> {
  // Dedupe first — a repeated id would make the second updateMany see SOLD
  // and throw TRADE_IN_INVALID_STATE non-deterministically under Promise.all.
  const uniqueIds = [...new Set(tradeInIds)];
  for (const tradeInId of uniqueIds) {
    const claimed = await tx.tradeIn.updateMany({
      data: { status: "SOLD" },
      where: { id: tradeInId, status: "PURCHASED" },
    });
    if (claimed.count === 0) {
      throw new AppError("TRADE_IN_INVALID_STATE");
    }
  }
}

function resalePriceCents(value: unknown): number | null {
  const price = Number(value);
  if (!Number.isFinite(price) || price <= 0) {
    return null;
  }
  return Math.round(price * 100);
}

function assertTradeInPriceAllowed(
  tradeIn: { resalePrice?: unknown } | undefined,
  unitPrice: number,
  canOverridePrice: boolean
): void {
  if (canOverridePrice) {
    return;
  }
  const resaleCents = resalePriceCents(tradeIn?.resalePrice);
  if (resaleCents === null) {
    throw new AppError("TRADE_IN_RESALE_PRICE_REQUIRED");
  }
  if (Math.round(unitPrice * 100) !== resaleCents) {
    throw new AppError("FORBIDDEN");
  }
}

function assertTradeInPriceMatchesSeen(
  item: { seenResalePrice?: number | null },
  tradeIn: { resalePrice?: unknown } | undefined
): void {
  if (item.seenResalePrice === undefined) {
    return;
  }
  const seenCents = resalePriceCents(item.seenResalePrice);
  if (seenCents !== resalePriceCents(tradeIn?.resalePrice)) {
    throw new AppError("TRADE_IN_RESALE_PRICE_CHANGED");
  }
}

async function assertTradeInPricesInsideTransaction(
  tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0],
  input: CreateSaleInput,
  canOverridePrice: boolean
): Promise<void> {
  const tradeInIds = input.items
    .map((item) => item.tradeInId)
    .filter((id): id is string => Boolean(id));
  if (tradeInIds.length === 0) {
    return;
  }
  const tradeIns = await tx.tradeIn.findMany({
    where: { id: { in: tradeInIds } },
  });
  const tradeInById = new Map(tradeIns.map((tradeIn) => [tradeIn.id, tradeIn]));
  for (const item of input.items) {
    if (!item.tradeInId) {
      continue;
    }
    const tradeIn = tradeInById.get(item.tradeInId);
    assertTradeInPriceMatchesSeen(item, tradeIn);
    assertTradeInPriceAllowed(tradeIn, item.unitPrice, canOverridePrice);
  }
}

/**
 * Counter sale (POS): items may be catalog parts (stock-decremented,
 * snapshotted) or ad-hoc accessories. Payments must sum to the total.
 * Everything happens in one transaction — insufficient stock or an
 * unknown catalog part aborts the whole sale. A low-stock alert fires
 * inside the transaction when a catalog part crosses its reorder level.
 */
export async function create(
  prisma: PrismaClient,
  app: FastifyInstance,
  input: CreateSaleInput,
  userId: string,
  options?: { canOverridePrice?: boolean }
): Promise<CreateSaleResult> {
  const catalogItemIds = [
    ...new Set(
      input.items.map((i) => i.partId).filter((id): id is string => !!id)
    ),
  ];
  const catalogParts = catalogItemIds.length
    ? await findCatalogPartsByIds(prisma, catalogItemIds)
    : [];
  const catalogById = new Map(catalogParts.map((p) => [p.id, p]));

  const tradeInIds = [
    ...new Set(
      input.items.map((i) => i.tradeInId).filter((id): id is string => !!id)
    ),
  ];
  if (tradeInIds.length !== input.items.filter((i) => i.tradeInId).length) {
    throw new AppError("VALIDATION_ERROR");
  }
  const tradeIns = tradeInIds.length
    ? await prisma.tradeIn.findMany({ where: { id: { in: tradeInIds } } })
    : [];
  const tradeInById = new Map(tradeIns.map((ti) => [ti.id, ti]));
  for (const item of input.items) {
    if (!item.tradeInId) {
      continue;
    }
    const tradeIn = tradeInById.get(item.tradeInId);
    if (!tradeIn || tradeIn.status !== "PURCHASED") {
      throw new AppError("TRADE_IN_INVALID_STATE");
    }
    if (item.quantity !== 1) {
      throw new AppError("VALIDATION_ERROR");
    }
  }

  // Só vale a pena ler as definições quando há uma revenda M13 na venda.
  const settings = tradeInIds.length
    ? await getOrCreateShopSettings(prisma)
    : null;
  const normalRatePercent = settings
    ? normalVatRatePercent(settings.fiscalRegion)
    : null;
  const toCents = (n: number) => Math.round(n * 100);
  const items = input.items.map((item) => {
    const part = item.partId ? catalogById.get(item.partId) : undefined;
    if (item.partId && !part) {
      throw new AppError("PART_NOT_FOUND");
    }
    const tradeInForPricing = item.tradeInId
      ? tradeInById.get(item.tradeInId)
      : undefined;
    if (item.tradeInId) {
      assertTradeInPriceMatchesSeen(item, tradeInForPricing);
      assertTradeInPriceAllowed(
        tradeInForPricing,
        item.unitPrice,
        Boolean(options?.canOverridePrice)
      );
    }
    // Catalog lines bill at the catalog price unless the caller holds
    // parts:overridePrice; ad-hoc lines (no partId) keep the entered price.
    if (
      part &&
      !options?.canOverridePrice &&
      Math.round(item.unitPrice * 100) !==
        Math.round(Number(part.defaultPrice) * 100)
    ) {
      throw new AppError("FORBIDDEN");
    }
    // Integer-cent arithmetic: accumulate in cents and divide once at the
    // end, so 3×0.10 + 1×0.20 lands on exactly 0.5 instead of drifting in
    // floats.
    const lineCents = toCents(item.unitPrice) * item.quantity;
    const tradeIn = item.tradeInId
      ? tradeInById.get(item.tradeInId)
      : undefined;
    return {
      balanceAfter: 0,
      category: item.category,
      itemCode: resolveSaleItemCode(part?.code, tradeIn?.code, item.partId),
      lineCents,
      lineTotal: lineCents / 100,
      marginScheme: Boolean(tradeIn),
      name: item.name,
      partId: item.partId ?? null,
      quantity: item.quantity,
      tradeInId: item.tradeInId ?? null,
      unitCostAtUse:
        tradeIn?.purchasePrice === null || tradeIn?.purchasePrice === undefined
          ? null
          : Number(tradeIn.purchasePrice),
      unitPrice: item.unitPrice,
    };
  });

  const totalCents = items.reduce((s, i) => s + i.lineCents, 0);
  const total = totalCents / 100;
  const customerId = input.customerId?.trim() || null;

  return prisma
    .$transaction(async (tx) => {
      // Atomic decrement: abort the whole sale if any catalog line is short.
      // RETURNING gives the exact post-decrement balance for the movement
      // ledger — a pre-read snapshot would drift under concurrent sales.
      await decrementSaleStock(tx, items);

      const saleCode = await generateSaleCode(tx);
      // Ledger entry per catalog line: POS consumption feeds the same
      // ledger as repair consumption, powering restock analytics.
      await writeSaleStockMovements(tx, items, userId);
      // Vender uma retoma é atómico com a venda: se a emissão/escrita local
      // falhar e a transação revertar, o equipamento volta a PURCHASED.
      await claimTradeInsForSale(tx, tradeInIds);
      // A atualização para SOLD bloqueia a linha até ao commit. Reler aqui
      // serializa contra a edição do preço de revenda: se ela ganhar a corrida,
      // esta leitura vê o preço novo e a venda inteira reverte com 409.
      await assertTradeInPricesInsideTransaction(
        tx,
        input,
        Boolean(options?.canOverridePrice)
      );

      const created = await createSale(tx, {
        saleCode,
        items: {
          create: items.map((item) => ({
            category: item.category,
            itemCode: item.itemCode,
            lineTotal: item.lineTotal,
            name: item.name,
            part: item.partId ? { connect: { id: item.partId } } : undefined,
            quantity: item.quantity,
            unitCostAtUse: item.unitCostAtUse,
            taxExemptionReason: item.marginScheme ? "M13" : null,
            marginVatRatePercent: item.marginScheme ? normalRatePercent : null,
            tradeIn: item.tradeInId
              ? { connect: { id: item.tradeInId } }
              : undefined,
            unitPrice: item.unitPrice,
          })),
        },
        payments: {
          create: input.payments.map((p) => ({
            amount: p.amount,
            method: p.method,
            reference: p.reference ?? null,
          })),
        },
        total,
        ...(customerId ? { customer: { connect: { id: customerId } } } : {}),
        createdBy: { connect: { id: userId } },
      });

      // Low-stock alert for catalog parts pushed to their reorder level.
      for (const partId of [...new Set(catalogItemIds)]) {
        await alertLowStock(app, partId, tx);
      }

      return created;
    })
    .then(async (created) => {
      // Uma venda a artigo listado muda o "em stock" da montra pública.
      if (catalogParts.some((p) => p.listedOnline)) {
        await markStoreDirty(prisma).catch(() => null);
      }
      return created;
    });
}

export function getById(prisma: PrismaClient, id: string) {
  return prisma.sale.findUnique({
    where: { id },
    include: {
      items: true,
      payments: true,
      customer: { select: { id: true, name: true, phone: true } },
      createdBy: { select: { id: true, name: true } },
    },
  });
}

const UNINVOICED_SALES_DEFAULT_DAYS = 30;

interface SaleListQuery {
  cursor?: string;
  from?: string;
  invoiced?: "true" | "false";
  limit?: number;
  to?: string;
}

async function saleListWhere(
  prisma: PrismaClient,
  query: SaleListQuery
): Promise<{
  defaultFrom?: string;
  filtered: boolean;
  where: Prisma.SaleWhereInput;
}> {
  const filtered = Boolean(query.invoiced || query.from || query.to);
  const where: Prisma.SaleWhereInput = {};
  if (query.invoiced) {
    where.invoiceDocId = query.invoiced === "false" ? null : { not: null };
  }
  if (!filtered) {
    return { filtered, where };
  }

  // Não há data de ativação da faturação em dados antigos. O filtro fiscal
  // usa 30 dias por defeito para não apresentar como «por faturar» vendas
  // que a loja emitiu noutro programa antes de ativar este módulo.
  const settings = await getOrCreateShopSettings(prisma);
  const timezone = resolveShopTimezone(settings);
  const createdAt: { gte?: Date; lt?: Date } = {};
  let defaultFrom: string | undefined;
  if (query.from) {
    createdAt.gte = localDayRange(timezone, query.from).start;
  } else if (query.invoiced === "false") {
    const start = addCalendarDays(
      timezone,
      new Date(),
      -(UNINVOICED_SALES_DEFAULT_DAYS - 1)
    );
    createdAt.gte = start;
    defaultFrom = dayRange(timezone, start).date;
  }
  if (query.to) {
    createdAt.lt = localDayRange(timezone, query.to).end;
  }
  if (createdAt.gte || createdAt.lt) {
    where.createdAt = createdAt;
  }
  return { defaultFrom, filtered, where };
}

export async function list(prisma: PrismaClient, query: SaleListQuery) {
  const limit = query.limit ?? 20;
  const {
    defaultFrom,
    filtered,
    where: baseWhere,
  } = await saleListWhere(prisma, query);

  // Sorted by createdAt, so a page must resume on createdAt too — paging on id
  // alone would re-emit rows the caller already has and skip others.
  const where = query.cursor
    ? withKeyset(
        baseWhere,
        requireKeysetCursor(
          await findSaleSortKey(prisma, query.cursor),
          "createdAt"
        ),
        "createdAt",
        "desc"
      )
    : baseWhere;

  const [sales, total] = await Promise.all([
    prisma.sale.findMany({
      orderBy: keysetOrderBy("createdAt", "desc"),
      take: limit + 1,
      where,
      include: {
        customer: { select: { id: true, name: true, phone: true } },
        items: { select: { name: true, quantity: true } },
        payments: true,
        createdBy: { select: { name: true } },
      },
    }),
    filtered ? prisma.sale.count({ where: baseWhere }) : Promise.resolve(null),
  ]);

  let nextCursor: string | null = null;
  if (sales.length > limit) {
    sales.pop();
    nextCursor = sales.at(-1)?.id ?? null;
  }
  return {
    nextCursor,
    sales,
    ...(defaultFrom ? { defaultFrom } : {}),
    ...(total === null ? {} : { total }),
  };
}
