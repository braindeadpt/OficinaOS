# OficinaOS v1.0.28 — notas da versão

## Português

### Antes de atualizar

- Faça uma cópia de segurança antes de atualizar, como habitualmente. As migrações da base de dados aplicam-se automaticamente no arranque.
- **Windows — rede «Pública»:** o instalador passa a abrir a firewall apenas em redes marcadas como «Privada» ou «Domínio». Se a rede da loja estiver marcada como «Pública» no Windows, os outros dispositivos (computadores, telemóveis e tablets) deixam de conseguir ligar-se à app. Antes de atualizar, confirme nas definições do Windows que a rede da loja está marcada como «Privada».

### Instalador do Windows (grátis)

- **Instalação nova corrigida.** Nas versões 1.0.26 e 1.0.27, a instalação falhava num computador onde o OficinaOS nunca tinha sido instalado — pedimos desculpa a quem tentou e não conseguiu. Esta versão corrige o problema, tanto no assistente como na instalação silenciosa, e cada versão passa a ser testada num Windows limpo antes de ser publicada.
- **Instalação fiável em qualquer idioma do Windows.** As permissões das pastas e dos ficheiros sensíveis (configuração, base de dados, cópias de segurança e chaves) passam a ser aplicadas pela identidade do sistema, independentemente do idioma do Windows — incluindo o português.
- **Menos alertas de antivírus.** O instalador e o serviço passam a ter 0 deteções no VirusTotal. O SmartScreen do Windows pode continuar a avisar porque o programa não está assinado — nesse caso, escolha «Mais informações» → «Executar mesmo assim» para continuar.
- **Firewall só em redes privadas.** As regras de firewall passam a abrir o acesso à app apenas em redes «Privada» ou «Domínio», nunca em redes «Públicas».

### Importação de dados (grátis)

- **Novo importador em Definições → Dados.** Importe clientes, o catálogo de peças, os serviços de reparação e reparações em curso ou já terminadas a partir de ficheiros CSV ou Excel — útil para migrar de outro sistema ou de folhas de cálculo.
- **Pré-visualização antes de importar.** Veja exatamente o que vai ser criado, atualizado ou rejeitado antes de confirmar, linha a linha.
- **Mapeamento de colunas.** As colunas do ficheiro podem ser associadas aos campos da app, mesmo que os nomes não coincidam.
- **Importações que se podem desfazer.** Cada importação cria um lote identificado que pode ser anulado durante 30 dias. O desfazer remove apenas o que o lote escreveu e que se mantém inalterado — registos alterados ou já utilizados entretanto ficam no lugar, pelo que convém corrigir importações erradas sem demora.
- **Modelos e perfis.** Modelos CSV e Excel prontos a preencher, perfis de importação reutilizáveis e um guia de migração passo a passo.

### Faturação (Pro)

- **Vendus como terceiro serviço de faturação.** Além do Moloni e do InvoiceXpress, a loja pode agora ligar o Vendus em **Definições → Faturação** para emitir faturas e outros documentos.

### WhatsApp e atendimento com IA (Pro)

- **A IA espera que o cliente termine de escrever.** Nova opção nas definições do bot: a IA aguarda alguns segundos sem mensagens novas e responde uma única vez a toda a sequência, em vez de responder a cada mensagem solta (ajustável de 0 a 30 segundos; com 0 responde de imediato, como antes).
- **Envios sem repetições.** Correções para nunca repetir uma resposta já enviada e para não perder mensagens quando a app reinicia ou a ligação falha a meio de um envio.
- **Rascunhos por utilizador.** Na caixa de entrada, os rascunhos passam a ser por utilizador — um membro da equipa já não vê nem perde o rascunho de outro.
- **Falhas definitivas assinaladas.** Quando uma mensagem falha em definitivo, a conversa fica assinalada na caixa de entrada e a mensagem nunca é reenviada por engano.

### OficinaOS Trade (grátis)

- **Ligação ao OficinaOS Trade.** Em **Definições → Trade**, ligue a loja ao marketplace B2B uma única vez — não precisa de plano Cloud.
- **Vender a partir da ficha.** Anuncie equipamentos no Trade diretamente a partir da ficha de uma reparação ou de uma retoma, sem sair da app; as fotografias são tratadas automaticamente antes de serem publicadas.

### Loja e correções (grátis)

- **Junção de clientes mais segura.** Juntar dois clientes mostra agora uma pré-visualização do que fica em cada campo — reveja-a antes de confirmar. Quando ambos os clientes têm morada, fica a do cliente que se mantém; e se as notas juntas passarem os 2000 caracteres, as do outro cliente podem ficar de fora. Se o resultado final das notas mudar depois da pré-visualização, a junção é recusada e é preciso revê-la; os restantes campos são lidos de novo no momento da confirmação.
- **Proteção reforçada da chave do certificado.** No Windows, a chave do certificado usada para ligações seguras à app fica restrita à conta que corre a app, ao sistema e aos administradores; antes de cada escrita da chave, a ACL da pasta é verificada com exatidão — qualquer permissão de outro principal é removida e a proteção falha em vez de reportar em falso.
- **Atualizações mais resistentes.** A verificação de novas versões tolera melhor falhas de rede e limites de acesso, e a instalação exige sempre uma confirmação recente da loja.

## English

### Before updating

- Make a backup before updating, as usual. Database migrations are applied automatically on startup.
- **Windows — "Public" network:** the installer now opens the firewall only on networks marked as "Private" or "Domain". If the shop network is marked as "Public" in Windows, other devices (computers, phones and tablets) will no longer be able to reach the app. Before updating, check in the Windows settings that the shop network is marked as "Private".

### Windows installer (free)

- **Fresh installation fixed.** In versions 1.0.26 and 1.0.27, the installation failed on a computer where OficinaOS had never been installed — our apologies to everyone who tried and couldn't. This version fixes the problem, both in the wizard and in silent installation, and every version is now tested on clean Windows before being published.
- **Reliable installation in any Windows language.** Permissions on folders and sensitive files (configuration, database, backups and keys) are now applied by system identity, regardless of the Windows language — including Portuguese.
- **Fewer antivirus alerts.** The installer and the service now have 0 detections on VirusTotal. Windows SmartScreen may still warn because the program is not signed — in that case, choose "More info" → "Run anyway" to continue.
- **Firewall on private networks only.** Firewall rules now open access to the app only on "Private" or "Domain" networks, never on "Public" networks.

### Data import (free)

- **New importer in Settings → Data.** Import customers, the parts catalogue, repair services and ongoing or completed repairs from CSV or Excel files — useful for migrating from another system or from spreadsheets.
- **Preview before importing.** See exactly what will be created, updated or rejected before confirming, row by row.
- **Column mapping.** File columns can be matched to app fields, even when the names don't match.
- **Import batches can be undone.** Each import creates an identified batch that can be undone within 30 days. Undo removes only what the batch wrote that remains unchanged — records modified or already used in the meantime stay in place, so correct mistaken imports without delay.
- **Templates and profiles.** Ready-to-fill CSV and Excel templates, reusable import profiles and a step-by-step migration guide.

### Invoicing (Pro)

- **Vendus as a third invoicing service.** Besides Moloni and InvoiceXpress, the shop can now connect Vendus in **Settings → Invoicing** to issue invoices and other documents.

### WhatsApp and AI-assisted service (Pro)

- **The AI waits for the customer to finish writing.** New option in the bot settings: the AI waits a few seconds without new messages and replies once to the whole sequence, instead of replying to each loose message (adjustable from 0 to 30 seconds; with 0 it replies immediately, as before).
- **No repeated sends.** Fixes to never repeat an already sent reply and to not lose messages when the app restarts or the connection drops mid-send.
- **Per-user drafts.** In the inbox, drafts are now per user — a team member no longer sees or loses another member's draft.
- **Permanent failures flagged.** When a message fails permanently, the conversation is flagged in the inbox and the message is never re-sent by mistake.

### OficinaOS Trade (free)

- **OficinaOS Trade connection.** In **Settings → Trade**, link the shop to the B2B marketplace once — no Cloud plan needed.
- **Sell from the record.** List devices on Trade directly from a repair record or a trade-in, without leaving the app; photos are automatically processed before being published.

### Shop and fixes (free)

- **Safer customer merge.** Merging two customers now shows a preview of what is kept in each field — review it before confirming. When both customers have an address, the kept customer's address wins; and if the combined notes exceed 2,000 characters, the other customer's notes may be left out. If the final notes outcome changes after the preview, the merge is refused and must be previewed again; the remaining fields are re-read at confirmation time.
- **Stronger certificate-key protection.** On Windows, the key of the certificate used for secure connections to the app is now restricted to the account running the app, the system and administrators; before every key write, the directory ACL is verified exactly — any permission held by another principal is removed and protection fails rather than reporting falsely.
- **More resilient updates.** Checking for new versions tolerates network failures and access limits better, and installation always requires a recent confirmation from the shop.
