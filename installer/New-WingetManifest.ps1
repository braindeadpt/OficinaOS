# New-WingetManifest.ps1 — gera o manifesto multi-ficheiro para microsoft/winget-pkgs.
# Em release corre contra o instalador real; localmente pode receber -InstallerSha256
# para regenerar o exemplo documentado sem descarregar o ficheiro.
param(
    [Parameter(Mandatory = $true)][string]$Version,
    [string]$InstallerPath = "dist\OficinaOS-Setup.exe",
    [string]$InstallerSha256 = "",
    [string]$OutputDir = "dist\winget",
    [string]$Repository = "braindeadpt/OficinaOS"
)

$ErrorActionPreference = "Stop"

$v = $Version.TrimStart("v")
if ([string]::IsNullOrWhiteSpace($InstallerSha256)) {
    if (-not (Test-Path $InstallerPath)) {
        throw "Instalador não encontrado em $InstallerPath — passe -InstallerSha256 para gerar sem o ficheiro."
    }
    $InstallerSha256 = (Get-FileHash $InstallerPath -Algorithm SHA256).Hash.ToLower()
} else {
    $InstallerSha256 = $InstallerSha256.ToLower()
}
if ($InstallerSha256 -notmatch '^[0-9a-f]{64}$') {
    throw "InstallerSha256 inválido: $InstallerSha256"
}

$installerUrl = "https://github.com/$Repository/releases/download/v$v/OficinaOS-Setup.exe"
$releaseUrl = "https://github.com/$Repository/releases/tag/v$v"
$licenseUrl = "https://github.com/$Repository/blob/main/LICENSE"
New-Item -ItemType Directory -Force $OutputDir | Out-Null
$outputPath = Resolve-Path -LiteralPath $OutputDir
if ($outputPath.Provider.Name -ne "FileSystem") {
    throw "OutputDir tem de ser uma pasta do sistema de ficheiros."
}
$resolvedOutputDir = $outputPath.ProviderPath

$files = @{}
$files["OficinaOS.OficinaOS.yaml"] = @"
# yaml-language-server: `$schema=https://aka.ms/winget-manifest.version.1.12.0.schema.json

PackageIdentifier: OficinaOS.OficinaOS
PackageVersion: $v
DefaultLocale: en-US
ManifestType: version
ManifestVersion: 1.12.0
"@

$files["OficinaOS.OficinaOS.locale.en-US.yaml"] = @"
# yaml-language-server: `$schema=https://aka.ms/winget-manifest.defaultLocale.1.12.0.schema.json

PackageIdentifier: OficinaOS.OficinaOS
PackageVersion: $v
PackageLocale: en-US
Publisher: OficinaOS
PublisherUrl: https://oficinaos.app
PublisherSupportUrl: https://oficinaos.app/docs/
PackageName: OficinaOS
PackageUrl: https://oficinaos.app
PrivacyUrl: https://oficinaos.app/privacy/
License: MIT
LicenseUrl: $licenseUrl
Copyright: Copyright (c) 2026 OficinaOS contributors
ShortDescription: Repair shop management for phone and computer workshops
Description: OficinaOS is a local-first management system for single-location repair shops. It manages intake, repair jobs, inventory, point of sale, customer communication, backups, and workshop operations from a web app running in the shop.
Moniker: oficinaos
Tags:
- repair-shop
- pos
- inventory
- workshop
ReleaseNotesUrl: $releaseUrl
ManifestType: defaultLocale
ManifestVersion: 1.12.0
"@

$files["OficinaOS.OficinaOS.locale.pt-PT.yaml"] = @"
# yaml-language-server: `$schema=https://aka.ms/winget-manifest.locale.1.12.0.schema.json

PackageIdentifier: OficinaOS.OficinaOS
PackageVersion: $v
PackageLocale: pt-PT
Publisher: OficinaOS
PrivacyUrl: https://oficinaos.app/privacy/
ShortDescription: Gestão de lojas de reparação de telemóveis e computadores
Description: O OficinaOS é um sistema local de gestão para uma loja de reparações. Gere receção, reparações, inventário, ponto de venda, comunicação com clientes, backups e operação da oficina numa aplicação web que corre dentro da loja.
ManifestType: locale
ManifestVersion: 1.12.0
"@

$files["OficinaOS.OficinaOS.locale.es-ES.yaml"] = @"
# yaml-language-server: `$schema=https://aka.ms/winget-manifest.locale.1.12.0.schema.json

PackageIdentifier: OficinaOS.OficinaOS
PackageVersion: $v
PackageLocale: es-ES
Publisher: OficinaOS
PrivacyUrl: https://oficinaos.app/privacy/
ShortDescription: Gestión de talleres de reparación de móviles y ordenadores
Description: OficinaOS es un sistema local de gestión para un taller de reparaciones. Gestiona recepción, reparaciones, inventario, punto de venta, comunicación con clientes, copias de seguridad y operación del taller desde una aplicación web que funciona dentro de la tienda.
ManifestType: locale
ManifestVersion: 1.12.0
"@

$files["OficinaOS.OficinaOS.installer.yaml"] = @"
# yaml-language-server: `$schema=https://aka.ms/winget-manifest.installer.1.12.0.schema.json

PackageIdentifier: OficinaOS.OficinaOS
PackageVersion: $v
InstallerType: inno
InstallModes:
- interactive
- silent
Scope: machine
ElevationRequirement: elevationRequired
InstallerSwitches:
  Silent: "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART"
  SilentWithProgress: "/SILENT /SUPPRESSMSGBOXES /NORESTART"
  Interactive: "/NORESTART"
  Upgrade: "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART"
UpgradeBehavior: install
Installers:
- Architecture: x64
  InstallerUrl: $installerUrl
  InstallerSha256: $InstallerSha256
ManifestType: installer
ManifestVersion: 1.12.0
"@

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
foreach ($name in $files.Keys) {
    $content = $files[$name] -replace "`r`n", "`n"
    [System.IO.File]::WriteAllText((Join-Path $resolvedOutputDir $name), $content + "`n", $utf8NoBom)
}
Write-Host "Manifesto winget escrito em $resolvedOutputDir para v$v (sha256 $InstallerSha256)"
