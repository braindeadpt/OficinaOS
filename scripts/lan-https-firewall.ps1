# lan-https-firewall.ps1 — cria/remove a regra inbound do HTTPS LAN em modo servico.
# A regra existe apenas enquanto a app tem um certificado valido carregado; o
# HTTP permanente usa a regra "OficinaOS" separada e nunca e tocado aqui.
param(
    [switch]$Enable,
    [switch]$Disable,
    [ValidateRange(1, 65535)]
    [int]$Port = 4443,
    [Parameter(Mandatory = $true)]
    [string]$Program,
    [string]$RuleName = "OficinaOS HTTPS LAN"
)
$ErrorActionPreference = "Stop"

if ($Enable.IsPresent -eq $Disable.IsPresent) {
    throw "Usar exatamente um de -Enable ou -Disable."
}

# Recriar em Enable corrige regras antigas/alteradas (perfil Public, programa
# errado, porta errada). Em Disable a remocao e o objetivo final. Ambos sao
# idempotentes porque a app pode repetir a reconciliacao em cada transicao.
Remove-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue

if ($Disable.IsPresent) {
    exit 0
}

if (-not (Test-Path $Program -PathType Leaf)) {
    throw "Executavel do OficinaOS nao encontrado: $Program"
}

# Apenas Private+Domain: uma rede marcada Public nunca recebe o TLS LAN. O
# Program limita a permissao ao binario bundled que realmente abre o socket
# (bun.exe), em vez de qualquer processo local nesta porta.
New-NetFirewallRule -DisplayName $RuleName -Direction Inbound -Protocol TCP `
    -LocalPort $Port -Program $Program -Action Allow `
    -Profile Private,Domain | Out-Null
