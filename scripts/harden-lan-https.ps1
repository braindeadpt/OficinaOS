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

$allowedSids = $principals | ForEach-Object { $_.Value }

function Invoke-LanHttpsIcacls([string]$Target, [string[]]$Options) {
    & icacls.exe $Target @Options | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "icacls falhou ao proteger: $Target"
    }
}

function Set-LanHttpsAcl([string]$Target, [string]$Inheritance) {
    # icacls e idempotente tambem sem elevacao; Set-Acl voltava a exigir
    # SeSecurityPrivilege quando reaplicado sobre uma DACL ja protegida.
    $arguments = @("/inheritance:r", "/grant:r")
    foreach ($sid in $allowedSids) {
        $arguments += "*${sid}:$($Inheritance)F"
    }
    Invoke-LanHttpsIcacls $Target $arguments

    # /grant:r so substitui ACEs de concessao dos SIDs indicados.
    # Retira ACEs explicitos antigos, incluindo negacoes aos SIDs permitidos.
    $acl = Get-Acl -LiteralPath $Target
    $rules = $acl.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier])
    $groups = $rules | Group-Object { $_.IdentityReference.Value }
    # Dois passes para nunca alargar o acesso em estados intermedios: primeiro
    # caem todos os grants fora da lista permitida (operacao apenas restritiva)
    # e so depois os denies — nessa altura um deny removido ja nao pode expor
    # um grant alheio, porque nenhum grant fora da lista sobreviveu ao primeiro passe.
    foreach ($group in $groups) {
        if ($group.Name -notin $allowedSids) {
            Invoke-LanHttpsIcacls $Target @("/remove:g", "*$($group.Name)")
        }
    }
    foreach ($group in $groups) {
        if ($group.Group.AccessControlType -contains [System.Security.AccessControl.AccessControlType]::Deny) {
            Invoke-LanHttpsIcacls $Target @("/remove:d", "*$($group.Name)")
        }
    }

    Assert-LanHttpsAclExact $Target
}

# Verificacao final exata: a DACL tem de ficar apenas com ACEs de concessao
# da lista permitida. Um principal fora da lista com escrita na DACL podia
# reintroduzir um grant depois do snapshot de limpeza; se sobrar qualquer
# ACE explicito ou herdado fora da lista — ou qualquer negacao — o hardening
# falha em vez de reportar uma protecao que nao existe.
function Assert-LanHttpsAclExact([string]$Target) {
    $acl = Get-Acl -LiteralPath $Target
    $rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
    foreach ($rule in $rules) {
        $sid = $rule.IdentityReference.Value
        if ($sid -notin $allowedSids) {
            throw "ACL de $Target contem um principal fora da lista permitida: $sid"
        }
        if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) {
            throw "ACL de $Target contem uma negacao residual para $sid"
        }
    }
    if ($acl.AreAccessRulesProtected -ne $true) {
        throw "ACL de $Target nao ficou protegida de heranca"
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

# Cada item e tratado de forma independente: uma assercao falhada no
# diretorio nao pode deixar uma chave existente com uma DACL permissiva por
# limpar — o merge base continuava e removia esse grant. As falhas sao
# agregadas e o hardening falha no fim com todas elas.
$aclErrors = @()
try {
    Protect-LanHttpsDirectory $Path
} catch {
    $aclErrors += $_.Exception.Message
}
Get-ChildItem -LiteralPath $Path -Recurse -Force | ForEach-Object {
    try {
        if ($_.PSIsContainer) {
            Protect-LanHttpsDirectory $_.FullName
        } else {
            Protect-LanHttpsFile $_.FullName
        }
    } catch {
        $aclErrors += $_.Exception.Message
    }
}
if ($aclErrors.Count -gt 0) {
    throw ("hardening ACL falhou em {0} itens: {1}" -f $aclErrors.Count, ($aclErrors -join "; "))
}
