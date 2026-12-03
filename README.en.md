# Owl

An owl pet for DeepSeek Harness. It flies above all windows with a letter when the agent
needs your decision, finishes a turn, or a reminder fires — and it never steals focus.

## Quick start

The plugin is installed from the GitHub Release archive.

1. Download `dsh-pet-owl-<version>.zip` from
   [Releases](https://github.com/iksellen/dsh-owl-pet/releases) and unpack it into a permanent
   folder — DSH keeps a link to it.
2. In DSH open **Plugins → Add plugin**, choose that folder and enable the bundle.
   The pet is installed **per profile**: sessions of the `web` profile do not see a bundle
   installed into `desktop`; the profile is visible as `$env:DSH_PROFILE`.
3. Install Electron — the host plugin runs inside Node and cannot create a window:

   ```powershell
   cd <the folder you unpacked>
   powershell -ExecutionPolicy Bypass -File .\setup-electron.ps1
   ```

   The script downloads Electron 43.3.0, verifies SHA-256 and unpacks it into
   `%USERPROFILE%\.dsh\electron`. If Electron is missing, the owl shows this command itself.
4. Restart DSH (or toggle the bundle in Plugins). The owl appears in the bottom-right corner.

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

| ![decision](assets/screens/letter-approval.png) | ![done](assets/screens/letter-job.png) | ![error](assets/screens/letter-job-error.png) | ![reminder](assets/screens/letter-schedule.png) | ![alarm](assets/screens/letter-alarm.png) |
|:---:|:---:|:---:|:---:|:---:|
| decision | done | error | reminder | alarm |

The envelope colour and its stamp icon carry the status: gold question — a decision is needed,
green check — done, red exclamation — failed, blue clock — a reminder, red bell — an alarm.
Status never relies on colour alone.

## Requirements

- Windows 10/11 (PowerShell and `electron.exe`; macOS/Linux install but show no window).
- DSH Desktop with a Node host (tested on 0.2.2-rc.2).
- Electron 43.3.0 via `setup-electron.ps1`, or a path in `electronPath` / `OWL_ELECTRON`.

## Settings

Config defaults live in the profile patch; the settings window wins. Right-click the owl →
**Настройки…**.

- language: Auto (system), Russian, English or 简体中文; applied immediately, no DSH restart;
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
node tests/package-files.js                             # package contents
powershell -ExecutionPolicy Bypass -File check.ps1 -Zip # dist + release archive
```

MIT licensed — see [LICENSE](LICENSE).
