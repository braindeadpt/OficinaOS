/** Única fórmula do saldo certificado: o collectible é o total faturado
 * menos desconto global e créditos registados; o que falta é esse collectible
 * menos sinal e pagamentos líquidos (os reembolsos são linhas negativas). */
export function computeCollectibleBalanceDueCents(input: {
  creditedCents?: number;
  depositCents?: number;
  invoiceDiscountCents?: number;
  paidCents: number;
  totalCents: number;
}): number {
  return Math.max(
    0,
    input.totalCents -
      (input.invoiceDiscountCents ?? 0) -
      (input.creditedCents ?? 0) -
      (input.depositCents ?? 0) -
      input.paidCents
  );
}

/** Crédito confirmado: só uma NC emitida — com total fiscal autoritativo —
 * abate ao collectible. Uma incógnita (issuing) ou falhada nunca reduz a
 * dívida: o total delas ainda não é um facto fiscal. */
export function confirmedCreditedCents(
  notes: readonly { creditTotalCents: number; status: string }[] | undefined
): number {
  return (notes ?? []).reduce(
    (sum, note) => sum + (note.status === "issued" ? note.creditTotalCents : 0),
    0
  );
}

/**
 * Totais de recibo / tracking / ESC-POS: mesmo collectible que
 * `computeJobBalance`, com fallback para `estimatedCost` quando ainda não
 * há linhas de peças/reparações.
 */
export function computeReceiptMoney(input: {
  creditNotes?: readonly { creditTotalCents: number; status: string }[];
  depositAmount?: number;
  estimatedCost?: number;
  invoiceDiscountCents?: number | null;
  partsTotal: number;
  paymentsTotal: number;
  repairsTotal: number;
}): {
  balanceDue: number;
  deposit: number;
  displayCost: number;
  paidWithDeposit: number;
} {
  const lineTotal = input.partsTotal + input.repairsTotal;
  const displayCost = lineTotal > 0 ? lineTotal : (input.estimatedCost ?? 0);
  const deposit = input.depositAmount ?? 0;
  const balanceDue =
    computeCollectibleBalanceDueCents({
      creditedCents: confirmedCreditedCents(input.creditNotes),
      depositCents: Math.round(deposit * 100),
      invoiceDiscountCents: input.invoiceDiscountCents ?? 0,
      paidCents: Math.round(input.paymentsTotal * 100),
      totalCents: Math.round(displayCost * 100),
    }) / 100;
  return {
    balanceDue,
    deposit,
    displayCost,
    paidWithDeposit: input.paymentsTotal + deposit,
  };
}
