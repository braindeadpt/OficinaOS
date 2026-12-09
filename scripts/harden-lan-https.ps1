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

$user = (& whoami.exe).Trim()
if (-not $user) {
    throw "whoami nao devolveu o utilizador atual"
}

# SIDs em vez de nomes localizados: SYSTEM, NETWORK SERVICE e Administrators.
# O utilizador atual entra porque no modo portatil a app corre fora de SYSTEM.
# /reset descarta ACEs explicitos antigos (ex.: Users:R adicionados por
# extracoes/updates); /inheritance:r remove depois os ACEs herdados e /t aplica
# a mesma protecao a chaves ja existentes antes da primeira migracao.
& icacls.exe $Path /reset /t /c | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "icacls /reset falhou para ${Path}: exit $LASTEXITCODE"
}
& icacls.exe $Path /inheritance:r /grant:r `
    "${user}:(OI)(CI)F" `
    "*S-1-5-18:(OI)(CI)F" `
    "*S-1-5-19:(OI)(CI)F" `
    "*S-1-5-32-544:(OI)(CI)F" /t /c | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "icacls falhou para ${Path}: exit $LASTEXITCODE"
}
