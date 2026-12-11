# virustotal-scan.ps1 — verificação VirusTotal da release Windows.
# Nunca bloqueia a pipeline: escreve avisos e um resumo no job; a decisão é do dono.
param(
    [string]$InstallerPath = "dist\OficinaOS-Setup.exe",
    [string]$StageDir = "installer\stage",
    [int]$AnalysisTimeoutMinutes = 8,
    [int]$RequestSpacingSeconds = 16
)

$ErrorActionPreference = "Continue"
$apiKey = $env:VIRUSTOTAL_API_KEY
$summaryPath = $env:GITHUB_STEP_SUMMARY
$script:stopScan = $false

function Add-SummaryLine([string]$line) {
    if ($summaryPath) { Add-Content -Path $summaryPath -Value $line -Encoding utf8 }
}

if ([string]::IsNullOrWhiteSpace($apiKey)) {
    Write-Host "::warning::VIRUSTOTAL_API_KEY não está definido — verificação VirusTotal saltada."
    Add-SummaryLine "## VirusTotal"
    Add-SummaryLine ""
    Add-SummaryLine "Verificação saltada: o segredo ``VIRUSTOTAL_API_KEY`` não está definido no repositório."
    exit 0
}

Add-Type -AssemblyName System.Net.Http -ErrorAction SilentlyContinue
$client = [System.Net.Http.HttpClient]::new()
$client.Timeout = [TimeSpan]::FromMinutes(15)
$client.DefaultRequestHeaders.TryAddWithoutValidation("x-apikey", $apiKey) | Out-Null
$client.DefaultRequestHeaders.TryAddWithoutValidation("accept", "application/json") | Out-Null

$script:lastRequestAt = [DateTime]::MinValue

function Wait-VirusTotalTurn {
    param([int]$SpacingSeconds)
    if ($script:lastRequestAt -gt [DateTime]::MinValue) {
        $next = $script:lastRequestAt.AddSeconds($SpacingSeconds)
        $waitMs = [Math]::Ceiling(($next - (Get-Date)).TotalMilliseconds)
        if ($waitMs -gt 0) { Start-Sleep -Milliseconds $waitMs }
    }
    $script:lastRequestAt = Get-Date
}

function Invoke-VtGet {
    param([string]$Uri)
    Wait-VirusTotalTurn -SpacingSeconds $RequestSpacingSeconds
    $response = $null
    try {
        $response = $client.GetAsync($Uri).GetAwaiter().GetResult()
        $body = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        return @{ StatusCode = [int]$response.StatusCode; Body = $body; Error = $null }
    } catch {
        return @{ StatusCode = 0; Body = ""; Error = $_.Exception.Message }
    } finally {
        if ($response) { $response.Dispose() }
    }
}

function Invoke-VtUpload {
    # Upload via curl.exe (in-box no Windows 10+ e nos runners): streaming real
    # do disco, multipart no formato exato que o handler App Engine da VT espera
    # e Content-Length correto. O HttpClient do .NET Framework serializa o
    # multipart de forma incompatível com o endpoint de ficheiros grandes —
    # era a causa do HTTP 400 no envio do instalador (~296 MB).
    param([string]$Uri, [string]$Path, [int]$TimeoutMinutes = 20)
    Wait-VirusTotalTurn -SpacingSeconds $RequestSpacingSeconds
    $outFile = Join-Path $env:TEMP ("vt-upload-" + [Guid]::NewGuid().ToString("N") + ".json")
    try {
        $vtResolvedPath = (Resolve-Path $Path).Path
        # Um único argumento PowerShell expansível — concatenar dentro do array
        # seria repartido pela precedência da vírgula em argumentos separados.
        $vtFormArg = "file=@`"$vtResolvedPath`""
        $curlArgs = @(
            "-sS", "--fail-with-body",
            "--max-time", ([string]($TimeoutMinutes * 60)),
            "-o", $outFile,
            "-w", "%{http_code}",
            "--header", "x-apikey: $apiKey",
            "--header", "accept: application/json",
            "--form", $vtFormArg,
            $Uri
        )
        $errFile = $outFile + ".err"
        $code = & curl.exe @curlArgs 2>$errFile
        $curlExit = $LASTEXITCODE
        $body = ""
        if (Test-Path $outFile) { $body = [System.IO.File]::ReadAllText($outFile) }
        $errText = ""
        if (Test-Path $errFile) { $errText = ([System.IO.File]::ReadAllText($errFile) -replace "`r?`n", " ").Trim() }
        $statusCode = 0
        [void][int]::TryParse([string]$code, [ref]$statusCode)
        # Erros de transporte (DNS/TLS/ligacao) nao produzem HTTP code — o stderr
        # do curl é a única causa disponível e tem de chegar ao resumo da release.
        $transportError = $null
        if ($curlExit -ne 0 -and $statusCode -eq 0 -and $errText) {
            if ($errText.Length -gt 200) { $errText = $errText.Substring(0, 200) }
            $transportError = "curl exit $curlExit - $errText"
        }
        return @{ StatusCode = $statusCode; Body = $body; Error = $transportError }
    } catch {
        return @{ StatusCode = 0; Body = ""; Error = $_.Exception.Message }
    } finally {
        Remove-Item $outFile -Force -ErrorAction SilentlyContinue
        if ($errFile) { Remove-Item $errFile -Force -ErrorAction SilentlyContinue }
    }
}

function ConvertFrom-VtJson {
    param([string]$Body)
    try { return ($Body | ConvertFrom-Json) } catch { return $null }
}

function Get-DetectionInfo {
    param($Stats, $Results)
    $malicious = 0
    $suspicious = 0
    if ($Stats -ne $null) {
        if ($Stats.PSObject.Properties["malicious"]) { $malicious = [int]$Stats.malicious }
        if ($Stats.PSObject.Properties["suspicious"]) { $suspicious = [int]$Stats.suspicious }
    }

    $engineList = @()
    if ($Results -ne $null) {
        foreach ($prop in $Results.PSObject.Properties) {
            $category = ""
            if ($prop.Value -ne $null -and $prop.Value.PSObject.Properties["category"]) {
                $category = [string]$prop.Value.category
            }
            if ($category -eq "malicious" -or $category -eq "suspicious") {
                $engineList += "$($prop.Name) ($category)"
            }
        }
    }

    return [pscustomobject]@{
        Detections = $malicious + $suspicious
        Malicious = $malicious
        Suspicious = $suspicious
        Engines = ($engineList | Sort-Object)
    }
}

function Wait-VtAnalysis {
    param([string]$AnalysisId, [int]$TimeoutMinutes)
    $deadline = (Get-Date).AddMinutes($TimeoutMinutes)
    while ((Get-Date) -lt $deadline) {
        $resp = Invoke-VtGet "https://www.virustotal.com/api/v3/analyses/$AnalysisId"
        if ($resp.StatusCode -eq 200) {
            $json = ConvertFrom-VtJson $resp.Body
            if ($json -ne $null -and $json.data -ne $null -and $json.data.attributes -ne $null) {
                if ($json.data.attributes.status -eq "completed") {
                    return $json.data.attributes
                }
            }
        }
    }
    return $null
}

function Format-MdCell {
    param([string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) { return "" }
    return ($Text.Replace('|', '\|') -replace "`r?`n", ' ')
}

function Test-VtFile {
    param([string]$Path)

    $display = $Path -replace '/', '\'
    if (-not (Test-Path $Path)) {
        return [pscustomobject]@{
            Path = $display; Sha256 = "—"; SizeMb = "—"; State = "Em falta"
            Detections = -1; Engines = @(); Note = "ficheiro não encontrado"
        }
    }

    $item = Get-Item $Path
    $sha = (Get-FileHash $item.FullName -Algorithm SHA256).Hash.ToLower()
    $sizeMb = [Math]::Round($item.Length / 1MB, 1)
    $result = [pscustomobject]@{
        Path = $display; Sha256 = $sha; SizeMb = "$sizeMb MB"; State = ""
        Detections = -1; Engines = @(); Note = ""
    }

    $lookup = Invoke-VtGet "https://www.virustotal.com/api/v3/files/$sha"
    if ($lookup.StatusCode -eq 200) {
        $json = ConvertFrom-VtJson $lookup.Body
        if ($json -ne $null -and $json.data -ne $null -and $json.data.attributes -ne $null) {
            $attrs = $json.data.attributes
            $d = Get-DetectionInfo $attrs.last_analysis_stats $attrs.last_analysis_results
            $result.State = "Relatório existente"
            $result.Detections = $d.Detections
            $result.Engines = $d.Engines
        } else {
            $result.State = "Erro API"
            $result.Note = "resposta JSON inválida"
        }
        return $result
    }

    if ($lookup.StatusCode -eq 401 -or $lookup.StatusCode -eq 403) {
        $script:stopScan = $true
        $result.State = "Erro API"
        $result.Note = "HTTP $($lookup.StatusCode) — chave inválida ou sem permissão"
        return $result
    }

    if ($lookup.StatusCode -ne 404) {
        $detail = if ($lookup.Error) { $lookup.Error } else { "HTTP $($lookup.StatusCode)" }
        $result.State = "Erro API"
        $result.Note = $detail
        return $result
    }

    if ($item.Length -gt 650MB) {
        $result.State = "Não enviado"
        $result.Note = "maior que o limite de 650 MB da API"
        return $result
    }

    # Cada upload_url é de uso único — em cada tentativa (incluindo retries)
    # pede-se um URL novo. O corpo da resposta é incluído na nota de erro
    # (truncado) porque a VT devolve a causa exata no JSON/texto.
    $large = $item.Length -gt 32MB
    $maxAttempts = 2
    $upload = $null
    $detail = ""
    for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
        $uploadUri = "https://www.virustotal.com/api/v3/files"
        if ($large) {
            $urlResp = Invoke-VtGet "https://www.virustotal.com/api/v3/files/upload_url"
            if ($urlResp.StatusCode -ne 200) {
                $result.State = "Erro API"
                $result.Note = "upload_url: HTTP $($urlResp.StatusCode)"
                return $result
            }
            $urlJson = ConvertFrom-VtJson $urlResp.Body
            if ($urlJson -eq $null -or [string]::IsNullOrWhiteSpace([string]$urlJson.data)) {
                $result.State = "Erro API"
                $result.Note = "upload_url: resposta inválida"
                return $result
            }
            $uploadUri = [string]$urlJson.data
            $parsedUploadUri = $null
            if (-not [Uri]::TryCreate($uploadUri, [UriKind]::Absolute, [ref]$parsedUploadUri) -or
                $parsedUploadUri.Scheme -ne [Uri]::UriSchemeHttps) {
                $result.State = "Erro API"
                $result.Note = "upload_url: esperado um URL HTTPS absoluto"
                return $result
            }
        }

        Write-Host "[VT] a enviar $display ($sizeMb MB) para análise (tentativa $attempt de $maxAttempts)..."
        $upload = Invoke-VtUpload -Uri $uploadUri -Path $item.FullName
        if ($upload.StatusCode -ge 200 -and $upload.StatusCode -lt 300) { break }
        $detail = if ($upload.Error) { $upload.Error } else { "HTTP $($upload.StatusCode)" }
        $bodySnippet = ""
        if (-not [string]::IsNullOrWhiteSpace($upload.Body)) {
            $bodySnippet = $upload.Body -replace "`r?`n", " "
            if ($bodySnippet.Length -gt 240) { $bodySnippet = $bodySnippet.Substring(0, 240) + "…" }
            $detail = "$detail — $bodySnippet"
        }
        Write-Host "[VT] tentativa $attempt falhou: $detail"
        if (-not $large) { break }  # ficheiros pequenos: um 4xx do endpoint /files não melhora com retry
    }
    if ($upload -eq $null -or $upload.StatusCode -lt 200 -or $upload.StatusCode -ge 300) {
        $result.State = "Erro API"
        $result.Note = "upload: $detail"
        return $result
    }

    $uploadJson = ConvertFrom-VtJson $upload.Body
    $analysisId = $null
    if ($uploadJson -ne $null -and $uploadJson.data -ne $null) { $analysisId = [string]$uploadJson.data.id }
    if ([string]::IsNullOrWhiteSpace($analysisId)) {
        $result.State = "Erro API"
        $result.Note = "upload sem analysis id"
        return $result
    }

    $attrs = Wait-VtAnalysis -AnalysisId $analysisId -TimeoutMinutes $AnalysisTimeoutMinutes
    if ($attrs -eq $null) {
        $result.State = "Análise pendente"
        $result.Note = "não terminou dentro de $AnalysisTimeoutMinutes min"
        return $result
    }

    $d = Get-DetectionInfo $attrs.stats $attrs.results
    $result.State = "Analisado após envio"
    $result.Detections = $d.Detections
    $result.Engines = $d.Engines
    return $result
}

$targets = @($InstallerPath)
$targets += @(
    "tools\WinSW.NET4.exe",
    "tools\OficinaOSTray.exe",
    "bun\bun.exe",
    "pgsql\bin\postgres.exe",
    "pgsql\bin\pg_ctl.exe",
    "pgsql\bin\initdb.exe",
    "pgsql\bin\psql.exe",
    "pgsql\bin\createdb.exe",
    "pgsql\bin\pg_dump.exe"
) | ForEach-Object { Join-Path $StageDir $_ }

$seen = @{}
$results = @()
foreach ($target in $targets) {
    $key = $target.ToLowerInvariant()
    if ($seen.ContainsKey($key)) { continue }
    $seen[$key] = $true
    if ($script:stopScan) { break }
    $r = Test-VtFile -Path $target
    $results += $r
    $det = if ($r.Detections -ge 0) { [string]$r.Detections } else { "—" }
    Write-Host "[VT] $($r.Path): $($r.State), deteções=$det $($r.Note)"
    if ($r.Detections -gt 0) {
        Write-Host "::warning::$($r.Path) tem $($r.Detections) deteção(ões) no VirusTotal: $($r.Engines -join ', ')"
    }
}

Add-SummaryLine "## VirusTotal"
Add-SummaryLine ""
Add-SummaryLine "Verificação não bloqueante da release. O limite da chave gratuita é respeitado com espaçamento de $RequestSpacingSeconds s entre pedidos."
Add-SummaryLine ""
Add-SummaryLine "| Ficheiro | SHA256 | Tamanho | Estado | Deteções | Motores | Nota |"
Add-SummaryLine "|---|---|---:|---:|---:|---|---|"
foreach ($r in $results) {
    $engineText = "—"
    if ($r.Engines.Count -gt 0) {
        $first = @($r.Engines | Select-Object -First 10)
        $engineText = ($first -join ", ")
        if ($r.Engines.Count -gt 10) { $engineText += " +$($r.Engines.Count - 10)" }
    }
    $det = if ($r.Detections -ge 0) { [string]$r.Detections } else { "—" }
    $line = "| $(Format-MdCell $r.Path) | $($r.Sha256) | $($r.SizeMb) | $(Format-MdCell $r.State) | $det | $(Format-MdCell $engineText) | $(Format-MdCell $r.Note) |"
    Add-SummaryLine $line
}
if ($script:stopScan) {
    Add-SummaryLine ""
    Add-SummaryLine "A verificação parou mais cedo por erro de autenticação/permissão da API."
}
Write-Host "VirusTotal concluído — verificação não bloqueante."
$client.Dispose()
exit 0
