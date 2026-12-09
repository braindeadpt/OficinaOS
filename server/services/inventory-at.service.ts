import { Prisma, type PrismaClient } from "@generated/client";
import { resolveShopTimezone } from "../../shared/timezones";
import { localDayRange } from "../utils/time-range.js";

export interface InventoryAtRow {
  category: string;
  code: string;
  description: string;
  partId: string;
  quantity: number;
  totalValue: number | null;
  unitCost: number | null;
  warnings: string[];
}

interface MovementLike {
  quantity: number;
  unitCost: number | null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function normalizeTaxRegistrationNumber(value: string | null | undefined) {
  const digits = value?.replace(/\D/g, "") ?? "";
  const nif = Number(digits);
  return digits.length === 9 && nif >= 100_000_000 && nif <= 999_999_999
    ? digits
    : null;
}

/** Custo médio reconstruído pelos movimentos até à data. Entradas sem custo
 * tornam a valorização desconhecida enquanto esse stock puder continuar em
 * armazém: sem elas o valor é a média ponderada das compras; depois de stock
 * não positivo, a próxima entrada com custo recomeça a média nessa entrada. */
export function weightedCostFromMovements(
  movements: MovementLike[]
): number | null {
  let quantity = 0;
  let cost: number | null = null;
  let unknownCost = false;
  for (const movement of movements) {
    const delta = movement.quantity;
    if (delta > 0) {
      if (movement.unitCost === null) {
        if (quantity + delta > 0) {
          unknownCost = true;
        }
      } else if (quantity <= 0) {
        // O défice já saiu de stock; só o excedente desta entrada fica em
        // armazém, por isso o custo recomeça no custo da entrada.
        cost = round2(movement.unitCost);
        unknownCost = false;
      } else if (cost === null) {
        cost = round2(movement.unitCost);
      } else {
        cost = round2(
          (quantity * cost + delta * movement.unitCost) / (quantity + delta)
        );
      }
      quantity += delta;
      continue;
    }
    quantity += delta;
    if (quantity <= 0) {
      unknownCost = false;
    }
  }
  return quantity > 0 && !unknownCost ? cost : null;
}

interface InventoryMovement {
  balanceAfter: number;
  id: string;
  partCategory: string | null;
  partCode: string | null;
  partId: string | null;
  partLifetimeId: string | null;
  partName: string | null;
  quantity: number;
  unitCost: unknown;
}

interface DetachedMovementGroup {
  last: InventoryMovement;
  movements: MovementLike[];
}

function inventoryMovementLike(movement: InventoryMovement): MovementLike {
  return {
    quantity: movement.quantity,
    unitCost:
      movement.unitCost === null || movement.unitCost === undefined
        ? null
        : Number(movement.unitCost),
  };
}

function groupInventoryMovements(movements: InventoryMovement[]): {
  detachedByIdentity: Map<string, DetachedMovementGroup>;
  movementsByPart: Map<string, MovementLike[]>;
} {
  const movementsByPart = new Map<string, MovementLike[]>();
  const detachedByIdentity = new Map<string, DetachedMovementGroup>();
  for (const movement of movements) {
    const movementLike = inventoryMovementLike(movement);
    if (movement.partId) {
      const list = movementsByPart.get(movement.partId) ?? [];
      list.push(movementLike);
      movementsByPart.set(movement.partId, list);
      continue;
    }
    if (!movement.partName) {
      continue;
    }
    const key = movement.partLifetimeId
      ? `lifetime:${movement.partLifetimeId}`
      : JSON.stringify([movement.partCode ?? "", movement.partName]);
    const group = detachedByIdentity.get(key) ?? {
      last: movement,
      movements: [],
    };
    group.last = movement;
    group.movements.push(movementLike);
    detachedByIdentity.set(key, group);
  }
  return { detachedByIdentity, movementsByPart };
}

function detachedInventoryRows(
  detachedByIdentity: Map<string, DetachedMovementGroup>
): InventoryAtRow[] {
  return Array.from(detachedByIdentity.values()).flatMap(
    ({ last, movements: costMovements }) => {
      const quantity = Number(last.balanceAfter);
      if (quantity === 0) {
        return [];
      }
      const unitCost = weightedCostFromMovements(costMovements);
      const code = (last.partCode ?? "").trim();
      const warnings = [
        code ? null : "missing_code",
        unitCost === null && quantity > 0 ? "missing_cost" : null,
        quantity < 0 ? "negative_stock" : null,
      ].filter((warning): warning is string => Boolean(warning));
      return [
        {
          category: last.partCategory ?? "OTHER",
          code,
          description: last.partName ?? "",
          partId: `detached-${last.id}`,
          quantity,
          totalValue:
            unitCost === null ? null : round2(unitCost * Math.max(0, quantity)),
          unitCost,
          warnings,
        },
      ];
    }
  );
}

function xmlSafeText(value: string): string {
  let result = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      (code >= 32 && code <= 55_295) ||
      (code >= 57_344 && code <= 65_533) ||
      (code >= 65_536 && code <= 1_114_111)
    ) {
      result += char;
    }
  }
  return result;
}

function xmlEscape(value: string): string {
  return xmlSafeText(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function xmlDecimal(value: number): string {
  return value.toFixed(2);
}

/** XML 2_01 do inventário valorizado, na estrutura do exemplo oficial da AT. */
export function inventoryAtXml(input: {
  endDate: string;
  fiscalYear: number;
  rows: InventoryAtRow[];
  taxRegistrationNumber: string;
}): string {
  const rows = input.rows
    .filter((row) => row.quantity > 0)
    .map(
      (row) => `  <ns:Stock>
    <ns:ProductCategory>M</ns:ProductCategory>
    <ns:ProductCode>${xmlEscape(row.code)}</ns:ProductCode>
    <ns:ProductDescription>${xmlEscape(row.description)}</ns:ProductDescription>
    <ns:ProductNumberCode>${xmlEscape(row.code)}</ns:ProductNumberCode>
    <ns:ClosingStockQuantity>${row.quantity}</ns:ClosingStockQuantity>
    <ns:UnitOfMeasure>Un</ns:UnitOfMeasure>
    <ns:ClosingStockValue>${xmlDecimal(row.totalValue ?? 0)}</ns:ClosingStockValue>
  </ns:Stock>`
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<ns:StockFile xmlns:ns="urn:StockFile:PT_2_01">
  <ns:StockHeader>
    <ns:FileVersion>2_01</ns:FileVersion>
    <ns:TaxRegistrationNumber>${xmlEscape(input.taxRegistrationNumber)}</ns:TaxRegistrationNumber>
    <ns:FiscalYear>${input.fiscalYear}</ns:FiscalYear>
    <ns:EndDate>${input.endDate}</ns:EndDate>
    <ns:NoStock>${input.rows.length === 0}</ns:NoStock>
  </ns:StockHeader>
${rows}
</ns:StockFile>
`;
}

export function inventoryAtPreview(
  prisma: PrismaClient,
  referenceDate: string
): Promise<{
  endDate: string;
  fiscalYear: number;
  rows: InventoryAtRow[];
  taxRegistrationNumber: string | null;
  warnings: string[];
}> {
  return prisma.$transaction(
    async (tx) => {
      const settings = await tx.shopSettings.findUnique({
        select: { shopTaxId: true, timezone: true, countryCode: true },
        where: { id: "default" },
      });
      const tz = resolveShopTimezone(settings);
      const endExclusive = localDayRange(tz, referenceDate).end;
      const parts = await tx.partsCatalog.findMany({
        orderBy: { name: "asc" },
        select: {
          category: true,
          code: true,
          id: true,
          name: true,
          stockQuantity: true,
        },
      });
      const latestBefore = await tx.$queryRaw<
        Array<{ balanceAfter: number; partId: string }>
      >`
        SELECT DISTINCT ON ("partId") "partId", "balanceAfter"
        FROM "stock_movements"
        WHERE "createdAt" < ${endExclusive}
        ORDER BY "partId", "createdAt" DESC, "id" DESC
      `;
      const beforeByPart = new Map(
        latestBefore.map((row) => [row.partId, Number(row.balanceAfter)])
      );
      const afterGroups = await tx.stockMovement.groupBy({
        by: ["partId"],
        where: { createdAt: { gte: endExclusive } },
        _sum: { quantity: true },
      });
      const afterByPart = new Map(
        afterGroups.map((row) => [row.partId, Number(row._sum.quantity ?? 0)])
      );
      const movements = await tx.stockMovement.findMany({
        orderBy: [{ partId: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        select: {
          balanceAfter: true,
          id: true,
          partCategory: true,
          partCode: true,
          partId: true,
          partLifetimeId: true,
          partName: true,
          quantity: true,
          unitCost: true,
        },
        where: { createdAt: { lt: endExclusive } },
      });
      const { detachedByIdentity, movementsByPart } =
        groupInventoryMovements(movements);

      const tradeIns = await tx.tradeIn.findMany({
        select: {
          code: true,
          deviceBrand: true,
          deviceModel: true,
          id: true,
          purchasePrice: true,
          saleItems: {
            select: { sale: { select: { createdAt: true } } },
          },
          jobParts: {
            select: {
              createdAt: true,
              job: { select: { cancelledAt: true } },
            },
          },
        },
        where: {
          purchasedAt: { lt: endExclusive },
          status: { in: ["PURCHASED", "SOLD"] },
        },
      });

      const partRows = parts.flatMap((part) => {
        const quantity =
          beforeByPart.get(part.id) ??
          part.stockQuantity - (afterByPart.get(part.id) ?? 0);
        if (quantity === 0) {
          return [];
        }
        const unitCost = weightedCostFromMovements(
          movementsByPart.get(part.id) ?? []
        );
        const warnings = [
          part.code.trim() ? null : "missing_code",
          unitCost === null && quantity > 0 ? "missing_cost" : null,
          quantity < 0 ? "negative_stock" : null,
        ].filter((warning): warning is string => Boolean(warning));
        return [
          {
            category: part.category,
            code: part.code.trim(),
            description: part.name,
            partId: part.id,
            quantity,
            totalValue:
              unitCost === null
                ? null
                : round2(unitCost * Math.max(0, quantity)),
            unitCost,
            warnings,
          },
        ];
      });
      const detachedPartRows = detachedInventoryRows(detachedByIdentity);
      const tradeInRows = tradeIns
        .filter(
          (tradeIn) =>
            tradeIn.saleItems.every(
              (item) => item.sale.createdAt >= endExclusive
            ) &&
            tradeIn.jobParts.every(
              (item) =>
                item.createdAt >= endExclusive ||
                (item.job.cancelledAt !== null &&
                  item.job.cancelledAt < endExclusive)
            )
        )
        .map((tradeIn) => {
          const purchasePrice = round2(Number(tradeIn.purchasePrice));
          return {
            category: "M",
            code: tradeIn.code,
            description: `${tradeIn.deviceBrand} ${tradeIn.deviceModel}`.trim(),
            partId: tradeIn.id,
            quantity: 1,
            totalValue: purchasePrice,
            unitCost: purchasePrice,
            warnings: [],
          };
        });
      const rows = [...partRows, ...detachedPartRows, ...tradeInRows];
      const taxRegistrationNumber = normalizeTaxRegistrationNumber(
        settings?.shopTaxId
      );
      const warnings: string[] = [];
      if (!settings?.shopTaxId?.trim()) {
        warnings.push("missing_tax_id");
      } else if (!taxRegistrationNumber) {
        warnings.push("invalid_tax_id");
      }
      if (
        rows.some(
          (row) =>
            row.quantity < 0 ||
            (row.quantity > 0 && (!row.code || row.totalValue === null))
        )
      ) {
        warnings.push("rows_excluded");
      }
      return {
        endDate: referenceDate,
        fiscalYear: Number(referenceDate.slice(0, 4)),
        rows,
        taxRegistrationNumber,
        warnings,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
  );
}
