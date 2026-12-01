# OficinaOS v1.0.26 — notas da versão

## Português

### Faturação (InvoiceXpress)

- **Novo ecrã «Faturar».** Ao faturar uma reparação ou venda é possível acrescentar acessórios, aplicar desconto (percentagem ou valor, nunca acima do total), indicar os meios de pagamento e rever o documento antes de o emitir. As faturas simplificadas (FS) ficam liquidadas.
- **Erros legíveis.** Quando o InvoiceXpress recusa um documento (por exemplo, um email que considera inválido), a app mostra o motivo em vez de um erro genérico.
- **Códigos de artigo.** Peças e serviços levam um código fiscal estável (`P-…` / `SRV-…`), usado no documento e no inventário.
- **IVA regional.** Nova opção «Região fiscal» nas Definições: Continente (23 %), Madeira (22 %) ou Açores (16 %).

### Retomas e usados (regime da margem)

- **Retomas documentadas:** declaração de compra, cópia do documento de identificação guardada cifrada e eliminada no fim do prazo de conservação, e uma limpeza diária dos anexos com trava de segurança.
- **Venda de usados com o regime da margem de lucro (M13).** O documento leva a menção legal e o imposto «Isento»; o IVA da margem é calculado por aparelho e a taxa fica congelada na linha. Testado ao vivo no InvoiceXpress.
- **Preço de revenda** na retoma; o POS confirma de novo o preço antes de concluir a venda e avisa se este mudou entretanto.
- **Permissões:** a morada e o documento de identificação do vendedor só aparecem a quem tem a permissão «dados pessoais» (Dono e Balcão); o preço de compra e a margem só a quem pode ver custos.

### Stock e custos

- **Custo médio e margens.** O custo de cada peça é congelado no momento da venda ou da reparação; as margens mostram que parte das vendas tem custo conhecido (nunca se assume custo zero).
- **Inventário anual para a AT.** Exportação do inventário a uma data (XML 2_01, valorizado ao custo médio), incluindo os usados em stock. Linhas sem código ou sem custo são assinaladas e a exportação pede confirmação explícita se o inventário ficar incompleto. Confirmem o método de valorização com o vosso contabilista.
- **Faturas de fornecedor pelo QR da AT.** Leitura do código QR de uma fatura em PDF ou fotografia, fornecedor reconhecido pelo NIF e bloqueio de faturas duplicadas. As linhas são introduzidas à mão, com os totais conferidos com o QR.

### Contas

- **Identidade dos utilizadores normalizada.** Nomes de utilizador e emails passam a comparar-se sem diferenças de maiúsculas/espaços, e a criação de utilizadores segue a mesma regra em todos os ecrãs.

## English

### Invoicing (InvoiceXpress)

- **New "Invoice" screen.** When invoicing a repair or sale you can add accessories, apply a discount (percentage or amount, never above the total), record payment methods and review the document before issuing it. Simplified invoices (FS) are issued as settled.
- **Readable errors.** When InvoiceXpress rejects a document (e.g. an email it considers invalid), the app shows the reason instead of a generic error.
- **Item codes.** Parts and services carry a stable fiscal code (`P-…` / `SRV-…`), used on documents and in the inventory.
- **Regional VAT.** New "Fiscal region" option in Settings: Mainland (23%), Madeira (22%) or Azores (16%).

### Trade-ins and used goods (margin scheme)

- **Documented trade-ins:** purchase declaration, a copy of the ID document stored encrypted and deleted at the end of the retention period, and a daily attachment cleanup with a safety brake.
- **Used-goods sales under the profit margin scheme (M13).** The document carries the legal mention and the "Isento" tax; VAT on the margin is calculated per device and the rate is frozen on the line. Tested live on InvoiceXpress.
- **Resale price** on trade-ins; the POS re-checks the price before completing the sale and warns if it changed.
- **Permissions:** the seller's address and ID document are only shown to users with the "personal data" permission (Owner and Front desk); purchase price and margin only to users who can view costs.

### Stock and costs

- **Average cost and margins.** Each part's cost is frozen at the time of sale or repair; margins show which share of sales has a known cost (zero cost is never assumed).
- **Annual inventory for the Tax Authority (AT).** Export the inventory at a given date (XML 2_01, valued at average cost), including used devices in stock. Rows without a code or cost are flagged and the export asks for explicit confirmation if the inventory would be incomplete. Confirm the valuation method with your accountant.
- **Supplier invoices from the AT QR code.** Reads the QR code of a PDF or photographed invoice, recognises the supplier by tax number and blocks duplicate invoices. Lines are entered manually, with totals checked against the QR.

### Accounts

- **Normalised user identity.** Usernames and emails are compared regardless of case/whitespace, and user creation follows the same rule on every screen.
