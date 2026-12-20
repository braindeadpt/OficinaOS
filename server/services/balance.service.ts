/** Convert a single euro amount (≤2 dp) to integer cents. */
export function eurosToCents(euros: number): number {
  return Math.round(euros * 100);
}

/** Sum euro line amounts in integer cents — never accumulate floats first. */
export function sumEurosToCents(amounts: Iterable<number>): number {
  let total = 0;
  for (const amount of amounts) {
    total += eurosToCents(amount);
  }
  return total;
}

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
 * há linhas de peças/reparações. Entradas em cêntimos inteiros — os callers
 * somam linhas com `sumEurosToCents` / `eurosToCents`.
 */
export function computeReceiptMoney(input: {
  creditNotes?: readonly { creditTotalCents: number; status: string }[];
  depositCents?: number;
  estimatedCostCents?: number;
  invoiceDiscountCents?: number | null;
  partsTotalCents: number;
  paymentsTotalCents: number;
  repairsTotalCents: number;
}): {
  balanceDue: number;
  deposit: number;
  displayCost: number;
  paidWithDeposit: number;
} {
  const lineCents = input.partsTotalCents + input.repairsTotalCents;
  const displayCents =
    lineCents > 0 ? lineCents : (input.estimatedCostCents ?? 0);
  const depositCents = input.depositCents ?? 0;
  const balanceDueCents = computeCollectibleBalanceDueCents({
    creditedCents: confirmedCreditedCents(input.creditNotes),
    depositCents,
    invoiceDiscountCents: input.invoiceDiscountCents ?? 0,
    paidCents: input.paymentsTotalCents,
    totalCents: displayCents,
  });
  return {
    balanceDue: balanceDueCents / 100,
    deposit: depositCents / 100,
    displayCost: displayCents / 100,
    paidWithDeposit: (input.paymentsTotalCents + depositCents) / 100,
  };
}
