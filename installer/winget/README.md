# Manifesto winget do OficinaOS

`v1.0.27/` é um manifesto multi-ficheiro pronto para revisão humana, com o URL
público da release e o SHA256 real de `OficinaOS-Setup.exe`. Foi validado
localmente com:

```powershell
winget validate --manifest installer\winget\v1.0.27
```

Nenhum PR foi aberto no `microsoft/winget-pkgs`. Essa submissão fica para o
dono, depois de aprovar este manifesto e a release correspondente.

## Gerar o manifesto de uma versão nova

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:ea0b1f9563a295c4468afd46a8880a49fade81caa74a0cb807d72d840ac604d1 -->

O workflow de release gera automaticamente o manifesto da versão em
`dist\winget` e guarda-o como artifact `winget-manifest-<tag>` do job
`setup`. Também pode ser gerado à mão numa máquina Windows.

No Windows PowerShell, a política predefinida `Restricted` nos computadores
cliente impede a execução do script nos dois exemplos abaixo. Depois de confirmar
que o script vem de uma fonte de confiança, abra o PowerShell na raiz do
repositório e execute:

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy RemoteSigned
```

A alteração aplica-se só a esta sessão e não substitui uma política de grupo.
Se o Windows tiver marcado o script como descarregado da Internet, confirme a
origem e reveja o conteúdo antes de o desbloquear com
`Unblock-File -LiteralPath .\installer\New-WingetManifest.ps1`.
Execute um dos exemplos abaixo na mesma sessão.

<!-- /coderabbit-ai-generated:v1 -->

```powershell
.\installer\New-WingetManifest.ps1 -Version vX.Y.Z `
  -InstallerPath dist\OficinaOS-Setup.exe -OutputDir dist\winget
winget validate --manifest dist\winget
```

Sem o instalador local, mas com o SHA256 publicado na release:

```powershell
.\installer\New-WingetManifest.ps1 -Version vX.Y.Z `
  -InstallerSha256 <sha256-da-release> -OutputDir dist\winget
```

## Como submeter (manual, só depois de aprovado)

1. Validar o manifesto com `winget validate` e, idealmente, testar a
   instalação/desinstalação num Windows Sandbox com o script oficial
   `Tools\SandboxTest.ps1` do `winget-pkgs`.
2. Fazer fork de `microsoft/winget-pkgs` e criar um branch só para esta
   submissão.
3. Copiar os cinco ficheiros YAML para:
   `manifests\o\OficinaOS\OficinaOS\X.Y.Z\` — o primeiro `OficinaOS` é o
   publisher, o segundo o package, e `X.Y.Z` é a versão **sem** `v`.
4. Abrir um PR no `microsoft/winget-pkgs` com apenas esta versão/pacote.

## Instalador sem assinatura

A documentação atual do winget não exige assinatura Authenticode como requisito
formal de submissão. Exige, entre outros pontos, URL direto do editor,
instalação/remoção corretas, modo não interativo e pacote livre de malware. A
validação automática corre análise de segurança e testes de instalação; um
falso positivo pode atrasar ou bloquear a revisão mesmo num instalador legítimo.
Instalar via winget evita o fluxo de download do browser, mas não é uma garantia
de ausência de aviso do Windows — a reputação SmartScreen continua a depender da
assinatura e do histórico do ficheiro.
