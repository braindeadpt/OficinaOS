# lan-https-windows-security.test.ps1 — prova real dos scripts de firewall/ACL.
# Corre com powershell 5.1+; fora do CI o cenario real e ignorado com skip
# explicito quando faltam elevacao ou SeSecurityPrivilege. No CI essa falta e
# erro porque a prova real e obrigatoria.
$ErrorActionPreference = 'Stop'
$firewallScript = Join-Path $PSScriptRoot 'lan-https-firewall.ps1'
$aclScript = Join-Path $PSScriptRoot 'harden-lan-https.ps1'
$failures = [System.Collections.Generic.List[string]]::new()

function Test-Administrator {
  $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = [System.Security.Principal.WindowsPrincipal]$identity
  return $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Test-ProcessPrivilege([string]$name) {
  $whoami = Join-Path $env:SystemRoot 'System32\whoami.exe'
  if (-not (Test-Path -LiteralPath $whoami -PathType Leaf)) {
    return $false
  }
  return [bool](& $whoami /priv 2>$null | Select-String -SimpleMatch $name)
}

function Test-ContinuousIntegration {
  return $env:CI -eq 'true' -or $env:GITHUB_ACTIONS -eq 'true'
}

function Assert([bool]$cond, [string]$name) {
  if ($cond) { Write-Host "  PASS $name" } else {
    Write-Host "  FAIL $name" -ForegroundColor Red
    $script:failures.Add($name)
  }
}

function Invoke-ScriptFile([string]$script, [string[]]$scriptArgs) {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $script @scriptArgs | Out-Null
  return $LASTEXITCODE
}

function SidString($identity) {
  try {
    return $identity.Translate([System.Security.Principal.SecurityIdentifier]).Value
  } catch {
    return [string]$identity
  }
}

$missingRequirements = @()
if (-not (Test-Administrator)) {
  $missingRequirements += 'processo elevado'
}
if (-not (Test-ProcessPrivilege 'SeSecurityPrivilege')) {
  $missingRequirements += 'SeSecurityPrivilege'
}
if ($missingRequirements.Count -gt 0) {
  $missingText = $missingRequirements -join ' e '
  if (Test-ContinuousIntegration) {
    Write-Host ('FAIL firewall/ACL — falta ' + $missingText + '; em CI a prova real é obrigatória e não pode ser ignorada') -ForegroundColor Red
    exit 1
  }
  Write-Host ('SKIP firewall/ACL — falta ' + $missingText + '; fora do CI a prova real corre apenas numa VM elevada')
  exit 0
}

# ---------- Firewall dinamica ----------
Write-Host 'A) firewall 4443 — enable/idempotencia/disable'
$ruleName = 'OficinaOS HTTPS LAN TEST ' + [guid]::NewGuid().ToString('N')
$program = Join-Path $PSHOME 'powershell.exe'
Remove-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
try {
  $rc = Invoke-ScriptFile $firewallScript @('-Enable', '-Port', '4443', '-Program', $program, '-RuleName', $ruleName)
  Assert ($rc -eq 0) "A: enable sai 0 (era $rc)"
  $fw = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
  Assert ($null -ne $fw) 'A: regra existe apos enable'
  if ($fw) {
    $profileValue = [int]$fw.Profile
    Assert (($profileValue -band 1) -ne 0) 'A: perfil Domain incluido'
    Assert (($profileValue -band 2) -ne 0) 'A: perfil Private incluido'
    Assert (($profileValue -band 4) -eq 0) 'A: perfil Public nunca incluido'
    $portFilter = $fw | Get-NetFirewallPortFilter
    Assert ([string]$portFilter.LocalPort -eq '4443') 'A: LocalPort 4443'
    $appFilter = $fw | Get-NetFirewallApplicationFilter
    Assert ([string]::Equals([string]$appFilter.Program, $program, [StringComparison]::OrdinalIgnoreCase)) 'A: limitada ao executavel'
  }

  # Simula uma regra antiga/alterada: o proximo enable recria sem Public.
  Set-NetFirewallRule -DisplayName $ruleName -Profile Any
  $rc = Invoke-ScriptFile $firewallScript @('-Enable', '-Port', '4443', '-Program', $program, '-RuleName', $ruleName)
  Assert ($rc -eq 0) "A: segundo enable idempotente sai 0 (era $rc)"
  $fw = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
  Assert ($null -ne $fw) 'A: regra continua apos segundo enable'
  if ($fw) {
    Assert ((([int]$fw.Profile) -band 4) -eq 0) 'A: enable corrige Public para fora da regra'
  }

  $rc = Invoke-ScriptFile $firewallScript @('-Disable', '-Program', $program, '-RuleName', $ruleName)
  Assert ($rc -eq 0) "A: disable sai 0 (era $rc)"
  Assert ($null -eq (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) 'A: disable remove a regra'

  $rc = Invoke-ScriptFile $firewallScript @('-Disable', '-Program', $program, '-RuleName', $ruleName)
  Assert ($rc -eq 0) "A: disable repetido e idempotente (era $rc)"

  $rc = Invoke-ScriptFile $firewallScript @('-Enable', '-Program', 'C:\caminho\que\nao\existe.exe', '-RuleName', $ruleName)
  Assert ($rc -ne 0) 'A: executavel inexistente falha sem criar regra'
  Assert ($null -eq (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) 'A: falha nao deixa regra parcial'
} finally {
  Remove-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
}

# ---------- ACL da chave no caminho portatil ----------
Write-Host 'B) ACL portatil — remove Users e protege chaves existentes'
$aclRoot = Join-Path $env:TEMP ('oficinaos-acl-test-' + [guid]::NewGuid().ToString('N'))
try {
  New-Item -ItemType Directory -Force $aclRoot | Out-Null
  Set-Content (Join-Path $aclRoot 'manual-key.pem') 'PRIVATE KEY TEST'
  # Permissoes explicitas para Users e Authenticated Users; desligar heranca nao as remove.
  $keyPath = Join-Path $aclRoot 'manual-key.pem'
  & icacls.exe $aclRoot /grant '*S-1-5-32-545:(OI)(CI)R' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Nao foi possivel preparar a ACL do diretorio' }
  # X e um direito avancado do icacls e precisa de parentesis.
  & icacls.exe $keyPath /grant '*S-1-5-32-545:R' '*S-1-5-11:R' /deny '*S-1-5-32-544:(X)' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Nao foi possivel preparar a ACL da chave' }

  $rc = Invoke-ScriptFile $aclScript @('-Path', $aclRoot)
  Assert ($rc -eq 0) "B: harden sai 0 (era $rc)"

  function Assert-KeyAcl([string]$target, [string]$label, [bool]$expectProtected) {
    $acl = Get-Acl -LiteralPath $target
    if ($expectProtected) {
      Assert $acl.AreAccessRulesProtected "${label}: heranca desligada"
    }
    $ids = @($acl.Access | ForEach-Object { SidString $_.IdentityReference })
    Assert (-not ($ids -contains 'S-1-5-32-545')) "${label}: Users sem acesso"
    $currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    Assert ($ids -contains $currentSid) "${label}: utilizador atual com acesso"
    Assert ($ids -contains 'S-1-5-18') "${label}: SYSTEM com acesso"
    Assert ($ids -contains 'S-1-5-32-544') "${label}: Administrators com acesso"
    $unexpectedIds = @($ids | Where-Object { $_ -notin @($currentSid, 'S-1-5-18', 'S-1-5-32-544') })
    Assert ($unexpectedIds.Count -eq 0) "${label}: sem outros SIDs ($unexpectedIds)"
    $denyRules = @($acl.Access | Where-Object { $_.AccessControlType -eq 'Deny' })
    Assert ($denyRules.Count -eq 0) "${label}: sem ACEs de negacao"
  }
  Assert-KeyAcl $aclRoot 'B: diretorio' $true
  Assert-KeyAcl $keyPath 'B: chave existente' $true

  $rc = Invoke-ScriptFile $aclScript @('-Path', $aclRoot)
  Assert ($rc -eq 0) "B: harden repetido e idempotente (era $rc)"

  # Re-injeta uma concessao de escrita de um principal externo como se tivesse
  # sido introduzida depois da primeira protecao: a passagem seguinte tem de a
  # remover e a verificacao final garante a lista exata.
  & icacls.exe $aclRoot /grant '*S-1-5-32-545:(OI)(CI)W' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Nao foi possivel re-injetar a ACL de teste' }
  & icacls.exe $keyPath /grant '*S-1-5-11:W' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Nao foi possivel re-injetar a ACL da chave' }
  $rc = Invoke-ScriptFile $aclScript @('-Path', $aclRoot)
  Assert ($rc -eq 0) "B: harden apos re-injecao sai 0 (era $rc)"
  Assert-KeyAcl $aclRoot 'B: diretorio apos re-injecao' $true
  Assert-KeyAcl $keyPath 'B: chave apos re-injecao' $true

  Write-Output 'C) ACL — caminho com caracteres wildcard'
  $wildcardRoot = Join-Path $env:TEMP ('oficinaos-[shop]-acl-' + [guid]::NewGuid().ToString('N'))
  [System.IO.Directory]::CreateDirectory($wildcardRoot) | Out-Null
  try {
    $rc = Invoke-ScriptFile $aclScript @('-Path', $wildcardRoot)
    Assert ($rc -eq 0) "C: caminho com parentesis retos sai 0 (era $rc)"
    Assert-KeyAcl $wildcardRoot 'C: diretorio wildcard' $true
  } finally {
    Remove-Item -LiteralPath $wildcardRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
} finally {
  Remove-Item $aclRoot -Recurse -Force -ErrorAction SilentlyContinue
}

if ($failures.Count -gt 0) {
  Write-Host "`n$($failures.Count) falha(s): $($failures -join '; ')" -ForegroundColor Red
  exit 1
}
Write-Host "`nTodos os cenarios executaveis passaram"
exit 0
