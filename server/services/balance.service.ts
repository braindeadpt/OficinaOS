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
