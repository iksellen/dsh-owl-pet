# Owl

An owl pet for DeepSeek Harness. It flies above all windows with a letter when the agent
needs your decision, finishes a turn, or a reminder fires — and it never steals focus.

![The owl with a letter](assets/screens/owl.png)

## Quick start

> The npm package may not be published yet. If `dsh-pet-owl` is not found, download the ZIP
> from [Releases](https://github.com/iksellen/dsh-owl-pet/releases), unpack it and use
> **Plugins → Add plugin → folder**.

1. Install the bundle: in DSH open **Plugins → Add plugin** and enter `dsh-pet-owl`
   (or call `plugin_manager` → `install_bundle` with `dsh-pet-owl`).
2. Install Electron — the host plugin runs inside Node and cannot create a window:

   ```powershell
   $owl = Join-Path $env:USERPROFILE '.dsh\profiles\desktop\node_modules\dsh-pet-owl'
   powershell -ExecutionPolicy Bypass -File (Join-Path $owl 'setup-electron.ps1')
   ```

   The owl prints this exact command in a dialog if Electron is missing.
3. Restart DSH (or toggle the bundle in Plugins). The owl appears in the bottom-right corner.

## What it shows

| Event | Title | Body | Context |
|---|---|---|---|
| Turn finished (`turn/end`) | Готово | Агент закончил работу | project · session |
| Turn failed or blocked | Не получилось / Работа остановилась | … | project · session |
| Approval requested (`approval/asked`) | Нужно твоё решение | tool name and reason | project · session |
| Schedule fired | Напоминание | reminder text | project · session |
| Goal completed or blocked | Цель достигнута / Цель заблокирована | goal title | project · session |

`job/settled` is deliberately ignored: it fires for every tool step, while the letter is
one per agent turn.

## Requirements

- Windows 10/11 (PowerShell and `electron.exe`; macOS/Linux install but show no window).
- DSH Desktop with a Node host (tested on 0.2.2-rc.2).
- Electron 43.3.0 via `setup-electron.ps1`, or a path in `electronPath` / `OWL_ELECTRON`.

## Settings

Config defaults live in the profile patch; the settings window wins. Right-click the owl →
**Настройки…**.

- event types: approvals, turn end, reminders, goals;
- quiet hours: letters are not delivered at all inside the interval;
- rate limit: at most one ordinary letter per N seconds; approvals, errors and alarms
  are never delayed by it;
- global hotkey (default `Ctrl+Alt+O`), scale, drag smoothing, owl colour;
- sound and volume, wing flap;
- start with DSH;
- **mute** from the menu: letters pile up in history but do not pop up. An alarm still
  arrives while muted.

## Everyday use

- Click: `expanded → mini`, `mini → history`, `history → mini`.
- Right-click: **Показать сову** (bring to front), **Тишина на час** (mute for an hour),
  **Настройки…**, **Выход**.
- Drag: the owl follows the cursor with smoothing and snaps to the nearest edge of its
  display; vertical position is kept.
- History keeps the last 50 letters and survives restarts.

## Console

```powershell
powershell -ExecutionPolicy Bypass -File owl.ps1 status
powershell -ExecutionPolicy Bypass -File owl.ps1 notify -Kind job -Title "Done" -Body "Agent finished"
powershell -ExecutionPolicy Bypass -File owl.ps1 show
powershell -ExecutionPolicy Bypass -File owl.ps1 mute -Minutes 90
powershell -ExecutionPolicy Bypass -File owl.ps1 stats
powershell -ExecutionPolicy Bypass -File owl.ps1 reset
```

The bridge listens on `127.0.0.1` only, with a random port and a per-run token
(`x-owl-token`).

## Privacy

Everything is local: history, settings, the click record and a rotating diagnostic log in
`$DSH_HOME`. Nothing is sent over the network. The log contains letter titles and bodies
and rotates at 1 MB.

## Limitations

- Windows only.
- A click raises the DSH window but cannot open the exact session: the web UI needs a token
  a third-party host bundle does not have.
- Multiple-choice questions (`user-questions`) are not shown.
- One window position per profile; position is stored in Electron `userData`.

## Development

```powershell
powershell -ExecutionPolicy Bypass -File check.ps1      # syntax, JSON, BOM, package contents
node tests/host-notifications.js                        # notification contract, no Electron
node tests/package-files.js                             # npm pack contents
powershell -ExecutionPolicy Bypass -File check.ps1 -Zip # dist + release archive
```

MIT licensed — see [LICENSE](LICENSE).
