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
