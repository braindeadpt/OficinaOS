# OficinaOS v1.0.29 — notas da versão

## Português

### Antes de atualizar

- Faça uma cópia de segurança antes de atualizar, como habitualmente. As migrações da base de dados aplicam-se automaticamente no arranque.
- **Se uma atualização anterior falhou e o OficinaOS deixou de abrir, instale esta versão: o instalador repara as permissões e os seus dados ficam intactos.** Não precisa de correr comandos nem de reinstalar — basta instalar por cima.

### Instalador do Windows (grátis)

- **Reparação automática de atualizações falhadas.** Nas versões 1.0.23 a 1.0.27, uma atualização podia deixar os dados da aplicação inacessíveis no Windows — o OficinaOS deixava de abrir e a reparação exigia comandos manuais. Esta versão deteta esse estado durante a instalação e repara as permissões automaticamente, com os dados intactos. Após a reparação, a base de dados e as cópias de segurança ficam restritas ao sistema e aos administradores do computador; os ficheiros enviados para a aplicação e os registos de atividade continuam acessíveis aos utilizadores do computador, como já acontecia.
- **Menos alertas de antivírus no ícone da bandeja.** O ícone da bandeja passa a ser compilado de forma determinística e sem os padrões que alguns antivírus sinalizavam — o Microsoft Defender e outros motores deixaram de o assinalar. O SmartScreen pode continuar a avisar porque o programa não está assinado — nesse caso, escolha «Mais informações» → «Executar mesmo assim» para continuar.
- **Atualizações testadas antes de cada versão.** Além do teste de instalação num Windows limpo, cada versão passa a ser testada a atualizar a partir de versões anteriores reais — incluindo o cenário de uma atualização anterior falhada — antes de ser publicada.

## English

### Before updating

- Make a backup before updating, as usual. Database migrations are applied automatically on startup.
- **If a previous update failed and OficinaOS stopped opening, install this version: the installer repairs the permissions and your data stays intact.** No commands or reinstall needed — just install over the top.

### Windows installer (free)

- **Automatic repair of failed updates.** In versions 1.0.23 to 1.0.27, an update could leave the application data inaccessible on Windows — OficinaOS would no longer open and recovery required manual commands. This version detects that state during installation and repairs the permissions automatically, with your data intact. After the repair, the database and the backups are restricted to the system and the computer's administrators; the files uploaded to the application and the activity logs remain accessible to the computer's users, as they already were.
- **Fewer antivirus alerts on the tray icon.** The tray icon is now built deterministically and without the patterns some antivirus engines flagged — Microsoft Defender and other engines no longer flag it. SmartScreen may still warn because the program is not signed — in that case, choose "More info" → "Run anyway" to continue.
- **Updates tested before every version.** Besides the clean-Windows installation test, every version is now tested upgrading from real previous versions — including the failed-update scenario — before being published.
