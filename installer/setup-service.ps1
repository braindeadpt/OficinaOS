# setup-service.ps1 — instala/remove os servicos OficinaOS (Postgres + app).
# Chamado pelo instalador Inno (post-install, uninstall e pre-upgrade) e pode
# ser re-corrido a mao a partir de <install>\tools. Requer elevacao.
#
# Layout instalado:
#   C:\Program Files\OficinaOS\        app\ bun\ pgsql\ tools\  (so leitura)
#   C:\ProgramData\OficinaOS\          data\ uploads\ backups\ logs\ (mutavel)
#
# Servicos:
#   OficinaOS-DB — Postgres portatil via pg_ctl register (arranque automatico)
#   OficinaOS    — app Bun via WinSW, depende de OficinaOS-DB
param(
    [switch]$Uninstall,  # remove servicos/regras (chamado pelo desinstalador)
    [switch]$Stop        # so parar — pre-upgrade, liberta os ficheiros em {app}
)
$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot           # script fica em <install>\tools
$dataRoot = Join-Path $env:ProgramData "OficinaOS"
$pgData = Join-Path $dataRoot "data"
$pgBin = Join-Path $root "pgsql\bin"
$bun = Join-Path $root "bun\bun.exe"
$appDir = Join-Path $root "app"
$envPath = Join-Path $appDir ".env"
$winsw = Join-Path $root "tools\WinSW.NET4.exe"
$legacyWinsw = Join-Path $root "tools\OficinaOS.exe"
$logDir = Join-Path $dataRoot "logs"

New-Item -ItemType Directory -Force $logDir | Out-Null
Start-Transcript -Path (Join-Path $logDir "setup.log") -Append | Out-Null

$svcDb = "OficinaOS-DB"
$svcApp = "OficinaOS"

function Stop-OurServices {
    foreach ($svc in @($svcApp, $svcDb)) {
        $s = Get-Service -Name $svc -ErrorAction SilentlyContinue
        if ($s -and $s.Status -ne "Stopped") {
            Write-Output "A parar $svc..."
            Stop-Service -Name $svc -Force -ErrorAction SilentlyContinue
            $s.WaitForStatus("Stopped", (New-TimeSpan -Seconds 30))
        }
    }
}

function Remove-OurServices {
    $winswUninstaller = $null
    if (Test-Path $winsw) { $winswUninstaller = $winsw }
    elseif (Test-Path $legacyWinsw) { $winswUninstaller = $legacyWinsw }
    if ($winswUninstaller) {
        & $winswUninstaller uninstall 2>&1 | Out-Null
    }
    if (Get-Service -Name $svcDb -ErrorAction SilentlyContinue) {
        & "$pgBin\pg_ctl.exe" unregister -N $svcDb 2>&1 | Out-Null
        sc.exe delete $svcDb | Out-Null
    }
}

# ACLs por tipo de objeto: (OI)(CI) sao flags de propagacao de diretorio —
# aplicadas a ficheiros geram ACEs ineficazes (DACL vazia) e nem o proprietario
# do processo le o ficheiro. Diretorios levam heranca (ficheiros futuros
# herdam corretamente); ficheiros existentes levam direitos simples. SIDs em
# vez de nomes: sao localizados (Administradores em pt-PT) e nao resolvem no
# icacls fora de en-US. Devolve quantos itens falharam — nunca silenciar,
# foi o silencio que escondeu estes bugs em producao.
#   S-1-5-32-544 = Administrators   S-1-5-18 = SYSTEM
#   S-1-5-20 = NETWORK SERVICE      S-1-5-32-545 = Users
function Protect-TreeAcl {
    param(
        [string]$Path,
        [string[]]$Sids,
        [string]$Rights = 'F',
        [switch]$Reset
    )
    $failures = 0
    # @() obrigatorio: com exatamente um filho o Get-ChildItem devolve escalar
    # e o + passa a ser adicao de objetos (op_Addition) em vez de concatenacao
    # de arrays — rebentava em backups\ com um unico dump, por exemplo.
    foreach ($item in (@(Get-ChildItem $Path -Recurse -Force) + (Get-Item -Force $Path))) {
        $inh = if ($item.PSIsContainer) { '(OI)(CI)' } else { '' }
        $perms = foreach ($s in $Sids) { "*${s}:${inh}${Rights}" }
        $icaclsArgs = @()
        if ($Reset) { $icaclsArgs += '/inheritance:r' }
        $icaclsArgs += '/grant'
        $icaclsArgs += $perms
        & icacls.exe $item.FullName @icaclsArgs | Out-Null
        if ($LASTEXITCODE -ne 0) { $failures++ }
    }
    return $failures
}

# Acesso efetivo de leitura — o teste que interessa para upgrades em que os
# instaladores v1.0.23-v1.0.27 deixaram ficheiros com DACL vazia (nem o
# proprietario do processo nem a conta de servico os leem). FileShare.ReadWrite
# e UnauthorizedAccessException-only: um ficheiro aberto por outro processo
# (o proprio setup.log desta transcript) falharia com FileShare.Read apesar de
# a DACL estar sa — sharing violation nao e problema de ACL.
function Test-ItemAccessible([IO.FileSystemInfo]$item) {
    try {
        if ($item.PSIsContainer) {
            [IO.Directory]::GetFileSystemEntries($item.FullName) | Out-Null
        } else {
            $fs = [IO.File]::Open($item.FullName, 'Open', 'Read', 'ReadWrite')
            $fs.Close()
        }
        return $true
    } catch [UnauthorizedAccessException] {
        return $false
    } catch {
        return $true
    }
}

# ── Uninstall / Stop ────────────────────────────────────────────────────────
Stop-OurServices
if ($Stop) { Stop-Transcript | Out-Null; exit 0 }

if ($Uninstall) {
    Remove-OurServices
    Remove-NetFirewallRule -DisplayName "OficinaOS" -ErrorAction SilentlyContinue
    Remove-NetFirewallRule -DisplayName "OficinaOS HTTPS LAN" -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName "OficinaOS Backup" -Confirm:$false `
        -ErrorAction SilentlyContinue
    Write-Output "Servicos e regras removidos. Dados ficam em $dataRoot"
    Stop-Transcript | Out-Null
    exit 0
}

# ── Install ──────────────────────────────────────────────────────────────────
Remove-OurServices  # reinstalacao limpa — os dados em $dataRoot ficam

foreach ($d in @($dataRoot, "$dataRoot\uploads", "$dataRoot\backups", $logDir)) {
    New-Item -ItemType Directory -Force $d | Out-Null
}

function New-Secret([int]$len = 48) {
    $chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_'
    # CSPRNG compatível com PowerShell 5.1 e 7+ (GetInt32 só existe no .NET Core)
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $bytes = [byte[]]::new($len)
    $rng.GetBytes($bytes)
    $rng.Dispose()
    # $chars tem 64 símbolos — 256 % 64 = 0, módulo sem viés
    -join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] })
}

# app\.env — criado vazio e protegido ANTES de receber qualquer segredo:
# o ficheiro herdava a DACL do Program Files (leitura a Users) até ao icacls
# tardio, e WriteAllText num ficheiro existente preserva a DACL. Versões
# antigas sem ACL restrita ficam protegidas aqui, antes dos writes abaixo.
# Vazio conta como inexistente: se uma tentativa anterior abortou depois de
# criar o ficheiro vazio (ex.: falha de ACL), o retry tem de regenerar os
# segredos em vez de preservar um ficheiro sem conteudo nenhum.
$envExisted = (Test-Path $envPath) -and ((Get-Item $envPath).Length -gt 0)
if (-not (Test-Path $envPath)) {
    New-Item -ItemType File -Path $envPath | Out-Null
}
# SIDs porque os nomes sao localizados (Administradores em pt-PT) e nao
# resolvem no icacls fora de en-US — era por isso que este icacls nunca
# tinha aplicado nada em producao.
$envAllowedSids = @('S-1-5-32-544', 'S-1-5-18', 'S-1-5-20')
& icacls.exe $envPath /inheritance:r /grant "*S-1-5-32-544:F" "*S-1-5-18:F" `
    "*S-1-5-20:F" | Out-Null
if ($LASTEXITCODE -ne 0) {
    Write-Error "Falha ao proteger app\.env antes de escrever segredos — instalacao abortada por seguranca"
}
# Verificar a ACL aplicada: DACL protegida (sem heranca) e apenas os
# principais esperados. Sem esta verificacao, uma falha parcial do icacls
# deixava os segredos legiveis a qualquer utilizador local.
$envAcl = Get-Acl $envPath
$envAclOk = $envAcl.AreAccessRulesProtected -and
    ($envAcl.Access.Count -eq $envAllowedSids.Count)
foreach ($ace in $envAcl.Access) {
    $aceSid = $null
    try {
        $aceSid = $ace.IdentityReference.Translate(
            [System.Security.Principal.SecurityIdentifier]).Value
    } catch { }
    if ($envAllowedSids -notcontains $aceSid) { $envAclOk = $false }
}
if (-not $envAclOk) {
    Write-Error "ACL do app\.env nao ficou restrita aos principais esperados — instalacao abortada por seguranca"
}

# segredos gerados uma vez; upgrades preservam o ficheiro
if (-not $envExisted) {
    $pgPass = New-Secret 24
    $ip = (Get-NetIPAddress -AddressFamily IPv4 |
        Where-Object {
            $_.InterfaceAlias -notmatch 'Loopback|vEthernet|WSL|Docker|Hyper-V' -and
            $_.IPAddress -notmatch '^169\.254\.|^127\.'
        } | Select-Object -First 1).IPAddress

    # APP_URL usa o nome mDNS anunciado pela app — estavel mesmo que o IP mude.
    # O IP atual e o hostname ficam como origens extra (fallback sem mDNS).
    $extra = "http://localhost:4000,http://127.0.0.1:4000,http://$($env:COMPUTERNAME):4000"
    if ($ip) { $extra += ",http://${ip}:4000" }

    $envContent = @"
# OficinaOS — gerado pelo instalador. NAO partilhar.
NODE_ENV=production
PORT=4000
HOST=0.0.0.0
LOG_LEVEL=info

DATABASE_URL=postgresql://postgres:${pgPass}@127.0.0.1:5433/oficinaos

APP_URL=http://oficinaos.local:4000
EXTRA_TRUSTED_ORIGINS=$extra
MDNS_HOSTNAME=oficinaos

BETTER_AUTH_SECRET=$(New-Secret)
AI_ENCRYPTION_KEY=$(New-Secret)
COOKIE_SECRET=$(New-Secret)

SETUP_TOKEN=$(New-Secret 40)

UPLOAD_DIR=$dataRoot\uploads
LAN_HTTPS_DIR=$dataRoot\lan-https
TZ=Europe/Lisbon
"@
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($envPath, $envContent, $utf8NoBom)
    Write-Output "app\.env gerado."
}

# Password do postgres — instalacoes pre-v1.0.12 tinham auth=trust e o
# DATABASE_URL sem password: gera-se uma e mete-se no .env (o cluster ainda
# esta em trust neste ponto, por isso o ALTER USER abaixo nao precisa dela).
$pgPass = $null
if (Test-Path $envPath) {
    $m = [regex]::Match([IO.File]::ReadAllText($envPath),
        'postgresql://postgres:([^@\s]+)@')
    if ($m.Success) { $pgPass = $m.Groups[1].Value }
}
if (-not $pgPass) {
    $pgPass = New-Secret 24
    $envText = [IO.File]::ReadAllText($envPath)
    $envText = $envText -replace 'postgresql://postgres@',
        "postgresql://postgres:$pgPass@"
    [IO.File]::WriteAllText($envPath, $envText,
        (New-Object System.Text.UTF8Encoding($false)))
    Write-Output "Password do Postgres gerada e guardada no .env."
}
$env:PGPASSWORD = $pgPass

# Instalacoes antigas tinham SEED_ADMIN_PASSWORD=braindead no .env. O seed ja
# nao cria o admin quando existe algum utilizador, mas a linha sai na mesma.
$envText = [IO.File]::ReadAllText($envPath)
if ($envText -match '(?m)^SEED_ADMIN_PASSWORD=braindead\s*$') {
    $envText = $envText -replace '(?m)^SEED_ADMIN_PASSWORD=braindead\r?\n?', ''
    [IO.File]::WriteAllText($envPath, $envText,
        (New-Object System.Text.UTF8Encoding($false)))
    Write-Output "Removida do .env a palavra-passe inicial antiga."
}

# ACL: data\ (cluster), backups\ (dumps) e lan-https\ (chave TLS) tem
# dados sensiveis — fechar a Administrators/SYSTEM/NETWORK SERVICE (o
# ProgramData da leitura a Users por omissao). uploads\logs\ ficam com
# Users:M para o tray sem admin. Criar lan-https antes da ACL: o modo POSIX
# 0600 escrito pela app nao altera DACLs herdadas no Windows.
$lanHttpsDir = "$dataRoot\lan-https"
New-Item -ItemType Directory -Force -Path $lanHttpsDir | Out-Null
# Reparacao de upgrades quebrados: os instaladores v1.0.23-v1.0.27 deixavam
# todos os FICHEIROS de $dataRoot com DACL efetivamente vazia (icacls
# /inheritance:r + ACEs "(OI)(CI)" escritos em ficheiros pelo /t sao
# inherit-only — nao dao acesso a ninguem, nem ao postgres nem a este
# processo). O icacls abaixo nao consegue escrever DACLs nesses ficheiros e a
# instalacao abortava. Deteta itens ilegiveis APENAS dentro de $dataRoot e
# repara-os como SYSTEM via tarefa agendada: o processo do instalador, mesmo
# elevado, nao consegue /setowner nem /reset em ficheiros cujo dono e outro
# principal (o postgres corre como SYSTEM e cria-os como SYSTEM) —
# verificado: "Access is denied" por item. A conta SYSTEM tem
# SeTakeOwnershipPrivilege e SeRestorePrivilege sempre ativos — e a mesma
# via da reparacao manual documentada no issue #373. takeown.exe e
# obrigatorio: ativa os privilegios internamente e torna o chamador dono —
# o icacls /setowner NAO faz o mesmo ("Access is denied" ate como SYSTEM).
# Depois do takeown, o /reset ja tem WRITE_DAC implicito de dono e repoe a
# heranca do ProgramData; o lockdown a seguir aplica as ACEs corretas.
# Tem de correr ANTES de qualquer icacls e de qualquer arranque da
# base de dados (a migracao trust usa o cluster). Escopo estrito a $dataRoot —
# nunca toca em nada fora da pasta de dados da app.
# A enumeracao e manual e NAO segue reparse points: uma junction plantada em
# uploads\ ou logs\ (pastas Users:M) apontava o probe — e a reparacao —
# para fora da pasta de dados. Os links sao devolvidos em separado.
function Get-DataTree([string]$Root) {
    $items = @(); $links = @()
    $queue = New-Object 'System.Collections.Generic.Queue[string]'
    $queue.Enqueue($Root)
    while ($queue.Count -gt 0) {
        $dir = $queue.Dequeue()
        foreach ($c in @(Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue)) {
            if ($c.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                $links += $c.FullName
            } else {
                $items += $c
                if ($c.PSIsContainer) { $queue.Enqueue($c.FullName) }
            }
        }
    }
    return @{ Items = $items; Links = $links }
}

$inaccessible = @()
$tree = @{ Items = @(); Links = @() }
if (Test-Path $dataRoot) {
    $tree = Get-DataTree $dataRoot
    foreach ($item in $tree.Items) {
        if (-not (Test-ItemAccessible $item)) { $inaccessible += $item.FullName }
    }
}
if ($inaccessible) {
    Write-Output "REPARACAO: $($inaccessible.Count) itens sem acesso em $dataRoot (upgrade de v1.0.23-v1.0.27):"
    foreach ($p in $inaccessible) { Write-Output "  $p" }
    # Junctions/symlinks removidos ANTES do takeown/icacls recursivos — caso
    # contrario a reparacao seguia-os e alterava ACLs fora de $dataRoot. So
    # o link e apagado (o alvo fica intacto); a app nao cria links aqui, e as
    # pastas bricadas nunca foram gravaveis por Users — nada legitimo se perde.
    foreach ($l in $tree.Links) {
        Write-Output "  reparse point removido: $l"
        try {
            if ((Get-Item -LiteralPath $l -Force).PSIsContainer) { [IO.Directory]::Delete($l) }
            else { [IO.File]::Delete($l) }
        } catch { Write-Output "  falha ao remover $l — $_" }
    }
    # O .cmd corre como SYSTEM — nao pode ficar em $logDir (Users:M): um
    # utilizador local substituia-o antes da tarefa correr e executava
    # codigo arbitrario como SYSTEM (CWE-377). O TEMP deste processo elevado
    # so e gravavel por este administrador.
    $repairDir = Join-Path $env:TEMP "oficinaos-acl-repair"
    New-Item -ItemType Directory -Force -LiteralPath $repairDir | Out-Null
    $repairCmd = Join-Path $repairDir "repair-acl.cmd"
    $repairLog = Join-Path $logDir "repair-acl.log"
    $repairDone = Join-Path $repairDir "repair-acl.done"
    Remove-Item -LiteralPath $repairLog, $repairDone -Force -ErrorAction SilentlyContinue
    # O marcador usa %~dp0 (pasta do proprio .cmd): TEMP com caracteres
    # nao-ASCII (ex.: utilizador "Joao") serializava mal o caminho absoluto
    # para o .cmd ASCII e o done nunca aparecia — timeout garantido.
    # A DACL restritiva vai para a RAIZ antes do /reset: os filhos passam a
    # herdar estas ACEs em vez das do ProgramData (que incluem Users:RX) —
    # sem isto havia uma janela em que dumps, a chave TLS e o cluster ficavam
    # legiveis por qualquer utilizador ate ao lockdown abaixo (CWE-732).
    Set-Content -Encoding ASCII -LiteralPath $repairCmd -Value @"
@echo off
(echo y&echo s&echo o&echo j) | takeown /f "$dataRoot" /r /d y > "$repairLog" 2>&1
icacls "$dataRoot" /inheritance:r /grant "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-20:(OI)(CI)F" >> "$repairLog" 2>&1
icacls "$dataRoot" /reset /t /c >> "$repairLog" 2>&1
icacls "$dataRoot" /inheritance:r /grant "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-20:(OI)(CI)F" >> "$repairLog" 2>&1
echo done>"%~dp0repair-acl.done"
"@
    $eap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & schtasks.exe /create /tn 'OficinaOS-ACLRepair' /sc once /st 00:00 `
            /ru SYSTEM /f /tr "`"$repairCmd`"" 2>&1 | Write-Output
        & schtasks.exe /run /tn 'OficinaOS-ACLRepair' 2>&1 | Write-Output
        $deadline = (Get-Date).AddMinutes(10)
        while (-not (Test-Path -LiteralPath $repairDone) -and (Get-Date) -lt $deadline) {
            Start-Sleep -Seconds 2
        }
        if (-not (Test-Path -LiteralPath $repairDone)) {
            # schtasks /delete nao para o processo — /end termina a tarefa.
            # Os filhos que sobreviverem (takeown/icacls) sao identificados
            # pela ARVORE de processos a partir do cmd.exe que corre o nosso
            # .cmd — nunca por nome, para nao matar operacoes de outros admins.
            Write-Output "REPARACAO: prazo de 10 min excedido — processo terminado"
            & schtasks.exe /end /tn 'OficinaOS-ACLRepair' 2>&1 | Out-Null
            $all = @(Get-CimInstance Win32_Process)
            $kill = New-Object 'System.Collections.Generic.HashSet[int]'
            foreach ($p in $all) {
                if ($p.CommandLine -and $p.CommandLine -like '*oficinaos-acl-repair*') {
                    [void]$kill.Add([int]$p.ProcessId)
                }
            }
            $grew = $kill.Count -gt 0
            while ($grew) {
                $grew = $false
                foreach ($p in $all) {
                    if ($kill.Contains([int]$p.ParentProcessId) -and
                        -not $kill.Contains([int]$p.ProcessId)) {
                        [void]$kill.Add([int]$p.ProcessId); $grew = $true
                    }
                }
            }
            foreach ($pid_ in $kill) {
                Stop-Process -Id $pid_ -Force -ErrorAction SilentlyContinue
            }
        }
        & schtasks.exe /delete /tn 'OficinaOS-ACLRepair' /f 2>&1 | Out-Null
    } finally {
        $ErrorActionPreference = $eap
    }
    if (Test-Path -LiteralPath $repairLog) { Get-Content -LiteralPath $repairLog | Write-Output }
    Remove-Item -LiteralPath $repairDir -Recurse -Force -ErrorAction SilentlyContinue
    $stillInaccessible = @()
    foreach ($item in (Get-DataTree $dataRoot).Items) {
        if (-not (Test-ItemAccessible $item)) { $stillInaccessible += $item.FullName }
    }
    if ($stillInaccessible) {
        & icacls.exe $stillInaccessible[0] 2>&1 | Write-Output
        Write-Error "reparacao de ACLs falhou — $($stillInaccessible.Count) itens ainda sem acesso (ex.: $($stillInaccessible[0]))"
    }
    Write-Output "Reparacao concluida — ACLs restritivas aplicadas; o lockdown abaixo ajusta as permissoes finais."
}

# Em upgrades estas pastas ja tem ficheiros (dumps, chave TLS): o padrao
# antigo (/inheritance:r + (OI)(CI) + /t) deixava-os com DACLs ineficazes e
# ilegiveis ate para o servico. Protect-TreeAcl aplica ACEs corretos por
# tipo de objeto e conta as falhas em vez de as silenciar.
$dataAclFails = 0
$dataAclFails += Protect-TreeAcl $dataRoot @('S-1-5-18', 'S-1-5-20')
foreach ($d in @("$dataRoot\backups", $lanHttpsDir)) {
    $dataAclFails += Protect-TreeAcl $d `
        @('S-1-5-32-544', 'S-1-5-18', 'S-1-5-20') -Reset
}
foreach ($d in @("$dataRoot\uploads", $logDir)) {
    $dataAclFails += Protect-TreeAcl $d @('S-1-5-32-545') -Rights 'M'
}
if ($dataAclFails -gt 0) {
    Write-Error "icacls falhou em $dataAclFails itens de $dataRoot — instalacao abortada"
}
# Postgres — initdb so na primeira vez (pasta ASCII, sem acentos).
# scram-sha-256 + --pwfile: sem o trust, nenhum processo local entra no
# Postgres sem a password do .env.
if (-not (Test-Path "$pgData\PG_VERSION")) {
    Write-Output "A inicializar a base de dados (primeira vez)..."
    $pwFile = [IO.Path]::GetTempFileName()
    try {
        [IO.File]::WriteAllText($pwFile, "$pgPass`n",
            (New-Object System.Text.UTF8Encoding($false)))
        $eap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            & "$pgBin\initdb.exe" -D $pgData -U postgres -E UTF8 --locale=C `
                --auth=scram-sha-256 "--pwfile=$pwFile" 2>&1 |
                Out-File (Join-Path $logDir "initdb.log") -Encoding utf8
            $initdbExit = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $eap
        }
    } finally {
        Remove-Item $pwFile -Force -ErrorAction SilentlyContinue
    }
    if ($initdbExit -ne 0 -or -not (Test-Path "$pgData\PG_VERSION")) {
        Write-Error "initdb falhou (exit $initdbExit) — ver $logDir\initdb.log"
    }
    Add-Content "$pgData\postgresql.conf" "`nlisten_addresses = '127.0.0.1'`nport = 5433"
}

& "$pgBin\pg_ctl.exe" register -N $svcDb -D $pgData -S auto | Out-Null
# O registo nao ativa o servico — so o arranque o faz. O servico NUNCA fica ativo
# antes do lockdown verificado do cluster; a unica excecao e a migracao trust de
# clusters antigos, que precisa do servidor a correr para o ALTER USER — nesse
# caso arranca, migra e PARA antes do lockdown (nesses clusters a exposicao
# pre-existe e e estritamente pior: trust total sem password).

# Clusters pre-v1.0.12 com auth=trust → scram-sha-256. O trust ainda esta
# ativo aqui — o ALTER USER corre sem password antiga. Depois disto todas
# as ligacoes usam $env:PGPASSWORD (definido acima).
$hba = Join-Path $pgData "pg_hba.conf"
if ((Test-Path $hba) -and
    ([IO.File]::ReadAllText($hba) -match '(?m)^[^#\r\n][^\r\n]*\btrust\b')) {
    Write-Output "A migrar autenticacao do Postgres de trust para scram-sha-256..."
    Start-Service -Name $svcDb
    & "$pgBin\psql.exe" -h 127.0.0.1 -p 5433 -U postgres -d postgres -tAc `
        "ALTER USER postgres PASSWORD '$pgPass'"
    if ($LASTEXITCODE -ne 0) {
        Stop-Service $svcDb -Force -ErrorAction SilentlyContinue
        Write-Error "ALTER USER falhou — ver $logDir\setup.log"
    }
    $lines = [IO.File]::ReadAllLines($hba) | ForEach-Object {
        if ($_ -match '^\s*#') { $_ } else { $_ -replace '\btrust\b', 'scram-sha-256' }
    }
    [IO.File]::WriteAllLines($hba, $lines)
    & "$pgBin\pg_ctl.exe" -D $pgData reload | Out-Null
    # Migracao concluida — o servico PARA aqui e so volta a arrancar depois do
    # lockdown verificado: nunca fica ativo com o cluster por proteger.
    Stop-Service $svcDb -Force -ErrorAction SilentlyContinue
}

# Lockdown do cluster aqui, no fim de tudo o que mexe em ficheiros do pgData.
# Nunca antes do initdb: o initdb/postgres larga o grupo Administrators do
# token no arranque (design do PostgreSQL no Windows) e nao entra numa pasta
# pre-criada fechada a administradores — era o "could not access directory:
# Permission denied". E nunca antes dos writes do proprio script (postgresql
# .conf, pg_hba, reload): na VM de CI o Add-Content morreu com Access denied
# depois do lockdown, apesar do grant a Administrators. Como no Windows o
# initdb nao revoga permissoes, fecha-se aqui — o servico corre como SYSTEM
# ou NETWORK SERVICE e ambos ficam com acesso total.
# Nota: (OI)(CI) sao flags de propagacao de diretorio — aplicadas a ficheiros
# pelo /t geram ACEs ineficazes (DACL vazia) e o postgres deixa de ler os seus
# proprios ficheiros ("server closed the connection unexpectedly" na primeira
# ligacao TCP). Reproduzido e confirmado localmente: diretorios levam (OI)(CI)F
# para os ficheiros futuros herdarem; ficheiros existentes levam F simples.
$aclFailures = Protect-TreeAcl $pgData `
    @('S-1-5-32-544', 'S-1-5-18', 'S-1-5-20') -Reset
# Lockdown verificado: sem esta contagem, uma falha do icacls passava em
# silencio (foi o que escondeu o bug em producao) e o cluster ficava com a
# leitura herdada a Users. Se falhar, o servico nao fica a correr exposto.
if ($aclFailures -gt 0) {
    Stop-Service $svcDb -Force -ErrorAction SilentlyContinue
    Write-Error "Lockdown do cluster PostgreSQL falhou em $aclFailures itens — a instalacao nao continua com o servico ativo nem os dados expostos. Ver $logDir\setup.log."
}

# Protecao verificada — so agora o servico fica ativo.
Start-Service -Name $svcDb

# base de dados da app — cria so se ainda nao existir
$dbExists = & "$pgBin\psql.exe" -h 127.0.0.1 -p 5433 -U postgres -tAc `
    "SELECT 1 FROM pg_database WHERE datname='oficinaos'" 2>$null
if ($dbExists -notmatch "1") {
    & "$pgBin\createdb.exe" -h 127.0.0.1 -p 5433 -U postgres oficinaos | Out-Null
}

# App — WinSW instala WinSW.NET4.exe + WinSW.NET4.xml do mesmo diretorio
& $winsw install | Out-Null
if ($LASTEXITCODE -eq 0) {
    Remove-Item $legacyWinsw, (Join-Path $root "tools\OficinaOS.xml") `
        -Force -ErrorAction SilentlyContinue
}
# Limpar regras antigas antes de arrancar a app: se houver certificado valido,
# o arranque recria logo "OficinaOS HTTPS LAN" com o escopo dinamico final.
Remove-NetFirewallRule -DisplayName "OficinaOS" -ErrorAction SilentlyContinue
Remove-NetFirewallRule -DisplayName "OficinaOS HTTPS LAN" -ErrorAction SilentlyContinue
# Firewall — o HTTP permanente precisa da regra para tablets/telemoveis da
# loja. A porta 4443 NAO entra aqui: a regra "OficinaOS HTTPS LAN" e criada
# pela app apenas enquanto ha certificado valido carregado, limitada ao
# executavel e a Private+Domain, e removida quando o HTTPS e desligado.
# Este fallback inicial nao usa -Program: o bun aninhado do start:prod pode
# ser uma copia temporaria. A app reconcilia a regra com process.execPath no
# arranque; se essa reconciliacao falhar, o acesso LAN continua limitado a
# Private+Domain. Recriar em cada install/upgrade corrige regras antigas.
New-NetFirewallRule -DisplayName "OficinaOS" -Direction Inbound -Protocol TCP `
    -LocalPort 4000 -Action Allow -Profile Private,Domain | Out-Null

# Com EAP=Stop um Start-Service falhado abortava o script — tarefa
# de backup e seed nunca corriam. O health check abaixo e que decide se a app
# esta realmente no ar; aqui so se regista a falha e segue.
try {
    Start-Service -Name $svcApp
} catch {
    Write-Output "Start-Service $svcApp falhou: $($_.Exception.Message) — o health check decide"
}

# Backup diario as 03:30 como SYSTEM (o equivalente ao sidecar do Docker).
# schtasks /tr partia as aspas no PS 5.1 e a tarefa nunca era criada —
# os cmdlets agendam o mesmo sem parsing de linha de comando.
$backupPs1 = Join-Path $root "tools\backup.ps1"
$backupAction = New-ScheduledTaskAction -Execute "powershell.exe" `
    -Argument "-NoProfile -ExecutionPolicy RemoteSigned -File `"$backupPs1`""
$backupTrigger = New-ScheduledTaskTrigger -Daily -At 03:30
Register-ScheduledTask -TaskName "OficinaOS Backup" -Action $backupAction `
    -Trigger $backupTrigger -User "SYSTEM" -RunLevel Highest -Force | Out-Null

# Esperar a app ficar pronta (migracoes correm no arranque via start:prod)
$ready = $false
for ($i = 0; $i -lt 36; $i++) {
    Start-Sleep -Seconds 5
    try {
        Invoke-WebRequest -Uri "http://localhost:4000/health" -UseBasicParsing `
            -TimeoutSec 3 | Out-Null
        $ready = $true
        break
    } catch { }
}
if (-not $ready) {
    Write-Error "A app nao respondeu em 3 minutos — ver $logDir\setup.log e $logDir\OficinaOS.*.log"
}

# Seed dos dados iniciais (idempotente; ja nao cria nenhum admin — o 1o
# utilizador e criado no ecra "Criar a sua oficina") + nota de primeiro
# acesso no Ambiente de Trabalho
# EAP=Continue localmente: no PS 5.1 o stderr de um nativo redirecionado com
# 2>&1 vira ErrorRecord e, com EAP=Stop, rebenta antes do exit code — o admin
# nunca era criado (o seed escreve progresso em stderr mesmo em sucesso).
$seedRc = 0
Push-Location $appDir
try {
    $eap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $bun run db:seed 2>&1 | Out-Null
        $seedRc = $LASTEXITCODE
    } finally { $ErrorActionPreference = $eap }
} finally { Pop-Location }
if ($seedRc -ne 0) {
    Write-Error "db:seed falhou (exit $seedRc) — ver $logDir\setup.log"
}

$loginTxt = @"
OficinaOS — primeiro acesso
============================
Neste PC          : http://localhost:4000
Noutros aparelhos : http://oficinaos.local:4000

Nao ha utilizador nem palavra-passe pre-definidos. Na primeira vez abra
http://localhost:4000 NESTE PC: a app mostra o ecra "Criar a sua oficina",
onde escolhe o nome da loja, o seu utilizador e a sua palavra-passe.
"@
[System.IO.File]::WriteAllText(
    (Join-Path ([Environment]::GetFolderPath("CommonDesktopDirectory")) "PRIMEIRO-LOGIN.txt"),
    $loginTxt, (New-Object System.Text.UTF8Encoding($false)))

Write-Output "Instalacao concluida — app pronta em http://localhost:4000"
Stop-Transcript | Out-Null
