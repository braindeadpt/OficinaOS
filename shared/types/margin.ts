export interface CostCoverage {
  /** Linhas com custo conhecido. */
  known: number;
  /** Linhas totais que deviam ter custo. */
  total: number;
}

export interface MarginDetails {
  /** Margem em euros sem IVA; null enquanto faltar custo em alguma peça. */
  amount: number | null;
  complete: boolean;
  coverage: CostCoverage;
  /** Custo das linhas com custo conhecido (nunca inclui zero por desconhecidos). */
  partsCost: number;
  /** Receita sem IVA, à taxa congelada no documento ou à taxa padrão da loja. */
  revenueNet: number;
  /** Taxa de IVA usada, em percentagem (23 = 23%). */
  taxRate: number;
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
