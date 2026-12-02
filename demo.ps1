<#
.SYNOPSIS
  Показывает сову: отправляет три тестовых письма в уже запущенный оверлей.

.DESCRIPTION
  Если плагин DSH уже поднял оверлей (в $DSH_HOME есть живой pet-owl*.state.json),
  скрипт просто шлёт ему уведомления по HTTP — второй оверлей запускать не нужно:
  он перезапишет state и первое окно останется висеть без управления.

  Если оверлея нет, скрипт поднимает его сам в обычном режиме и ждёт порт.

  Запускать из обычного PowerShell, не из сессии агента: песочница DSH не даёт
  Chromium создать окно.

.PARAMETER Electron
  Путь к обычному Electron. По умолчанию $env:OWL_ELECTRON, затем
  $env:DSH_HOME\electron\electron.exe.

.PARAMETER Only
  Отправить одно письмо: approval | job | job-error | schedule | alarm.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File demo.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File demo.ps1 -Only alarm
#>
[CmdletBinding()]
param(
  [string]$Electron = "",
  [ValidateSet("approval", "job", "job-error", "schedule", "alarm", "")]
  [string]$Only = ""
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Definition
$overlay = Join-Path $here "overlay"

$dshHome = $env:DSH_HOME
if ([string]::IsNullOrWhiteSpace($dshHome)) { $dshHome = Join-Path $env:USERPROFILE ".dsh" }
$stateFile = Join-Path $dshHome "pet-owl.state.json"
$logFile = Join-Path $dshHome "pet-owl.log"

function Read-State {
  $candidates = @()
  if (-not [string]::IsNullOrWhiteSpace($env:DSH_PROFILE)) {
    $candidates += (Join-Path $dshHome ("pet-owl." + $env:DSH_PROFILE + ".state.json"))
  }
  $candidates += $stateFile
  $candidates += @(Get-ChildItem -LiteralPath $dshHome -Filter 'pet-owl*.state.json' -File -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | ForEach-Object { $_.FullName })
  foreach ($path in $candidates) {
    if (-not (Test-Path -LiteralPath $path)) { continue }
    try {
      $state = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($state -and (Test-Health $state)) { return $state }
    } catch { }
  }
  return $null
}

function Test-Health($state) {
  if (-not $state) { return $false }
  try {
    $response = Invoke-WebRequest -Uri ("http://127.0.0.1:" + $state.port + "/health") -UseBasicParsing -TimeoutSec 2
    return ($response.StatusCode -eq 200)
  } catch { return $false }
}

function Send-Owl($state, $payload) {
  $json = $payload | ConvertTo-Json -Compress
  $headers = @{ "x-owl-token" = $state.token }
  Invoke-RestMethod -Method Post -Uri ("http://127.0.0.1:" + $state.port + "/notify") -Headers $headers -ContentType "application/json; charset=utf-8" -Body $json | Out-Null
}

$state = Read-State
if (-not ($state -and (Test-Health $state))) {
  if ([string]::IsNullOrWhiteSpace($Electron)) { $Electron = $env:OWL_ELECTRON }
  if ([string]::IsNullOrWhiteSpace($Electron)) { $Electron = Join-Path $dshHome "electron\electron.exe" }
  if (-not (Test-Path -LiteralPath $Electron)) { throw "Electron not found: $Electron" }

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Electron
  $psi.Arguments = '"' + $overlay + '"'
  $psi.UseShellExecute = $false
  $psi.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE") | Out-Null
  $psi.EnvironmentVariables["OWL_STATE"] = $stateFile
  $psi.EnvironmentVariables["OWL_LOG"] = $logFile
  Write-Host "starting overlay: $Electron"
  [System.Diagnostics.Process]::Start($psi) | Out-Null

  $deadline = (Get-Date).AddSeconds(15)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 250
    $state = Read-State
    if ($state -and (Test-Health $state)) { break }
  }
  if (-not ($state -and (Test-Health $state))) {
    throw "overlay did not start; see $logFile"
  }
}

$messages = @(
  @{ kind = "approval"; title = "Нужно твоё решение"; body = "Жду подтверждения: ``pwsh``"; project = "owl-pet"; sessionName = "Демонстрация"; sessionId = "demo-approval" },
  @{ kind = "job"; title = "Готово"; body = "Агент закончил работу"; project = "owl-pet"; sessionName = "Чтение документов и план проекта"; sessionId = "demo-job" },
  @{ kind = "job-error"; title = "Не получилось"; body = "Ход остановился с ошибкой"; project = "owl-pet"; sessionName = "Сборка поставки"; sessionId = "demo-error" },
  @{ kind = "schedule"; title = "Напоминание"; body = "Стендап через 10 минут"; project = "owl-pet"; sessionName = "Расписание"; sessionId = "demo-schedule" },
  @{ kind = "alarm"; title = "Подъём"; body = "09:00 — пора"; project = "owl-pet"; sessionName = "Будильник"; sessionId = "demo-alarm" }
)

if ($Only) { $messages = $messages | Where-Object { $_.kind -eq $Only } }

Write-Host "overlay on port $($state.port), pid $($state.pid)"
foreach ($message in $messages) {
  Send-Owl $state $message
  Write-Host ("sent: " + $message.kind + " (" + $message.title + ")")
  if ($Only -eq "alarm") { break }
  Start-Sleep -Seconds 9
}

Write-Host ""
Write-Host "Готово. Если окна не видно — посмотрите лог: $logFile"
