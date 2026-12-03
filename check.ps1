<#
.SYNOPSIS
  Проверка проекта «Сова»: синтаксис, JSON, BOM, состав пакета; при -Pack — сборка поставки.

.DESCRIPTION
  Запускать из папки проекта. Node ищется в PATH, затем в рантаймах DSH; если не найден,
  JS-проверки пропускаются с предупреждением.

.PARAMETER Pack
  После проверок скопировать рабочие файлы в dist\Сова и сверить хеши копий с исходниками.

.PARAMETER Clean
  Перед сборкой удалить dist\Сова целиком. Нужен, когда в папке остались старые файлы.

.PARAMETER Zip
  Включает -Pack и собирает dist\dsh-pet-owl-<версия>.zip для раздачи.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File check.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File check.ps1 -Pack

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File check.ps1 -Clean -Zip
#>
[CmdletBinding()]
param(
  [switch]$Pack,
  [switch]$Clean,
  [switch]$Zip
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Definition
$errors = New-Object System.Collections.Generic.List[string]
$warnings = New-Object System.Collections.Generic.List[string]

if ($Zip) { $Pack = $true; $Clean = $true }
if ($Clean) { $Pack = $true }

function Find-Node {
  $cmd = Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmd) { return $cmd.Source }
  $runtimes = Join-Path $env:USERPROFILE ".dsh\dsh-runtimes"
  if (Test-Path -LiteralPath $runtimes) {
    $candidate = Get-ChildItem -LiteralPath $runtimes -Directory -ErrorAction SilentlyContinue |
      ForEach-Object { Join-Path $_.FullName "dependencies\node\bin\node.exe" } |
      Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if ($candidate) { return $candidate }
  }
  return $null
}

$node = Find-Node

# --- JS ---
$jsFiles = @(Get-ChildItem -LiteralPath $root -Recurse -File -Filter *.js |
  Where-Object { $_.FullName -notmatch '\\dist\\|\\node_modules\\' })
foreach ($file in $jsFiles) {
  if (-not $node) { break }
  & $node --check $file.FullName 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) { $errors.Add("$($file.Name): синтаксическая ошибка JS") }
}
if (-not $node) { $warnings.Add("node не найден: JS не проверялся") }

# --- inline-скрипты страниц ---
if ($node) {
  foreach ($name in @("index.html", "settings.html", "menu.html")) {
    $path = Join-Path $root "overlay\$name"
    if (-not (Test-Path -LiteralPath $path)) { continue }
    $html = Get-Content -LiteralPath $path -Raw -Encoding UTF8
    $match = [regex]::Match($html, '(?s)<script>(.*?)</script>')
    if (-not $match.Success) { continue }
    $tmp = Join-Path $env:TEMP ("owl-" + $name + ".js")
    [System.IO.File]::WriteAllText($tmp, $match.Groups[1].Value, (New-Object System.Text.UTF8Encoding($false)))
    & $node --check $tmp 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { $errors.Add("${name}: синтаксическая ошибка во встроенном скрипте") }
    Remove-Item -LiteralPath $tmp -Force
  }
}

# --- .ps1 ---
foreach ($file in @(Get-ChildItem -LiteralPath $root -Recurse -File -Filter *.ps1 |
  Where-Object { $_.FullName -notmatch '\\dist\\' })) {
  $parseErrors = $null
  [System.Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$null, [ref]$parseErrors) | Out-Null
  if ($parseErrors.Count -gt 0) { $errors.Add("$($file.Name): ошибок разбора $($parseErrors.Count)") }
  $bytes = [System.IO.File]::ReadAllBytes($file.FullName)
  $nonAscii = @($bytes | Where-Object { $_ -gt 127 }).Count -gt 0
  $bom = $bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF
  if ($nonAscii -and -not $bom) { $warnings.Add("$($file.Name): кириллица без BOM, PowerShell 5.1 прочитает как ANSI") }
}

# --- JSON ---
$manifest = $null
foreach ($file in @(Get-ChildItem -LiteralPath $root -Recurse -File -Filter *.json |
  Where-Object { $_.FullName -notmatch '\\dist\\|\\node_modules\\' })) {
  try {
    $parsed = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($file.Name -eq 'package.json' -and $file.DirectoryName -eq $root) { $manifest = $parsed }
  } catch { $errors.Add("$($file.Name): некорректный JSON") }
}

# --- состав npm-пакета ---
if ($manifest) {
  $required = @('index.js', 'cordis.patch.yml', 'overlay', 'locale', 'i18n', 'docs/DETAIL.md', 'icon.svg',
    'README.md', 'README.en.md', 'owl.ps1', 'demo.ps1', 'setup-electron.ps1', 'assets/screens')
  $listed = @($manifest.files)
  foreach ($entry in $required) {
    if ($listed -notcontains $entry) { $errors.Add("package.json files: нет $entry") }
  }
  if ($listed -contains 'docs') { $errors.Add('package.json files: docs целиком — внутренние документы уедут в пакет') }
  foreach ($entry in $listed) {
    $path = Join-Path $root $entry
    if (-not (Test-Path -LiteralPath $path)) { $warnings.Add("package.json files: $entry не существует") }
  }
  if (-not $manifest.os -or @($manifest.os) -notcontains 'win32') { $warnings.Add('package.json: не указан os=win32, плагин работает только на Windows') }
}

# --- отладочные маршруты и снимки не должны уезжать включёнными ---
$bridgePath = Join-Path $root 'overlay\main.js'
if (Test-Path -LiteralPath $bridgePath) {
  $bridge = Get-Content -LiteralPath $bridgePath -Raw -Encoding UTF8
  if ($bridge -notmatch "!DEBUG\s*&&\s*req\.url\.startsWith\('/debug/'\)") {
    $errors.Add('overlay/main.js: /debug/* не закрыт флагом OWL_DEBUG')
  }
}
$hostPath = Join-Path $root 'index.js'
if (Test-Path -LiteralPath $hostPath) {
  $hostCode = Get-Content -LiteralPath $hostPath -Raw -Encoding UTF8
  if ($hostCode -notmatch "(?s)if \(cfg\.debug\) env\.OWL_SHOT") {
    $errors.Add('index.js: OWL_SHOT выставляется без проверки cfg.debug')
  }
}

Write-Host "node   : $(if ($node) { $node } else { 'не найден' })"
Write-Host "проверок: $($jsFiles.Count) JS, $((Get-ChildItem -LiteralPath $root -Recurse -File -Filter *.ps1).Count) PS1"

if ($errors.Count -gt 0) {
  Write-Host "ошибки ($($errors.Count)):"
  $errors | ForEach-Object { Write-Host "  - $_" }
  exit 1
}
if ($warnings.Count -gt 0) {
  Write-Host "предупреждения ($($warnings.Count)):"
  $warnings | ForEach-Object { Write-Host "  - $_" }
}

# --- сборка поставки ---
if ($Pack) {
  $dist = Join-Path $root "dist\Сова"
  if ($Clean -and (Test-Path -LiteralPath $dist)) {
    # Документация (PDF/DOCX) собирается вручную и живёт только здесь — не удаляем её.
    Get-ChildItem -LiteralPath $dist -Force | Where-Object { $_.Name -ne 'Документация' } |
      Remove-Item -Recurse -Force
  }
  foreach ($dir in @("overlay", "locale", "i18n", "docs", "assets\screens")) {
    New-Item -ItemType Directory -Path (Join-Path $dist $dir) -Force | Out-Null
  }
  $pairs = @()
  foreach ($name in @("package.json", "cordis.patch.yml", "index.js", "icon.svg", "README.md", "README.en.md",
      "CHANGELOG.md", "ЧИТАЙ.txt", "demo.ps1", "owl.ps1", "setup-electron.ps1")) {
    $source = Join-Path $root $name
    if (Test-Path -LiteralPath $source) { Copy-Item $source $dist -Force; $pairs += , @($source, (Join-Path $dist $name)) }
  }
  foreach ($name in @("main.js", "preload.js", "index.html", "settings.html", "menu.html", "focus-dsh.ps1", "package.json")) {
    $source = Join-Path $root "overlay\$name"
    Copy-Item $source (Join-Path $dist "overlay") -Force
    $pairs += , @($source, (Join-Path $dist "overlay\$name"))
  }
  Copy-Item (Join-Path $root "locale\*.json") (Join-Path $dist "locale") -Force
  foreach ($dictionary in @(Get-ChildItem -LiteralPath (Join-Path $root "i18n") -Filter *.json -File)) {
    Copy-Item $dictionary.FullName (Join-Path $dist "i18n") -Force
    $pairs += , @($dictionary.FullName, (Join-Path $dist ("i18n\" + $dictionary.Name)))
  }
  Copy-Item (Join-Path $root "docs\DETAIL.md") (Join-Path $dist "docs") -Force
  foreach ($image in @(Get-ChildItem -LiteralPath (Join-Path $root "assets\screens") -Filter *.png -File)) {
    Copy-Item $image.FullName (Join-Path $dist "assets\screens") -Force
    $pairs += , @($image.FullName, (Join-Path $dist ("assets\screens\" + $image.Name)))
  }

  $mismatch = @()
  foreach ($pair in $pairs) {
    $a = (Get-FileHash -LiteralPath $pair[0] -Algorithm SHA256).Hash
    $b = (Get-FileHash -LiteralPath $pair[1] -Algorithm SHA256).Hash
    if ($a -ne $b) { $mismatch += (Split-Path $pair[1] -Leaf) }
  }
  Write-Host "поставка: $dist"
  if ($mismatch.Count -gt 0) {
    Write-Host "расхождения: $($mismatch -join ', ')"
    exit 1
  }
  Write-Host "OK: копии совпадают с исходниками"

  if ($Zip -and $manifest) {
    $version = $manifest.version
    $zipPath = Join-Path $root ("dist\dsh-pet-owl-" + $version + ".zip")
    if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
    # Чистая сборка без устаревшей PDF-документации: в архиве только то, что нужно другу.
    $stage = Join-Path $env:TEMP ("owl-release-" + [guid]::NewGuid().ToString('N'))
    # Имя папки и архива — ASCII: кириллица теряется при передаче пути в gh/git на Windows.
    $release = Join-Path $stage 'dsh-pet-owl'
    New-Item -ItemType Directory -Path $release -Force | Out-Null
    Copy-Item -Path (Join-Path $dist '*') -Destination $release -Recurse -Force
    Remove-Item -LiteralPath (Join-Path $release 'Документация') -Recurse -Force -ErrorAction SilentlyContinue
    Compress-Archive -Path $release -DestinationPath $zipPath -Force
    Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "архив: $zipPath"
  }
}

Write-Host "OK: ошибок нет"
exit 0
