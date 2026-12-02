param()

# Brings the DeepSeek Harness window to the foreground. ASCII only: Windows
# PowerShell 5.1 reads .ps1 without BOM as ANSI, and non-ASCII text breaks parsing.
$ErrorActionPreference = "Stop"

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class OwlWin32 {
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
}
"@

$candidates = Get-Process -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.ProcessName -like "*DeepSeek*" }

$target = $candidates | Select-Object -First 1
if ($null -eq $target) {
    Write-Output "no-window"
    exit 1
}

if ([OwlWin32]::IsIconic($target.MainWindowHandle)) {
    [OwlWin32]::ShowWindow($target.MainWindowHandle, 9) | Out-Null  # SW_RESTORE
}
[OwlWin32]::SetForegroundWindow($target.MainWindowHandle) | Out-Null
Write-Output ("focused " + $target.ProcessName + " " + $target.Id)
