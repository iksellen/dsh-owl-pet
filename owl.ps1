<#
.SYNOPSIS
  Управление питомцем «Сова» из PowerShell.

.DESCRIPTION
  Скрипт говорит с запущенным окном совы по локальному мосту: читает порт и токен
  из state-файла в $DSH_HOME и вызывает соответствующий HTTP-метод.
  Плагин DSH при этом не нужен — достаточно, чтобы сова была запущена.

  У каждого профиля DSH свой state-файл: pet-owl.<профиль>.state.json.
  Скрипт берёт профиль из $env:DSH_PROFILE, иначе находит живое окно сам.

.PARAMETER Action
  status   — режим, сторона, настройки, тишина, состояние клавиши
  notify   — показать письмо (нужны -Kind/-Title/-Body)
  history  — раскрыть историю
  mini     — свернуть сову в угол
  expanded — показать последнее письмо
  show     — поднять сову на передний план
  click    — то же, что клик по сове
  menu     — открыть контекстное меню
  settings — открыть окно настроек
  mute     — тишина на -Minutes минут; -Minutes 0 снимает тишину
  quit     — завершить процесс совы
  reset    — удалить файлы совы из $DSH_HOME (нужен -Force или подтверждение)
  stats    — сколько писем и каких типов пришло за сегодня

.PARAMETER Kind
  approval | job | job-error | schedule | alarm. Влияет на цвет конверта, иконку и звук.

.PARAMETER Project
  Имя проекта для строки контекста под текстом письма.

.PARAMETER SessionName
  Имя сессии для строки контекста под текстом письма.

.PARAMETER Minutes
  Длительность тишины в минутах. 0 — снять тишину.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File owl.ps1 status

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File owl.ps1 notify -Kind job -Title "Готово" -Body "Агент закончил работу"

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File owl.ps1 mute -Minutes 90
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [ValidateSet('status', 'notify', 'history', 'mini', 'expanded', 'show', 'click', 'menu', 'settings', 'mute', 'quit', 'reset', 'stats')]
  [string]$Action,

  [ValidateSet('approval', 'job', 'job-error', 'schedule', 'alarm', 'info')]
  [string]$Kind = 'job',

  [string]$Title = '',
  [string]$Body = '',
  [string]$SessionId = '',
  [string]$Project = '',
  [string]$SessionName = '',

  [int]$Minutes = 60,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'

$dshHome = $env:DSH_HOME
if ([string]::IsNullOrWhiteSpace($dshHome)) { $dshHome = Join-Path $env:USERPROFILE '.dsh' }

function Read-StateFile([string]$Path) {
  try { return Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return $null }
}

function Test-Health($state) {
  if (-not $state -or -not $state.port) { return $false }
  try {
    $response = Invoke-WebRequest -Uri ('http://127.0.0.1:' + $state.port + '/health') -UseBasicParsing -TimeoutSec 2
    return ($response.StatusCode -eq 200)
  } catch { return $false }
}

# Один и тот же файл у нескольких профилей: ищем тот, чьё окно действительно живо.
function Find-Overlay {
  $candidates = New-Object System.Collections.Generic.List[string]
  if (-not [string]::IsNullOrWhiteSpace($env:DSH_PROFILE)) {
    $candidates.Add((Join-Path $dshHome ('pet-owl.' + $env:DSH_PROFILE + '.state.json')))
  }
  $candidates.Add((Join-Path $dshHome 'pet-owl.state.json'))
  foreach ($path in $candidates) {
    if (Test-Path -LiteralPath $path) {
      $state = Read-StateFile $path
      if ($state -and (Test-Health $state)) { return [pscustomobject]@{ Path = $path; State = $state } }
    }
  }
  $files = Get-ChildItem -LiteralPath $dshHome -Filter 'pet-owl*.state.json' -File -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending
  foreach ($file in $files) {
    $state = Read-StateFile $file.FullName
    if ($state -and (Test-Health $state)) { return [pscustomobject]@{ Path = $file.FullName; State = $state } }
  }
  return $null
}

# pet-owl.web.state.json -> pet-owl.web-history.json; pet-owl.state.json -> pet-owl-history.json
function Get-HistoryPath([string]$StatePath) {
  $leaf = Split-Path $StatePath -Leaf
  if ($leaf -eq 'pet-owl.state.json') { return (Join-Path $dshHome 'pet-owl-history.json') }
  $middle = $leaf.Substring('pet-owl'.Length, $leaf.Length - 'pet-owl'.Length - '.state.json'.Length)
  return (Join-Path $dshHome ('pet-owl' + $middle + '-history.json'))
}

function Format-HHmm([long]$epochMs) {
  if (-not $epochMs) { return '' }
  return [DateTimeOffset]::FromUnixTimeMilliseconds($epochMs).LocalDateTime.ToString('HH:mm')
}

$overlay = $null
if ($Action -notin @('reset', 'stats')) {
  $overlay = Find-Overlay
  if (-not $overlay) {
    throw ("Сова не запущена: нет живого pet-owl*.state.json в " + $dshHome + ". Запустите DSH с включённым плагином dsh-pet-owl.")
  }
}

$base = ''
$headers = @{}
if ($overlay) {
  $base = 'http://127.0.0.1:' + $overlay.State.port
  $headers = @{ 'x-owl-token' = $overlay.State.token }
}

function Invoke-Owl([string]$Path, [string]$Method = 'POST', $Payload = $null) {
  if ($null -ne $Payload) {
    $json = $Payload | ConvertTo-Json -Compress
    return Invoke-RestMethod -Method $Method -Uri ($base + $Path) -Headers $headers -ContentType 'application/json; charset=utf-8' -Body $json
  }
  return Invoke-RestMethod -Method $Method -Uri ($base + $Path) -Headers $headers
}

switch ($Action) {
  'status' {
    $health = Invoke-Owl '/health' 'GET'
    $muteUntil = [long]$health.settings.muteUntil
    [pscustomobject]@{
      Mode            = $health.mode
      Side            = $health.side
      History         = $health.history
      Profile         = if ($env:DSH_PROFILE) { $env:DSH_PROFILE } else { 'default' }
      StateFile       = $overlay.Path
      Hotkey          = $health.settings.hotkey
      HotkeyRegistered = $health.hotkeyRegistered
      Scale           = $health.settings.scale
      Smoothing       = $health.settings.smoothing
      OwlColor        = $health.settings.owlColor
      Sound           = $health.settings.sound
      Volume          = $health.settings.volume
      StartWithDsh    = $health.settings.startWithDsh
      QuietHours      = (@($health.settings.quietHours.from, $health.settings.quietHours.to) | Where-Object { $_ }) -join '-'
      MinGapMs        = $health.settings.minGapMs
      MutedUntil      = Format-HHmm $muteUntil
      Debug           = $health.debug
      Port            = $overlay.State.port
    } | Format-List
  }
  'notify' {
    if ([string]::IsNullOrWhiteSpace($Title)) { throw 'Для notify нужен -Title (заголовок письма).' }
    Invoke-Owl '/notify' 'POST' @{ type = 'notify'; kind = $Kind; title = $Title; body = $Body; sessionId = $SessionId; project = $Project; sessionName = $SessionName } | Out-Null
    Write-Host ('письмо отправлено: ' + $Kind + ' · ' + $Title)
  }
  'history' { Invoke-Owl '/mode?value=history' 'POST' | Out-Null; Write-Host 'история раскрыта' }
  'expanded' { Invoke-Owl '/mode?value=expanded' 'POST' | Out-Null; Write-Host 'показано последнее письмо' }
  'mini' { Invoke-Owl '/mode?value=mini' 'POST' | Out-Null; Write-Host 'сова свёрнута' }
  'show' { Invoke-Owl '/show' 'POST' | Out-Null; Write-Host 'сова на переднем плане' }
  'click' {
    $result = Invoke-Owl '/click' 'POST'
    Write-Host ('клик: теперь режим ' + $result.mode)
  }
  'menu' { Invoke-Owl '/menu' 'POST' | Out-Null; Write-Host 'меню открыто у курсора' }
  'settings' { Invoke-Owl '/settings' 'POST' | Out-Null; Write-Host 'окно настроек открыто' }
  'mute' {
    $result = Invoke-Owl ('/mute?minutes=' + $Minutes) 'POST'
    if ($result.muted) { Write-Host ('тишина до ' + (Format-HHmm ([long]$result.muteUntil))) }
    else { Write-Host 'тишина снята' }
  }
  'quit' { Invoke-Owl '/quit' 'POST' | Out-Null; Write-Host 'сова завершена' }
  'reset' {
    $files = @(Get-ChildItem -LiteralPath $dshHome -Filter 'pet-owl*' -File -ErrorAction SilentlyContinue)
    if ($files.Count -eq 0) { Write-Host 'Нечего удалять.'; break }
    if (-not $Force) {
      Write-Host 'Будут удалены файлы совы:'
      $files | ForEach-Object { Write-Host ('  ' + $_.Name) }
      $answer = Read-Host 'Удалить? (y/N)'
      if ($answer -notin @('y', 'Y', 'да', 'д')) { Write-Host 'Отменено.'; break }
    }
    $removed = 0
    foreach ($file in $files) {
      try { Remove-Item -LiteralPath $file.FullName -Force; $removed += 1 } catch { Write-Host ('не удалось: ' + $file.Name) }
    }
    Write-Host ('удалено файлов: ' + $removed)
    Write-Host 'Настройки и история совы очищены; плагин остаётся установленным.'
  }
  'stats' {
    $historyFile = $null
    if ($overlay) { $historyFile = Get-HistoryPath $overlay.Path }
    if (-not $historyFile -or -not (Test-Path -LiteralPath $historyFile)) {
      $historyFile = Get-ChildItem -LiteralPath $dshHome -Filter 'pet-owl*-history.json' -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1 -ExpandProperty FullName
    }
    if (-not $historyFile -or -not (Test-Path -LiteralPath $historyFile)) { Write-Host 'История пуста.'; break }
    # ConvertFrom-Json в PowerShell 5.1 отдаёт массив одним объектом: разворачиваем вручную,
    # иначе Where-Object получает сразу весь массив.
    $raw = Get-Content -LiteralPath $historyFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $items = @()
    foreach ($entry in $raw) { $items += $entry }
    $startOfDay = (Get-Date).Date
    $today = @($items | Where-Object { ([DateTimeOffset]::FromUnixTimeMilliseconds([long]$_.at)).LocalDateTime -ge $startOfDay })
    Write-Host ('Писем сегодня: ' + $today.Count + ' (в истории: ' + $items.Count + ')')
    if ($today.Count -eq 0) { break }
    $today | Group-Object kind | Sort-Object Count -Descending |
      Select-Object @{n = 'Тип'; e = { $_.Name } }, @{n = 'Писем'; e = { $_.Count } } | Format-Table -AutoSize
  }
}
