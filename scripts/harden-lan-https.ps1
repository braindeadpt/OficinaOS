# harden-lan-https.ps1 — fecha a ACL do diretorio das chaves TLS no Windows.
# chmod 0600 nao altera DACLs herdadas em Windows; sem este passo uma instalacao
# portatil extraida num diretorio legivel por outros utilizadores expunha a chave.
param(
    [Parameter(Mandatory = $true)]
    [string]$Path
)
$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $Path -PathType Container)) {
    throw "Diretorio lan-https nao existe: $Path"
}

# SIDs em vez de nomes localizados: utilizador atual, SYSTEM e Administrators.
# No modo portatil o utilizador atual precisa de ler a chave; em modo servico
# a app corre como SYSTEM. Contas genericas de servico ficam fora da chave.
$principals = @(
    [System.Security.Principal.WindowsIdentity]::GetCurrent().User,
    [System.Security.Principal.SecurityIdentifier]"S-1-5-18",
    [System.Security.Principal.SecurityIdentifier]"S-1-5-32-544"
)

function Set-LanHttpsAcl([string]$Target, [string]$Inheritance) {
    # icacls e idempotente tambem sem elevacao; Set-Acl voltava a exigir
    # SeSecurityPrivilege quando reaplicado sobre uma DACL ja protegida.
    $arguments = @($Target, "/inheritance:r", "/grant:r")
    foreach ($principal in $principals) {
        $arguments += "*$($principal.Value):$($Inheritance)F"
    }
    & icacls.exe @arguments | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "icacls falhou ao proteger: $Target"
    }
}

function Protect-LanHttpsDirectory([string]$Target) {
    # ACL exata: protegida de heranca e sem copiar ACEs antigos. Sem inherit-only,
    # estes ACEs valem para o proprio diretorio e propagam-se a novos ficheiros.
    Set-LanHttpsAcl $Target "(OI)(CI)"
}

function Protect-LanHttpsFile([string]$Target) {
    # Ficheiros existentes precisam de ACEs diretos: as flags OI/CI do diretorio
    # protegem ficheiros futuros, mas nao substituem uma DACL permissiva ja gravada.
    Set-LanHttpsAcl $Target ""
}

Protect-LanHttpsDirectory $Path
Get-ChildItem -LiteralPath $Path -Recurse -Force | ForEach-Object {
    if ($_.PSIsContainer) {
        Protect-LanHttpsDirectory $_.FullName
    } else {
        Protect-LanHttpsFile $_.FullName
    }
}
