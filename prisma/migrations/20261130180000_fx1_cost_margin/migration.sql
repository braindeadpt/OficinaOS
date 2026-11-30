-- FX1 — custo médio ponderado, custo congelado no uso e custo/hora de
-- mão de obra. Só aditivo: todos os campos novos são nullable e o
-- preenchimento inicial deriva do histórico de compras já registado.

ALTER TABLE "parts_catalog"
  ADD COLUMN IF NOT EXISTS "costPrice" DECIMAL(10,2);

ALTER TABLE "job_parts"
  ADD COLUMN IF NOT EXISTS "unitCostAtUse" DECIMAL(10,2);

ALTER TABLE "sale_items"
  ADD COLUMN IF NOT EXISTS "unitCostAtUse" DECIMAL(10,2);

ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "laborCostPerHour" DECIMAL(10,2);

ALTER TABLE "jobs"
  ADD COLUMN IF NOT EXISTS "invoiceTaxRate" DECIMAL(5,2);

ALTER TABLE "sales"
  ADD COLUMN IF NOT EXISTS "invoiceTaxRate" DECIMAL(5,2);

-- Preenchimento inicial do custo médio ponderado. Reconstitui o stock
-- antes de cada compra a partir do somatório assinado de todos os
-- movimentos anteriores; compras sem custo não alteram a média. Quando
-- não há custo anterior ou o stock é <= 0, o custo passa a ser o da
-- entrada — a mesma regra aplicada em runtime.
WITH RECURSIVE movement_stock AS (
  SELECT
    "id",
    "partId",
    COALESCE((
      SUM("quantity") OVER (
        PARTITION BY "partId"
        ORDER BY "createdAt", "id"
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
      )
    ), 0) AS stock_before
  FROM "stock_movements"
), ordered_purchases AS (
  SELECT
    sm."id",
    sm."partId",
    sm."quantity",
    sm."unitCost"::numeric AS "unitCost",
    ms.stock_before,
    ROW_NUMBER() OVER (
      PARTITION BY sm."partId"
      ORDER BY sm."createdAt", sm."id"
    ) AS rn
  FROM "stock_movements" sm
  JOIN movement_stock ms ON ms."id" = sm."id"
  WHERE sm."type" = 'PURCHASE'
    AND sm."unitCost" IS NOT NULL
    AND sm."quantity" > 0
), weighted AS (
  SELECT
    op."id",
    op."partId",
    op."quantity",
    op."unitCost",
    op.stock_before,
    op.rn,
    op."unitCost" AS cost
  FROM ordered_purchases op
  WHERE op.rn = 1

  UNION ALL

  SELECT
    op."id",
    op."partId",
    op."quantity",
    op."unitCost",
    op.stock_before,
    op.rn,
    CASE
      WHEN op.stock_before <= 0 THEN op."unitCost"
      ELSE ROUND(
        ((op.stock_before::numeric * w.cost) + (op."quantity"::numeric * op."unitCost"))
        / (op.stock_before + op."quantity"),
        2
      )
    END AS cost
  FROM ordered_purchases op
  JOIN weighted w
    ON w."partId" = op."partId"
   AND op.rn = w.rn + 1
), latest AS (
  SELECT DISTINCT ON ("partId") "partId", cost
  FROM weighted
  ORDER BY "partId", rn DESC
)
UPDATE "parts_catalog" pc
SET "costPrice" = latest.cost
FROM latest
WHERE pc."id" = latest."partId";
