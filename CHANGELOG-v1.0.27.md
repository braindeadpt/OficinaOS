# OficinaOS v1.0.27 — notas da versão

## Português

### Antes de atualizar

- **Faturação:** a ligação ao serviço de faturação passa a ser feita através da Cloud OficinaOS. **A atualização remove as credenciais do InvoiceXpress guardadas na app.** Antes de atualizar, tenha à mão a conta e a chave de API do InvoiceXpress. Depois da atualização, ligue a loja à Cloud OficinaOS e volte a introduzir a conta e a chave de API do InvoiceXpress. Depois abra **Definições → Faturação** e confirme a ligação. No Moloni, autorize a ligação e escolha a empresa, a série, o meio de pagamento e o imposto da conta.
- As migrações da base de dados aplicam-se automaticamente no arranque. Faça uma cópia de segurança antes de atualizar, como habitualmente.

### Faturação (Pro)

- **Moloni e InvoiceXpress através da Cloud OficinaOS.** As credenciais deixam de ficar guardadas na app e a ligação passa a ser gerida na conta da loja.
- **Moloni mais completo.** É possível autorizar a ligação, escolher a empresa, a série documental, o meio de pagamento e o imposto real da conta.
- **Recuperação mais segura.** Quando a resposta do serviço de faturação se perde a meio de uma emissão ou liquidação, a app tenta recuperar o documento em vez de emitir ou liquidar uma segunda vez.
- **Pendências recuperáveis.** As liquidações pendentes podem ser retomadas com mais segurança e as situações incertas ficam separadas das recusadas.
- **Erros mais claros.** As falhas passam a indicar o que a loja pode corrigir, sem expor detalhes técnicos desnecessários.
- **Ponto de venda.** O primeiro clique no aviso para emitir fatura após uma venda passa a responder corretamente.

### WhatsApp e atendimento com IA (Pro)

- **Limite de respostas da IA.** Nas definições do bot pode limitar as respostas automáticas por conversa: 15 por omissão, ajustável entre 3 e 50.
- **Assumir e devolver conversas.** Na caixa de entrada, um membro da equipa pode assumir uma conversa e depois devolvê-la à IA. Ao assumir, vê um resumo do que já foi tratado.
- **Decisões de orçamento registadas.** Quando o cliente responde «SIM» ou «NÃO» a um orçamento, a decisão fica registada mesmo numa conversa assumida pela equipa.
- **Respostas mais fiáveis.** As reentregas de mensagens e as escaladas silenciosas passam a ser controladas para não repetir respostas nem perder pedidos de ajuda.
- **WhatsApp oficial com estado de entrega.** As mensagens mostram se foram enviadas, entregues, lidas ou falharam; em falhas da Meta fica disponível um identificador de diagnóstico.
- **Indicador «a escrever…».** Nova opção, desligada por omissão, para mostrar no WhatsApp oficial quando a IA está a preparar uma resposta.

### Instalação, PDFs e transferências (grátis)

- **PDFs e transferências em rede local.** Os PDFs passam a abrir corretamente quando a app é usada em HTTP num endereço da rede local.
- **Aviso ao transferir XML e XLSX.** O browser pode pedir confirmação e mostrar a opção «Manter»; os ficheiros CSV continuam a transferir sem esse aviso.
- **Imagem Docker mais pequena.** A instalação e as atualizações transferem menos dados.
- **IP real atrás de proxy.** A autenticação passa a usar o IP resolvido pela app; numa instalação atrás de proxy, `TRUST_PROXY` deve ter a lista de IPs/CIDRs do proxy em vez de `true`.
- **Arranque mais robusto.** A imagem valida o build de produção antes de aplicar migrações e inclui melhorias no restauro da demo.

### Loja e correções (grátis)

- **Nova imagem visual.** As cores e o símbolo da OficinaOS ficam alinhados com a nova identidade da marca.
- **Retomas e usados.** Correções na atualização da lista de retomas e no cálculo de IVA em documentos sem taxa.
- **Dependências atualizadas.** Foram corrigidas vulnerabilidades conhecidas em dependências da app.

## English

### Before updating

- **Invoicing:** the connection to the invoicing service is now managed through OficinaOS Cloud. **The update removes the InvoiceXpress credentials stored in the app.** Before updating, have the InvoiceXpress account and API key at hand. After updating, connect the shop to OficinaOS Cloud and enter the InvoiceXpress account and API key again. Then open **Settings → Invoicing** and confirm the connection. With Moloni, authorize the connection and choose the company, document series, payment method and account tax.
- Database migrations are applied automatically on startup. Make a backup before updating, as usual.

### Invoicing (Pro)

- **Moloni and InvoiceXpress through OficinaOS Cloud.** Credentials are no longer stored in the app and the connection is managed in the shop account.
- **More complete Moloni support.** You can authorize the connection and choose the company, document series, payment method and the real tax from the account.
- **Safer recovery.** If the invoicing service response is lost during issuance or settlement, the app tries to recover the document instead of issuing or settling it twice.
- **Recoverable pending items.** Pending settlements can be resumed more safely, and uncertain cases are kept separate from rejected ones.
- **Clearer errors.** Failures explain what the shop can fix without exposing unnecessary technical details.
- **Point of sale.** The first click on the invoice prompt after a sale now responds correctly.

### WhatsApp and AI-assisted service (Pro)

- **AI reply limit.** In the bot settings you can limit automatic replies per conversation: 15 by default, adjustable from 3 to 50.
- **Take over and hand back conversations.** In the inbox, a team member can take over a conversation and later hand it back to the AI. When taking over, they see a summary of what has already happened.
- **Quote decisions recorded.** When the customer answers "SIM" or "NÃO" to a quote, the decision is recorded even in a conversation taken over by the team.
- **More reliable replies.** Redelivered messages and silent escalations are now controlled to avoid repeated replies and lost help requests.
- **Official WhatsApp delivery status.** Messages show whether they were sent, delivered, read or failed; Meta failures include a diagnostic identifier.
- **Typing indicator.** A new option, off by default, shows in official WhatsApp when the AI is preparing a reply.

### Installation, PDFs and downloads (free)

- **PDFs and downloads on the local network.** PDFs now open correctly when the app is used over HTTP on a local-network address.
- **Warning when downloading XML and XLSX.** The browser may ask for confirmation and show the "Keep" option; CSV files still download without that warning.
- **Smaller Docker image.** Installation and updates download less data.
- **Real client IP behind a proxy.** Authentication now uses the IP resolved by the app; in installations behind a proxy, `TRUST_PROXY` should contain the proxy IP/CIDR list instead of `true`.
- **More robust startup.** The image validates the production build before applying migrations and includes improvements to demo reset.

### Shop and fixes (free)

- **New visual identity.** OficinaOS colors and logo are aligned with the new brand identity.
- **Trade-ins and used devices.** Fixes to trade-in list refreshes and VAT calculation in documents without a tax rate.
- **Updated dependencies.** Known vulnerabilities in app dependencies were fixed.
