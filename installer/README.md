# Instalador Windows (`OficinaOS-Setup.exe`)

Instalação "à Windows" para PCs de balcão: um `.exe` único que instala a app
como serviços — sem Docker, sem janelas de consola, sem admin depois de
instalado. Construído em CI por `.github/workflows/release.yml` (job `setup`)
em cima do bundle portátil (Bun + PostgreSQL + app já compilados).

## O que instala

| Peça | Destino |
|---|---|
| Binários (app, `bun`, `pgsql`, `tools`) | `C:\Program Files\OficinaOS` — só leitura |
| Estado (BD, uploads, backups, logs) | `C:\ProgramData\OficinaOS` — mutável |
| Serviço `OficinaOS-DB` | Postgres via `pg_ctl register`, arranque automático |
| Serviço `OficinaOS` | app via WinSW (`tools\WinSW.NET4.exe` + `WinSW.NET4.xml`), depende do DB |
| `OficinaOSTray` | ícone na bandeja (HKLM Run): Abrir / Estado / Backup / Recuperar acesso / Parar / Reiniciar |
| Firewall | TCP 4000 sempre em redes Privada/Domínio; a app limita essa regra ao executável real no arranque. TCP 4443 só enquanto o HTTPS LAN está ativo, com o mesmo limite |
| Tarefa `OficinaOS Backup` | `backup.ps1` diário às 03:30 como SYSTEM |

`.env` é gerado uma vez em `app\.env` com `APP_URL=http://oficinaos.local:4000`
— o nome é anunciado por mDNS (`MDNS_HOSTNAME=oficinaos`), logo tablets e
telemóveis ligam sempre ao mesmo endereço mesmo que o router mude o IP do PC.

## Segurança local (desde v1.0.12)

O Postgres exige password (`scram-sha-256`) — gerada na instalação e guardada
no `.env`; clusters antigos em `trust` migram sozinhos no re-setup. `data\`,
`backups\`, `lan-https\` e `app\.env` têm ACL restrita (só Administrators, SYSTEM e NETWORK
SERVICE) — dados de clientes não são legíveis por outros utilizadores do PC.

## Recuperação de acesso (desde v1.0.22)

Dono/admin trancado fora? Tray → **«Recuperar acesso…»** (pede elevação UAC —
a prova de acesso físico ao servidor) → escolher a conta → a password
temporária aparece uma vez com «Copiar» e tem de ser mudada no primeiro
login. Nada fica escrito em ficheiro nem log. Funciona por
`tools\recover-access.ps1` → `bun run recover-access` em `app\`. Em
Docker/Linux: `docker compose exec app bun run recover-access -- --user
<username>`. Desativado em modo demo. Detalhes em
`docs/recuperar-acesso.md`.

## Desinstalar

Remove serviços, regras de firewall HTTP/HTTPS, tarefa de backup e ficheiros; pergunta se
apaga `C:\ProgramData\OficinaOS` (BD + backups). "Não" = upgrade posterior
reaproveita os dados.

## Assinatura de código, reputação e antivírus

O `.exe` sai não-assinado → SmartScreen avisa "editor desconhecido". Enquanto
não houver certificado, a mitigação gratuita é:

- o build falha se `OficinaOS-Setup.exe` ou `OficinaOSTray.exe` ficarem sem
  produto, empresa, descrição, copyright e versões completas;
- o WinSW é distribuído com o nome original `WinSW.NET4.exe` — o serviço
  continua a chamar-se `OficinaOS` porque o `<id>`/`<name>` estão no XML —
  evitando o sinal de ficheiro renomeado (`OriginalFilename` ≠ nome em disco);
- o `release.yml` corre `installer\virustotal-scan.ps1` antes da publicação.
  O passo é visível no resumo do job e **não bloqueia** a release. Para o ativar,
  o dono cria o segredo `VIRUSTOTAL_API_KEY` no repositório (chave gratuita do
  VirusTotal); sem segredo o passo só escreve um aviso e continua. O scan cobre o
  instalador e os executáveis que os serviços/scripts arrancam diretamente —
  cobrir todos os `.exe` auxiliares do PostgreSQL multiplicaria pedidos contra o
  limite da chave gratuita;
- `installer\winget\` tem o manifesto validado e as instruções de submissão ao
  `microsoft/winget-pkgs` (manual, só depois de aprovação do dono).

### Revisão Microsoft de falsos positivos (passo manual de release)

A Microsoft documenta que a reputação SmartScreen de consumo cresce por volume de
downloads limpos; não há submissão que "compre" reputação. O portal
`https://www.microsoft.com/en-us/wdsi/filesubmission` serve para revisão de
falso positivo/Security Intelligence. Se o Defender ou o resumo VirusTotal
acusarem uma release, submeter como **Software developer** com o
`OficinaOS-Setup.exe` da tag e texto como:

> OficinaOS is an open-source repair-shop management application distributed
> from https://github.com/braindeadpt/OficinaOS. This release installer is
> currently unsigned. It installs a local web application with bundled Bun and
> PostgreSQL runtimes, creates two Windows services (`OficinaOS` and
> `OficinaOS-DB`) and an inbound firewall rule for TCP 4000 so devices in the
> shop can connect. These service-management actions are legitimate product
> behavior; we believe the detection is a false positive. Source code and the
> GitHub Actions build workflow are public.

Guardar o URL/ID da submissão nas notas internas da release. Se a revisão vier
limpa, referenciá-la na resposta às lojas; se vier como malware, parar a release
e investigar antes de republicar.

## Build local (dev)

Requer Inno Setup 6 e o bundle portátil montado em `installer\stage\`
(`app\ bun\ pgsql\ tools\` + `OficinaOS.ico` na raiz de `installer\`):

```powershell
# compilar o tray — o build-windows.ps1 descobre o csc Roslyn automaticamente
# (vswhere + Enterprise/Professional/Community/BuildTools, com fallback para o
# csc legado do Framework, que gera hash diferente em cada build). Para compilar
# à mão usa o build-windows.ps1, ou adapta o caminho à edição do VS instalada:
& "C:\Program Files\Microsoft Visual Studio\2022\Community\MSBuild\Current\Bin\Roslyn\csc.exe" `
  /target:winexe /deterministic /optimize+ `
  /win32icon:installer\OficinaOS.ico /win32manifest:installer\tray\OficinaOSTray.exe.manifest `
  /out:installer\stage\tools\OficinaOSTray.exe `
  /r:System.Windows.Forms.dll /r:System.Drawing.dll installer\tray\OficinaOSTray.cs

# compilar o instalador
& "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe" /DMyAppVersion=dev installer\oficinaos.iss
# sai em dist\OficinaOS-Setup-dev.exe
```

`setup-service.ps1` é idempotente — corre à mão (`-Uninstall` para remover
serviços, `-Stop` para parar antes de mexer nos ficheiros).
