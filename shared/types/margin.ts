export interface CostCoverage {
  /** Linhas com custo conhecido. */
  known: number;
  /** Linhas totais que deviam ter custo. */
  total: number;
}

export type MarginIncompleteReason = "unknown_document_tax_rate";

export interface MarginDetails {
  /** Margem em euros sem IVA; null enquanto faltar custo ou a taxa do documento. */
  amount: number | null;
  complete: boolean;
  coverage: CostCoverage;
  /** Motivo estrutural da margem não calculável, quando não é só falta de custo. */
  incompleteReason: MarginIncompleteReason | null;
  /** Custo das linhas com custo conhecido (nunca inclui zero por desconhecidos). */
  partsCost: number;
  /** Receita sem IVA, à taxa congelada no documento ou à taxa padrão da loja. */
  revenueNet: number | null;
  /** Taxa de IVA usada, em percentagem (23 = 23%). */
  taxRate: number | null;
}

export interface LaborContribution {
  contribution: number | null;
  cost: number | null;
  hourlyCost: number | null;
  hours: number | null;
  status:
    | "complete"
    | "incomplete_margin"
    | "missing_hourly_cost"
    | "missing_time";
}

export interface JobMarginDetails extends MarginDetails {
  labor: LaborContribution;
}
