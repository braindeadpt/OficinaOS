# Triagem dos issues abertos — dezembro 2026

Data: 2026-12-16. Âmbito: todos os issues abertos recolhidos em `braindeadpt/OficinaOS` (31) e `braindeadpt/oficinaos-cloud` (16).

## Método e limites

- Código verificado nos snapshots limpos de `main`: app `f1f54f0c` (merge #381, winget v1.0.29) e cloud `42c5ec4` (merge #202, notas de crédito).
- As linhas indicadas referem-se a esses snapshots; caminhos da cloud levam prefixo `oficinaos-cloud:`.
- Não foi alterado código, nem foram fechados/etiquetados/comentados issues.
- «Não confirmado» significa que a leitura estática não provou o cenário operacional; não é uma afirmação de que está resolvido.
- Não foram copiados segredos, tokens, telefones ou dados de clientes.

## A — bloqueia a primeira loja real

| Issue | Repo | Título | Justificação/evidência |
|---|---|---|---|
| #269 | app | `[ops] app.oficinaos.app indisponível: Cloudflare 530/error 1033` | Confirmado externamente: `https://app.oficinaos.app/` continua HTTP 530/1033, enquanto `https://cloud.oficinaos.app/health` responde 200. |
| #331 | app | HTTPS LAN: fechar achados de segurança antes do piloto | Confirmado parcialmente. O HTTPS LAN existe, mas ainda não há separação clara de namespace de cookies por transporte/porta: `server/lib/auth.ts:60-96` deriva os atributos de `APP_URL`; a origem LAN é confiada dinamicamente em `server/lib/auth.ts:67-87`. O corpo lista vários achados de certificado/firewall que precisam de subchecklist antes do piloto. |
| #199 | cloud | Relay WhatsApp: vincular envio ao número pinned da sequência | Confirmado. O relay usa o `whatsappPhoneNumberId` guardado nas credenciais, mas o schema/contrato de envio não transporta nem valida um pinned `phoneNumberId` (`oficinaos-cloud:src/routes/whatsapp.ts:68-81`, `:94-116`). Pode entregar uma sequência antiga pelo número errado — risco de privacidade. |
| #204 | cloud | Vendus NC: validar a identidade do documento original e da linha creditada | Confirmado. A NC envia `reference_document.document_row` (`oficinaos-cloud:src/invoicing/vendus.provider.ts:1030-1036`), mas a expectativa persistida guarda conteúdo/valores e não a identidade da linha-fonte (`:43-55`, `:1008-1015`). Com linhas idênticas, o teto por linha pode ficar corrupto — integridade fiscal. |
| #205 | cloud | NCs: refinamentos de robustez adiados da revisão do PR #202 | Confirmado pelo menos no achado 5: a leitura do original valida tipo/estado, mas não exige `id`/`document_id` igual a `input.original.externalId` (`oficinaos-cloud:src/invoicing/vendus.provider.ts:837-854`). O mesmo issue inclui riscos de POST adicional, adoção por conteúdo coincidente e replay de rascunho apagado. |

### Ordem recomendada para A

1. **#269 — pequeno**: operação Cloudflare/DNS/origem; desbloqueia validação externa sem mexer em código.
2. **#204 — médio**: investigar o detalhe NC Vendus, persistir e comparar a identidade linha-fonte. Deve preceder uso real de NCs.
3. **#205 — médio**: corrigir primeiro os pontos fiscais 5/2/1; coordenar com #204 por mexer nos mesmos caminhos.
4. **#199 — pequeno/médio**: alargar contrato app→cloud com o número esperado e rejeitar mismatch no relay.
5. **#331 — médio/grande**: fechar a subchecklist de segurança antes de pilotar HTTPS LAN; HTTP LAN continua como fallback controlado.

## B — vale a pena antes de crescer

| Issue | Repo | Título | Justificação/evidência |
|---|---|---|---|
| #380 | app | testes de integração: teardown flaky no pre-commit + BD de teste é o cluster da Cloud dev | Confirmado parcialmente: fallback partilhado `postgresql://test:test@localhost:5432/test` (`vitest.setup.ts:25`); `vitest.config.ts:17` aumenta `testTimeout` sem `hookTimeout`. A ligação ao cluster Cloud depende da máquina — não confirmada. |
| #370 | app | Minors pendentes do instalador silencioso Windows (PR #366) | Confirmado parcialmente: o update regista reparação antes do lockdown (`installer/setup-service.ps1:450-506`) e há passos de inicialização sensíveis a estado pré-existente (`:422-425`). Raro, mas mexe em instalação/update. |
| #365 | app | Instalador Windows: follow-ups Minor do PR #360 | Confirmado parcialmente: VirusTotal valida HTTPS mas não host exato e envia a chave em query (`installer/virustotal-scan.ps1:79-82`, `:244-250`); rollback/firewall depende de sequência operacional (`installer/setup-service.ps1:180-193`). |
| #364 | app | IA diferida: endurecer validações e testes menores | Não confirmado como bloco. Algumas áreas já foram endurecidas (`server/services/bot-ai-sequences.ts:701-720`, `:844-890`), mas não foi possível mapear todos os minors. Mantido B por mexer em envios automáticos. |
| #363 | app | Refinamentos Minor da liquidação adiada do outbox (revisão do #361) | Confirmado: `inboxRecordPendingAt` é capturado no `catch`, depois da transação falhar (`server/services/notification-outbox.service.ts:284-323`); a decisão de congelar/usar `customerId` atual continua pendente. |
| #357 | app | Follow-ups menores do PR Trade sell (#356) | Não confirmado. O módulo Trade existe (`server/services/trade-listings.service.ts`), mas os minors de UX/concorrência exigem verificação interativa. B por impacto em stock/vendas. |
| #355 | app | Inbox: isolar takeover e rollback por tentativa de envio | Confirmado parcialmente. Há claim/revert por rascunho (`server/services/staff-inbox-tools.ts:844-860`, `:952-1060`) e takeover antes do transporte (`server/routes/inbox.ts:499-527`), mas a fronteira por tentativa/rollback ainda não está isolada como pedido. |
| #353 | app | IA diferida: preservar resultado desconhecido após submissão sem conclusão | Confirmado parcialmente. Há marcação de submissão (`server/jobs/bot-ai-sequence-worker.ts:34-105`) e arquivo de incerteza (`server/services/bot-ai-sequences.ts:844-890`), mas não ficou provado que todo crash pós-submissão preserve o resultado completo. |
| #351 | app | IA diferida: preservar todas as respostas incertas até reconciliação | Confirmado. O schema só tem `uncertainReply`/`uncertainReplyAt` (`prisma/schema.prisma:2476-2477`) e o fecho incerto sobrescreve esse par (`server/services/bot-ai-sequences.ts:874-876`); não há histórico de todas as incertas. |
| #349 | app | IA diferida: invalidar sequências quando a conversa é assumida | Confirmado. `takeoverConversation` só define `aiPausedAt`, `assignedToId` e estado (`server/services/inbox-ai-control.ts:237-251`); não incrementa `cancelVersion` nem cancela sequências na mesma transação. |
| #346 | app | Seguimento minor da cache e do fluxo de atualizações | Não confirmado. O minor específico exige reprodução operacional; B por pertencer ao fluxo de atualização. |
| #345 | app | Seguimento minor da validação de notas na junção de clientes | Não confirmado. A fusão de clientes é operação sensível; não foi reproduzida estaticamente. |
| #339 | app | Trade link: follow-ups menores da revisão do PR #337 | Não confirmado. Módulo opcional, mas com impacto em stock/vendas quando usado. |
| #334 | app | HTTPS LAN: preservar opt-in em updates Docker | Confirmado parcialmente: `ATUALIZAR.bat`/`INICIAR.bat` referenciam `docker-compose.app.yml` sem o overlay `docker-compose.lan-https.yml`, embora o overlay exista. Falta reproduzir o update real; por isso não é A. |
| #318 | app | Instalador hosted do Ponto: hardening restante | Não confirmado. Hardening operacional relevante antes de múltiplas instalações, sem prova estática suficiente. |
| #314 | app | Importador: hardening de concorrência e recuperação durável | Não confirmado. Importação/migração de dados exige robustez; cenário concorrente não foi provado. |
| #288 | app | Avaliar bloqueio distribuído de emissão fiscal se a app passar a correr multi-processo | Não confirmado/futuro. Hoje o problema é arquitetural e condicionado a multi-processo; deve ser resolvido antes de escalar. |
| #286 | app | Definir restauração do imposto quando a autorização Moloni é cancelada | Confirmado: `/invoicing/moloni/start` limpa códigos/imposto antes do OAuth (`server/routes/settings.ts:1398-1417`) e não restaura se for cancelado. |
| #253 | app | Papel MANAGER (gerente) | Confirmado como ausência funcional: só existem `OWNER`, `TECHNICIAN`, `FRONT_DESK` (`shared/constants/roles.ts:2-4`, `prisma/schema.prisma:21-23`). Decisão útil antes de crescer. |
| #203 | cloud | NCs parciais: rateio persistente dos cêntimos de desconto entre notas com referências diferentes | Pendente pela ordem dos commits: aberto após #202 e `main` termina nesse merge. A reserva já soma quantidades em milionésimos (`oficinaos-cloud:src/routes/invoicing.ts:1266-1295`), mas o insert não persiste rateio de cêntimos (`:1297-1307`). |
| #201 | cloud | Vendus: 3 refinamentos menores adiados do PR #198 | Não confirmado como bloco. Há endurecimentos posteriores (`oficinaos-cloud:src/invoicing/vendus.provider.ts:43-61`, `:650-666`), mas os três minors não foram mapeados um a um. |
| #200 | cloud | Vendus: vincular escritas à caixa e ao meio de pagamento da reserva | Confirmado parcialmente: `paymentMethodId` entra na expectativa/validação (`oficinaos-cloud:src/invoicing/vendus.provider.ts:43-55`, `:462-464`, `:653-661`), mas `registerId` não faz parte de `VendusIssuanceExpectation` apesar de ser enviado (`:421-422`, `:1043`). |
| #197 | cloud | SMS Cloud: expor a conta/device de origem no inbound | Não confirmado. Importante para auditoria/multi-conta, mas o contrato atual completo não foi provado. |
| #195 | cloud | HTTPS LAN: hardening diferido da fase 1 | Confirmado parcialmente. Existe limpeza TXT durável/dupla confirmação, mas não foi encontrado binding de `zoneId` na identidade/cleanup. Relacionado com app #331/#334. |
| #183 | cloud | Atendimento avulso (`pipeline.ts`): aplicar limite de respostas da IA, aviso, assumir/devolver e resumo | Não confirmado. Gap de produto/robustez; antes de crescer evita custos e conversas sem dono. |
| #172 | cloud | Faturação: recuperação de rascunhos com desconto e discard interrompido | Parcialmente mitigado. A derivação por loja das chaves já existe (`oficinaos-cloud:src/invoicing/idempotency.ts`), mas discard distribuído, compatibilidade rollback, multi-réplica e reconciliação operacional continuam pendentes/arquiteturais. |
| #159 | cloud | Moloni: configurar série de recibos para liquidar FT | Confirmado funcionalmente: a configuração Moloni continua centrada em `documentSetId`/`paymentMethodId` (`oficinaos-cloud:src/routes/invoicing.ts:1182-1204`); não há escolha de série de recibos para liquidação FT. |

## C — pode esperar

| Issue | Repo | Título | Justificação/evidência |
|---|---|---|---|
| #358 | app | IA diferida: reforçar o teste transacional do PARAR | Melhoria de teste. O cancelamento legal existe e é transacional (`server/services/bot-ai-sequences.ts:449-548`); falta cobertura adicional. |
| #342 | app | Seguimento minor da guarda de migrações no CI | Minor de processo/CI, sem impacto direto na loja real. |
| #80 | app | Proposta de contribuição: importadores, estados, tarefas, anexos e agenda | Proposta ampla de produto/contribuição; precisa de decomposição, não é defeito confirmado. |
| #72 | app | Encaminhar reparações entre lojas registadas | Feature futura de rede/marketplace. |
| #69 | app | Integração com o OficinaOS Market: ficha → venda, ficha → pedido de peça, stock → anúncios | Feature futura; pode sobrepor-se parcialmente ao trabalho Trade, mas não bloqueia a primeira loja. |
| #162 | cloud | Revisão CodeRabbit em falta no #158 (commits `6a1125d`…`881e41c`) | Processo/revisão, não defeito operacional provado. O PR já tem revisões/comentários e correções posteriores. |
| #151 | cloud | Bot das reparações: avaliar filtro de mensagens triviais antes da IA | Otimização de custo/comportamento; pode esperar. |
| #6 | cloud | Importador IA (Pro) + serviço de migração remota | Iniciativa de produto pós-lançamento, não defeito confirmado. |

## D — já resolvido ou obsoleto

| Issue | Repo | Título | Evidência/resolução |
|---|---|---|---|
| #373 | app | Instaladores v1.0.23–v1.0.27: upgrade Windows deixa ficheiros de `data\` ilegíveis | Resolvido em `4cddc4fa` e hardening posterior. `installer/setup-service.ps1` tem deteção/reparação ACL escopada a `dataRoot`, tarefa SYSTEM, `takeown`, `icacls /reset`, DACLs restritivas e verificação (`:264-280`, `:406-420`, `:450-506`). |
| #308 | app | Reconciliar falhas terminais do outbox na caixa de entrada | Resolvido por #361 (`e6bab5ff`, `ce4f9329`, merge `470b8d1f`). Há liquidação adiada com janela 24h, backoff, idempotência e reconciliador update-only (`server/services/notification-outbox.service.ts:950-1085`). #363 é follow-up, não duplicado. |
| #352 | app | IA diferida: tornar observável uma sequência com retries esgotados | Resolvido. `exhaustBotAiSequenceGeneration` marca a geração terminal `FAILED` (`server/services/bot-ai-sequences.ts:701-720`, `:797`) e o schema contém `FAILED` (`prisma/schema.prisma:785`). |
| #299 | app | Analisar HTTPS em rede local para eliminar avisos de transferência | Obsoleto como issue de análise: a funcionalidade existe (`server/services/lan-https.service.ts`, `server/services/lan-https-listener.ts`); os restantes riscos estão especificados em #331/#334 e cloud #195. |
| #241 | app | Alinhar criação e identidade de utilizadores com o Better Auth | Resolvido. Username máximo 50 (`server/lib/auth.ts:174`), normalização lowercase e `displayUsername` (`server/services/user.service.ts:202-230`), password máxima 128 (`shared/schemas/auth.schema.ts:7`); commits `f33702a6`, `37d28b18`, `7e0bff13`. |
| #189 | cloud | Health com commit e guarda de migrações novas | Resolvido em `5f8c51d`: `/health` devolve commit/probe schema (`oficinaos-cloud:src/routes/health.ts:77-133`), Dockerfile injeta `GIT_SHA` (`oficinaos-cloud:Dockerfile:40`) e CI corre a guarda (`oficinaos-cloud:.github/workflows/ci.yml:20`). |
| #191 | cloud | Faturação: dar prioridade ou prazo ao DELETE de credenciais na fila da loja | Resolvido em `5f8c51d` + hardening posterior: filas high/normal, revalidação após espera e DELETE com `priority: "high"` (`oficinaos-cloud:src/routes/invoicing.ts:216-268`, `:751-786`). |

### Comentários prontos para fechar D

- **app #373:** “Fechado: a reparação de ACLs/dataRoot foi integrada no instalador/update e está em `main` desde `4cddc4fa`, com endurecimento posterior até v1.0.29.”
- **app #308:** “Fechado: a reconciliação/liquidação adiada de falhas terminais do outbox foi implementada no PR #361 (`e6bab5ff`, `ce4f9329`). Os refinamentos menores continuam em #363.”
- **app #352:** “Fechado: sequências com retries esgotados passam a estado terminal `FAILED` observável (`exhaustBotAiSequenceGeneration`).”
- **app #299:** “Fechado como substituído: a análise resultou na implementação HTTPS LAN; os pontos restantes estão em #331, #334 e oficinaos-cloud#195.”
- **app #241:** “Fechado: criação/identidade de utilizadores foi alinhada com Better Auth — limites, lowercase, `displayUsername` e atomicidade já estão em `main`.”
- **cloud #189:** “Fechado: `/health` inclui commit/probe de schema e o CI valida prefixos de migrações desde `5f8c51d`.”
- **cloud #191:** “Fechado: o DELETE de credenciais entra na fila de alta prioridade, com revalidação de autorização/configuração após a espera, desde `5f8c51d` e hardening posterior.”

## Duplicados e sobreposições

Não encontrei pares 100% duplicados. Há guarda-chuva/subdivisões:

1. **#299** é o guarda-chuva original HTTPS LAN; o trabalho atual está em **app #331/#334** e **cloud #195**. Fechar #299 como substituído, manter os específicos.
2. **#308 vs #363** não são duplicados: #308 era a funcionalidade base (resolvida); #363 contém refinamentos abertos.
3. **#349/#351/#353/#355/#358/#364** partilham subsistema mas são achados distintos; corrigir em lote, não fechar como duplicados.
4. **#200/#201/#203/#204/#205/#172/#159** partilham faturação, mas têm escopos diferentes. #204/#205 contêm integridade fiscal A; os restantes ficam B/C conforme acima.

## Lotes propostos para B

1. **Faturação Cloud/Vendus/Moloni** — cloud #200, #201, #203, mais partes B de #172/#159 depois de resolver #204/#205. Ficheiros: `oficinaos-cloud/src/invoicing/vendus.provider.ts`, `oficinaos-cloud/src/routes/invoicing.ts`, `oficinaos-cloud/src/invoicing/idempotency.ts` e testes de invoicing. Partilham reservas, snapshots, reconciliação e contratos fiscais.
2. **Inbox/IA diferida/outbox** — app #349, #351, #353, #355, #363 e revisão final de #364; #358 pode entrar como cobertura. Ficheiros: `server/services/bot-ai-sequences.ts`, `server/jobs/bot-ai-sequence-worker.ts`, `server/services/inbox-ai-control.ts`, `server/services/staff-inbox-tools.ts`, `server/services/notification-outbox.service.ts`, `prisma/schema.prisma`. Exige um desenho único de posse/cancelamento/gerações e reconciliação.
3. **Instalador/update/importer Windows e LAN Docker** — app #314, #318, #334, #346, #365, #370. Ficheiros: `installer/setup-service.ps1`, `installer/virustotal-scan.ps1`, `INICIAR.bat`, `ATUALIZAR.bat`, `docker-compose*.yml` e scripts de importação/update. Validar numa matriz de upgrades reais.

## Pontos explicitamente não confirmados

#346, #345, #339, #318, #314, #288, #357 (app); #197, #183 e parte de #201 (cloud). A classificação acima reflete prioridade/risco; antes de implementação cada um precisa de reprodução ou leitura mais profunda do subachado específico.
