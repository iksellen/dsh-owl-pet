<#
.SYNOPSIS
  Ставит Electron, который нужен сове для окна поверх всех окон.

.DESCRIPTION
  DSH работает в Node-процессе и не может создать отдельное окно сам: сове нужен
  обычный Electron. Скрипт скачивает закреплённую версию с GitHub Releases,
  сверяет SHA-256 по официальному SHASUMS256.txt и распаковывает в
  $DSH_HOME\electron (по умолчанию %USERPROFILE%\.dsh\electron).

  Повторный запуск ничего не делает, если Electron уже стоит. -Force переустанавливает.

.PARAMETER Version
  Версия Electron. По умолчанию 43.3.0 — та, на которой проверена сова.

.PARAMETER Destination
  Куда распаковать. По умолчанию $DSH_HOME\electron.

.PARAMETER Force
  Переустановить, даже если electron.exe уже есть.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File setup-electron.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File setup-electron.ps1 -Force
#>
[CmdletBinding()]
param(
  [string]$Version = '43.3.0',
  [string]$Destination = '',
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$dshHome = $env:DSH_HOME
if ([string]::IsNullOrWhiteSpace($dshHome)) { $dshHome = Join-Path $env:USERPROFILE '.dsh' }
if ([string]::IsNullOrWhiteSpace($Destination)) { $Destination = Join-Path $dshHome 'electron' }

$electronExe = Join-Path $Destination 'electron.exe'
if ((Test-Path -LiteralPath $electronExe) -and -not $Force) {
  Write-Host ("Electron уже установлен: " + $electronExe)
  Write-Host 'Ничего не делаю. Переустановить: -Force'
  exit 0
}

$zipName = "electron-v$Version-win32-x64.zip"
$baseUrl = "https://github.com/electron/electron/releases/download/v$Version"
$temp = Join-Path ([System.IO.Path]::GetTempPath()) ("owl-electron-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp -Force | Out-Null

try {
  $zipPath = Join-Path $temp $zipName
  $sumsPath = Join-Path $temp 'SHASUMS256.txt'

  Write-Host ("Скачиваю Electron $Version (~110 МБ)...")
  Invoke-WebRequest -Uri ($baseUrl + '/' + $zipName) -OutFile $zipPath -UseBasicParsing
  Invoke-WebRequest -Uri ($baseUrl + '/SHASUMS256.txt') -OutFile $sumsPath -UseBasicParsing

  $expected = $null
  foreach ($line in Get-Content -LiteralPath $sumsPath) {
    if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+)$' -and $matches[2].Trim() -eq $zipName) {
      $expected = $matches[1].ToLower()
      break
    }
  }
  if (-not $expected) { throw ("В SHASUMS256.txt нет " + $zipName) }

  $actual = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLower()
  if ($actual -ne $expected) {
    throw ("Хеш не совпал: ожидался " + $expected + ", получен " + $actual + ". Файл повреждён или подменён — установка остановлена.")
  }
  Write-Host 'SHA-256 совпал.'

  $extract = Join-Path $temp 'electron'
  Expand-Archive -LiteralPath $zipPath -DestinationPath $extract -Force
  New-Item -ItemType Directory -Path $Destination -Force | Out-Null
  Copy-Item -Path (Join-Path $extract '*') -Destination $Destination -Recurse -Force
  Set-Content -LiteralPath (Join-Path $Destination 'version') -Value $Version -Encoding ASCII

  Write-Host ("Electron " + $Version + " установлен: " + $Destination)
  Write-Host 'Перезапустите DSH или переключите плагин dsh-pet-owl выкл/вкл — сова появится.'
} finally {
  Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}
