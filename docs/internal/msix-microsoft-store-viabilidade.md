# MS1 — viabilidade do OficinaOS na Microsoft Store (MSIX)

Data da investigação: 2026-12-11. Âmbito: apenas a Parte 1 do prompt MS1; não se construiu protótipo nem se alterou o instalador atual.

## Conclusão

**Não viável como canal público da Microsoft Store para a arquitetura atual, sem uma exceção de certificação da Microsoft e uma reengenharia significativa.**

A razão decisiva não é o MSIX em si — um MSIX com serviços pode ser instalado localmente por sideloading — é a combinação de três fatores:

1. A capacidade `packagedServices` é obrigatória para declarar os serviços `OficinaOS` e `OficinaOS-DB`. A documentação de capacidades da Microsoft diz que ela se destina a aplicações criadas por parceiros Microsoft e empresas e acrescenta, literalmente: **“We don't recommend that you declare this capability in applications that you submit to the Microsoft Store. In most cases, the use of this capability won't be approved.”** Se algum serviço correr como LocalSystem, aplica-se o mesmo aviso a `localSystemServices`.
2. Um serviço com arranque automático deixa o pacote permanentemente “em uso”. A regra atual do MSIX é **não fazer servicing de um pacote em uso**; por omissão a atualização falha com `ERROR_PACKAGES_IN_USE`. A opção de terminar processos existe para deployment controlado, mas não é uma opção que a submissão da Store garanta aplicar. O modo declarativo `uap17:UpdateWhileInUse="defer"` só existe no Windows 11 24H2+ e adia a atualização até o pacote deixar de estar em uso — algo que pode não acontecer durante semanas num PC de balcão sempre ligado.
3. A instalação atual depende de passos de provisionamento elevados e customizados (`setup-service.ps1`): gerar segredos, criar ACLs, inicializar o PostgreSQL, criar a tarefa de backup e ajustar firewall. MSIX não executa o instalador Inno nem esse script. `customInstallActions` existe, mas está documentado como reservado a certos jogos desktop publicados pela Microsoft/parceiros e a Microsoft diz que não será concedido para outros cenários.

Por isso, continuar para a Parte 2 agora produziria, na melhor hipótese, um MSIX que funciona em testes locais mas cuja aprovação na Store permaneceria incerta e cuja atualização automática seria estruturalmente pouco fiável. Isso não prova a viagem crítica — “cliente carrega em Obter e a loja fica operacional e atualizada” — pelo que a decisão recomendada é **parar aqui**.

Uma edição Store diferente seria possível em teoria se o produto aceitasse uma limitação grande: correr a aplicação e o PostgreSQL como processos da sessão do utilizador (sem serviços Windows, sem servidor ativo antes do login). Isso já não é o mesmo produto operacional — tablets/telemóveis da loja deixam de ter acesso quando o PC está só no ecrã de login — e por isso não foi tratado como viável para este prompt.

## Premissa de assinatura/custo

A premissa económica está correta para MSIX: a Microsoft diz que uma conta de programador é gratuita e que, em pacotes MSIX/AppX submetidos à Store, não é preciso certificado próprio — após certificação a Store assina os pacotes com um certificado Microsoft. O contraste com o instalador atual também está correto: uma submissão MSI/EXE exige que o instalador e os PEs já venham assinados pelo publicador com um certificado ligado a uma CA do Microsoft Trusted Root Program.

Fontes:

- <https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/publish-first-app>
- <https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options>
- <https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msi/app-package-requirements>
- <https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/app-package-requirements>

## 1. Requisitos da Store/MSIX para serviços

### O que o MSIX suporta tecnicamente

- Serviços em MSIX existem desde o Windows 10 2004. Como podem arrancar em segundo plano e alterar a máquina, a instalação de um pacote com serviços exige privilégios de administrador.
- `desktop6:Service` declara um serviço instalado e registado com a app. Suporta conta `localSystem`, `localService` ou `networkService`, tipo de arranque `auto`, `manual` ou `disabled`, argumentos, dependências e triggers. `desktop7:Service` (Windows 10 build 19645+) acrescenta `delayedStart`.
- MSIX não suporta serviços por utilizador; só serviços de sessão 0, por máquina, numa daquelas contas de sistema.
- Não são suportados serviços com dependências fora do pacote. No nosso caso a dependência `OficinaOS -> OficinaOS-DB` é interna e seria representável.
- Não encontrei nos schemas públicos `desktop6`/`desktop7` configuração de recuperação do Service Control Manager (restart on failure, ações ao falhar, atraso de retry). A alternativa seria o próprio supervisor/processamento interno, não a configuração clássica de recuperação do serviço.

Fontes:

- <https://learn.microsoft.com/en-us/windows/msix/packaging-tool/convert-an-installer-with-services>
- <https://learn.microsoft.com/en-us/uwp/schemas/appxpackage/uapmanifestschema/element-desktop6-service>
- <https://learn.microsoft.com/en-us/uwp/schemas/appxpackage/uapmanifestschema/element-desktop7-service>
- <https://learn.microsoft.com/en-us/uwp/schemas/appxpackage/uapmanifestschema/element-desktop6-dependencies>
- <https://learn.microsoft.com/en-us/uwp/schemas/appxpackage/uapmanifestschema/element-desktop6-triggerevents>
- <https://learn.microsoft.com/en-us/windows/msix/desktop/managing-your-msix-deployment-targetdevices>
- <https://learn.microsoft.com/en-us/windows/msix/desktop/desktop-to-uwp-prepare>

### Capacidades e aprovação na Store

- Serviços em MSIX exigem a capacidade restrita `packagedServices`. Se `StartAccount="localSystem"` for usado, é também exigida `localSystemServices`.
- A documentação diz que ambas são para aplicações de parceiros Microsoft/empresas, desaconselha a sua declaração em apps submetidas à Store e diz que **na maioria dos casos não serão aprovadas**.
- A aprovação só é relevante para a Store: sideloading com essas capacidades não precisa de autorização prévia. Isto significa que um teste local bem-sucedido **não** provaria aprovação na Store.
- Não encontrei uma lista pública de casos aprovados nem critérios objetivos de aceitação. As instruções da Store são para explicar cada capacidade restrita na página “Submission options”.
- As Microsoft Store Policies 7.20, secção 10.2.4 (em vigor desde 2026-10-22), também dizem que dependência de drivers ou NT services não-Microsoft geralmente não é permitida e deve ser divulgada nas notas de certificação. Há alguma ambiguidade textual quando o serviço vem integrado no próprio pacote — não é uma “dependência não integrada” — mas a redação reforça a postura restritiva da certificação perante serviços.

Fontes:

- <https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/app-capability-declarations>
- <https://learn.microsoft.com/en-us/windows/apps/publish/store-policies>
- <https://learn.microsoft.com/en-us/windows/apps/publish/store-readiness-checklist>

### Restrições importantes para o OficinaOS

- A app deve funcionar sem exigir elevação para partes da sua funcionalidade; a documentação MSIX diz que apps que requerem elevação para qualquer parte da funcionalidade não são aceites na Store. O fluxo atual do tray inclui ações que pedem UAC, como “Recuperar acesso…”, backup/escrita em zonas protegidas e gestão de serviços. Teria de ser redesenhado ou removido da edição Store.
- A instalação em si precisa de admin por causa dos serviços. Mesmo que a Store aceite o pacote, isto reduz a promessa de instalação simples para utilizadores que não são administradores do PC.

## 2. Dados em `C:\ProgramData\OficinaOS`

### O que o MSIX permite

- Por omissão, o pacote é instalado em `C:\Program Files\WindowsApps\<pacote>` e os ficheiros ficam bloqueados/só de leitura. Escrever dentro do pacote não é permitido.
- Escrever fora do pacote é permitido se a conta do processo tiver permissões nessa localização. A virtualização automática descrita pela Microsoft cobre sobretudo `AppData`/registry; `%ProgramData%` é um caminho partilhado real, não um estado privado da app.
- Portanto, um serviço empacotado pode criar/escrever em `C:\ProgramData\OficinaOS` **se a conta do serviço tiver permissão**. Como esse serviço corre como `networkService`/`localService`/`localSystem`, não basta “o utilizador ter permissão”; a DACL tem de permitir a conta do serviço.

Fontes:

- <https://learn.microsoft.com/en-us/windows/msix/desktop/desktop-to-uwp-behind-the-scenes>
- <https://learn.microsoft.com/en-us/windows/msix/msix-containerization-overview>
- <https://learn.microsoft.com/en-us/windows/msix/desktop/flexible-virtualization>

### O que teria de mudar no OficinaOS

Correção ao enunciado: hoje o `.env` **não** fica em `C:\ProgramData\OficinaOS`. O serviço instalado por Inno cria-o em `C:\Program Files\OficinaOS\app\.env` e protege-o por ACL; a BD, uploads, backups e logs é que ficam em `C:\ProgramData\OficinaOS`. Isto é importante porque, em MSIX, `app\.env` ficaria dentro do pacote só de leitura e seria impossível gerá-lo/preservá-lo no formato atual.

Para uma edição MSIX seria necessário:

1. Mover `.env`/segredos para `%ProgramData%\OficinaOS` e alterar o carregamento de configuração da app.
2. Criar e proteger esse diretório no primeiro arranque do serviço. MSIX não fornece uma maneira declarativa genérica de criar `C:\ProgramData\OficinaOS` com as ACLs exigidas pelo #366.
3. Substituir a fase elevada `setup-service.ps1` por provisionamento idempotente no serviço: gerar password do PostgreSQL, executar `initdb`, ajustar `pg_hba.conf`, criar a base `oficinaos`, escrever segredos e verificar ACLs.
4. Fazer tudo isto idealmente como `networkService`, porque `localSystem` exigiria a segunda capacidade restrita e aumentaria ainda mais o risco de certificação. É tecnicamente plausível que um diretório criado pelo serviço possa ser propriedade dessa conta e depois receber ACLs restritivas, mas não é uma garantia declarativa do MSIX: teria de ser implementado em código e validado em máquina limpa.

Conclusão desta parte: **tecnicamente possível, mas não é um empacotamento do instalador atual; é uma reescrita do bootstrap do produto.**

## 3. Firewall para TCP 4000

`desktop2:FirewallRules` suporta regras inbound/outbound, protocolo TCP, intervalo de portas e perfil `domainAndPrivate`. Logo, a regra necessária para TCP 4000 apenas em redes Privada/Domínio é representável no manifesto, associada ao executável que escuta a porta.

Fontes:

- <https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/desktop-to-uwp-extensions>
- <https://learn.microsoft.com/en-us/uwp/schemas/appxpackage/uapmanifestschema/element-desktop2-firewallrules>
- <https://learn.microsoft.com/en-us/uwp/schemas/appxpackage/uapmanifestschema/element-desktop2-rule>

Limitações no nosso caso:

- A regra tem de apontar para o executável real que abre a porta. No arranque atual há processos Bun aninhados; teria de se confirmar qual é o processo/listener final.
- A regra HTTPS LAN atual é dinâmica: a app cria/remove/limita TCP 4443 conforme existe certificado. Um serviço `networkService` não deve poder gerir firewall. Em MSIX a alternativa seria declarar uma regra estática para 4443 — menos precisa e potencialmente mais exposta — ou não suportar essa variante na edição Store.

## 4. Ícone da bandeja no arranque do Windows

MSIX suporta `windows.startupTask` para um executável full-trust. Contudo:

- o utilizador tem de abrir a app pelo menos uma vez, ou ativar a entrada em Definições/Gestor de Tarefas;
- o utilizador pode desativá-la e a app não a pode reativar programaticamente;
- o registo imediato no install sem primeiro launch usa uma capacidade Microsoft específica, não uma via geral para ISVs.

Fontes:

- <https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/desktop-to-uwp-extensions>
- <https://learn.microsoft.com/en-us/uwp/schemas/appxpackage/uapmanifestschema/element-desktop-startuptask>
- <https://learn.microsoft.com/en-us/uwp/api/windows.applicationmodel.startuptask>

Isto não reproduz exatamente o `HKLM Run` atual. Como o servidor continuaria a correr em serviço, o tray é conveniência; mas as ações privilegiadas do tray atual teriam de ser redesenhadas por causa da regra de elevação da Store.

## 5. Atualizações

### Detetar que corre empacotado e desligar o updater interno

A forma correta de detetar package identity é `GetCurrentPackageFullName`/`GetCurrentPackageFamilyName` (Win32) ou `Windows.ApplicationModel.Package.Current` num processo empacotado. A Microsoft tem uma página específica sobre isto.

Fontes:

- <https://learn.microsoft.com/en-us/windows/msix/detect-package-identity>
- <https://learn.microsoft.com/en-us/windows/win32/api/appmodel/nf-appmodel-getcurrentpackagefullname>
- <https://learn.microsoft.com/en-us/uwp/api/windows.applicationmodel.package.current>

Impacto no OficinaOS: `detectInstallMode()` atual decide “service” apenas com `sc.exe query OficinaOS`; num MSIX com os mesmos serviços continuaria a devolver “service” e deixaria o self-updater ativo. Seria necessário um mecanismo explícito de “edição Store/MSIX” antes desta deteção. Como o backend Bun não chama WinRT/appmodel diretamente, seria preciso um pequeno helper nativo ou uma variável/marcador introduzido pelo empacotamento, tratado como fonte secundária.

Alternativa sem mexer na deteção: o updater também se desliga se o pacote não incluir `scripts/update-apply.ps1` e `scripts/update-launch.ps1` — `getUpdateState()` exige os dois ficheiros para `canSelfUpdate` (`server/services/update.service.ts`) e `startUpdate()` rejeita o pedido sem eles. Omitir os scripts do MSIX é, por si só, suficiente para desativar o self-updater; a deteção explícita continua a fazer sentido para a UX (mensagens corretas ao utilizador em vez de um "modo service" que não atualiza).

### Quando é que o Windows aplica a atualização?

Não há um horário documentado controlável pelo pacote. A Store descarrega/instala em segundo plano conforme as definições de atualização automática do utilizador e as condições do sistema. A app pode usar APIs `Windows.Services.Store` para procurar, descarregar e pedir instalação “à conveniência do utilizador e da app”, incluindo download prévio e instalação posterior.

Mas há restrições decisivas:

- Existem APIs silenciosas (`TrySilentDownloadStorePackageUpdatesAsync`/`TrySilentDownloadAndInstallStorePackageUpdatesAsync`) desde o Windows 10 1803, mas só quando o utilizador permite atualizações automáticas e não está numa rede limitada; mesmo essas não contornam a regra de pacote em uso nem dão uma janela de manutenção controlada e transacional.
- `RequestDownloadAndInstallStorePackageUpdatesAsync` mostra UI e tem de ser chamado numa thread de UI; não é um mecanismo robusto para correr dentro de um serviço LocalSystem/NetworkService.
- Mesmo com download prévio, o MSIX não faz servicing do pacote enquanto estiver em uso.
- O comportamento predefinido é falhar com `ERROR_PACKAGES_IN_USE`; opções de deployment podem terminar processos ou deferir, mas não encontrei documentação que permita ao pacote/Partner Center escolher `ForceTargetApplicationShutdown` para as atualizações automáticas da Store.
- `uap17:UpdateWhileInUse="defer"` só em Windows 11 24H2+; em Windows 10/Windows 11 anteriores não resolve. Mesmo onde existe, a documentação apenas diz que a atualização fica pendente até haver oportunidade — não garante que essa oportunidade ocorra numa janela útil antes de um serviço automático voltar a arrancar.
- Há pelo menos um caso público no Microsoft Q&A de uma app Store com Windows Service cujas atualizações falham com `0x80073D02` enquanto o serviço corre; parando manualmente o serviço, a atualização completa. Isto é evidência de campo, não norma, mas é coerente com a documentação normativa.

Fontes:

- <https://learn.microsoft.com/en-us/windows/msix/msix-troubleshooting-guide>
- <https://devblogs.microsoft.com/insidemsix/msix-servicing-while-in-use/>
- <https://learn.microsoft.com/en-us/uwp/schemas/appxpackage/uapmanifestschema/element-uap17-updatewhileinuse>
- <https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/package-updates-from-store>
- <https://learn.microsoft.com/en-us/uwp/api/windows.services.store.storecontext.requestdownloadandinstallstorepackageupdatesasync>
- <https://learn.microsoft.com/en-us/uwp/api/windows.services.store.storecontext.trysilentdownloadandinstallstorepackageupdatesasync>
- <https://learn.microsoft.com/en-us/answers/questions/3873689/wpf-published-to-microsoft-store-app-update-blocked>

### Quanto tempo fica a app parada?

A Microsoft não publica um número. A janela seria: parar serviços → substituir/ativar pacote → arrancar DB e app → correr migrações → health check. Em dados pequenos podem ser segundos/minutos; com migrações e BD maior é variável. Se a Store/deployment terminar processos à força, pode cortar trabalho a meio. Se escolher defer, não há downtime nesse momento, mas a loja continua vulnerável/sem correções até reboot ou paragem dos serviços.

### Quanto demora a certificação de uma versão nova?

A certificação MSIX pode demorar até **três dias úteis**; depois da aprovação a listagem aparece em média em 15 minutos. Correções urgentes nunca são instantâneas.

Fonte: <https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/app-certification-process>

### E se uma migração falhar depois da atualização?

A Store atualiza ficheiros do pacote; não transaciona nem restaura `C:\ProgramData\OficinaOS`. Se a migração Prisma falhar ou deixar a base parcialmente migrada, o pacote novo já está instalado e a BD externa não é revertida. Reinstalar uma versão anterior também não “desmigra” dados.

Hoje o updater interno faz backup **antes** de trocar `app\` e correr migrações; se a versão nova falhar no health check, repõe `app.prev` e resolve migrações falhadas. Esse mecanismo desapareceria na edição Store se o updater fosse simplesmente desligado. Para preservar a garantia seria preciso mover o backup obrigatório para o arranque do serviço **antes de `prisma migrate deploy`** e falhar o arranque sem migrar quando o backup falhar. Mesmo assim, a recuperação seria operacional/manual: parar, restaurar dump, eventualmente voltar ao pacote anterior — e não algo que a Store faça.

Fonte interna: `scripts/update-apply.ps1` — fluxo backup → stop → swap → migrations/health → rollback.

### Rollout gradual

Sim: rollout gradual para atualizações MSIX por percentagem, ajustável ou interrompido sem nova submissão. “Halt” impede novos dispositivos de receber a versão, mas **não reverte** quem já a instalou.

Fonte: <https://learn.microsoft.com/en-us/windows/apps/publish/gradual-package-rollout>

### Coexistência Store + `.exe` direto

Não há isolamento automático entre os dois canais para recursos fora do pacote. Ambos usariam:

- os mesmos nomes de serviço (`OficinaOS`, `OficinaOS-DB`);
- a mesma porta 4000;
- o mesmo `%ProgramData%\OficinaOS`;
- potencialmente o mesmo cluster PostgreSQL e `.env`.

Na mesma máquina entrariam em conflito. Seria preciso detetar e bloquear instalação paralela, ou usar nomes de serviços/portas/diretórios diferentes — mas diretórios diferentes impedem upgrade cruzado simples. No processo de release, a Store ficaria normalmente atrasada face ao `.exe` por causa da certificação, e os dois canais não podem oferecer o mesmo mecanismo updater.

## 6. Desinstalação

A Microsoft diz que a desinstalação remove os ficheiros do pacote e writes virtualizados de AppData/registry, mas não remove ficheiros criados pelo utilizador fora dessas áreas. Como `%ProgramData%\OficinaOS` é estado real partilhado fora do pacote, deve persistir — o que é desejado para não apagar a loja sem aviso.

Fontes:

- <https://learn.microsoft.com/en-us/windows/msix/desktop/desktop-to-uwp-behind-the-scenes>
- <https://learn.microsoft.com/en-us/windows/msix/desktop/managing-your-msix-deployment-enterprise>
- <https://learn.microsoft.com/en-us/windows/msix/package/package-lifetime>

O problema é o inverso: também não há gancho de uninstall disponível para um ISV normal perguntar “quer apagar os dados?” ou limpar artefactos externos. `desktop6:UninstallAction`/`customInstallActions` é restrito a cenários de jogos Microsoft/parceiros. Os serviços e regras declarados no manifesto devem ser removidos como integrações do pacote, mas tarefas agendadas ou outros artefactos criados imperativamente ficariam órfãos se fossem criados.

Fonte: <https://learn.microsoft.com/en-us/uwp/schemas/appxpackage/uapmanifestschema/element-desktop6-custominstall>

## 7. O que não funciona em MSIX e alternativas

| Necessidade atual | Problema em MSIX | Alternativa possível |
|---|---|---|
| `setup-service.ps1` elevado no install | MSIX não executa o instalador Inno nem scripts arbitrários de install | primeiro arranque self-provisioning; grande reescrita |
| `.env` dentro de `app\` | pacote read-only | mover para `%ProgramData%\OficinaOS` e mudar carregamento |
| `initdb`, password Postgres, ACLs no install | sem custom install actions para ISV normal | bootstrap idempotente no serviço; complexo e tem de ser testado |
| HKLM Run para tray | HKLM real não é gravável pela app; registry/package virtualizado | `windows.startupTask`, com menos garantias e controlo pelo utilizador |
| tarefa agendada `OficinaOS Backup` | sem extensão declarativa equivalente; criar Task Scheduler imperativamente exige privilégios e não há cleanup no uninstall | timer dentro do serviço/app |
| updater interno zip/rollback | Store é dona das atualizações; substituir ficheiros do pacote é bloqueado | detetar MSIX e desativar updater; backup antes de migrações no arranque |
| firewall dinâmico 4443 | serviço não deve gerir firewall; manifesto é estático | declarar regra fixa ou retirar funcionalidade nesta edição |
| ações tray com UAC | apps que requerem elevação para parte da funcionalidade não são aceites | remover/redesenhar essas ações para conta/sem admin |
| pergunta de desinstalação sobre dados | sem uninstall hook geral | documentar que dados ficam; ferramenta/manual de limpeza separado |
| recuperação SCM do serviço | schema `desktop6:Service` não expõe recovery options | supervisor próprio/health watchdog, se necessário |

Fonte geral: <https://learn.microsoft.com/en-us/windows/msix/desktop/desktop-to-uwp-prepare>

## 8. Decisão e próximo passo recomendado

**Decisão: não avançar para a Parte 2 neste momento.**

A única pergunta que um protótipo local poderia responder com certeza — “é possível sideloadar e correr?” — já tem resposta teórica positiva, mas não resolve os dois bloqueadores relevantes da distribuição Store:

- aprovação da capacidade `packagedServices`, documentada como improvável na maioria dos casos;
- atualizações com serviços sempre em uso, sem controlo fiável de janela/paragem pela Store.

O passo mais barato antes de qualquer investimento seria o dono perguntar ao suporte/Partner Center, com a descrição concreta do produto, se uma app pública deste tipo pode ser aprovada com `packagedServices` usando `networkService`, sem `localSystemServices`. Se a resposta for negativa ou não vinculativa, a decisão fica fechada. Se a Microsoft confirmar por escrito que o cenário é elegível, aí sim faz sentido investir num protótipo — mas já sabendo que não é “empacotar o instalador atual”: é um projeto de bootstrap/update/backup bastante maior.
