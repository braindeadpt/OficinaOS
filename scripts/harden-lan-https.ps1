# harden-lan-https.ps1 — fecha a ACL do diretorio das chaves TLS no Windows.
# chmod 0600 nao altera DACLs herdadas em Windows; sem este passo uma instalacao
# portatil extraida num diretorio legivel por outros utilizadores expunha a chave.
param(
    [Parameter(Mandatory = $true)]
    [string]$Path
)
$ErrorActionPreference = "Stop"

if (-not (Test-Path $Path -PathType Container)) {
    throw "Diretorio lan-https nao existe: $Path"
}

# SIDs em vez de nomes localizados: utilizador atual, SYSTEM, NETWORK SERVICE
# e Administrators. No modo portatil o utilizador atual precisa de ler a chave;
# em modo servico a app corre como SYSTEM.
$principals = @(
    [System.Security.Principal.WindowsIdentity]::GetCurrent().User,
    [System.Security.Principal.SecurityIdentifier]"S-1-5-18",
    [System.Security.Principal.SecurityIdentifier]"S-1-5-19",
    [System.Security.Principal.SecurityIdentifier]"S-1-5-32-544"
)

$inherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor
    [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
$none = [System.Security.AccessControl.PropagationFlags]::None
$noInherit = [System.Security.AccessControl.InheritanceFlags]::None
$allow = [System.Security.AccessControl.AccessControlType]::Allow
$full = [System.Security.AccessControl.FileSystemRights]::FullControl

function New-LanHttpsRule(
    [System.Security.Principal.IdentityReference]$Identity,
    [System.Security.AccessControl.InheritanceFlags]$InheritanceFlags
) {
    return [System.Security.AccessControl.FileSystemAccessRule]::new(
        $Identity, $full, $InheritanceFlags, $none, $allow
    )
}

function Protect-LanHttpsDirectory([string]$Target) {
    # ACL exata: protegida de heranca e sem copiar ACEs antigos. Sem inherit-only,
    # estes ACEs valem para o proprio diretorio e propagam-se a novos ficheiros.
    $acl = [System.Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($principal in $principals) {
        $acl.AddAccessRule((New-LanHttpsRule $principal $inherit))
    }
    Set-Acl -LiteralPath $Target -AclObject $acl
}

function Protect-LanHttpsFile([string]$Target) {
    # Ficheiros existentes precisam de ACEs diretos: as flags OI/CI do diretorio
    # protegem ficheiros futuros, mas nao substituem uma DACL permissiva ja gravada.
    $acl = [System.Security.AccessControl.FileSecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($principal in $principals) {
        $acl.AddAccessRule((New-LanHttpsRule $principal $noInherit))
    }
    Set-Acl -LiteralPath $Target -AclObject $acl
}

Protect-LanHttpsDirectory $Path
Get-ChildItem -LiteralPath $Path -Recurse -Force | ForEach-Object {
    if ($_.PSIsContainer) {
        Protect-LanHttpsDirectory $_.FullName
    } else {
        Protect-LanHttpsFile $_.FullName
    }
}
