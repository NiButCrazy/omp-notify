param(
    [Parameter(Mandatory = $true, Position = 0)]
    [string]$Uri
)

$ErrorActionPreference = 'Stop'
$ProtocolPattern = '^omp-notify://focus/([a-f0-9]{16})/?$'
if ($Uri -notmatch $ProtocolPattern) {
    exit 2
}
$SessionKey = $Matches[1]
$AgentDir = Join-Path $env:USERPROFILE '.omp\agent'
$RuntimeDir = Join-Path $AgentDir 'notify-runtime'
$MapPath = Join-Path (Join-Path $RuntimeDir 'sessions') "$SessionKey.json"
$InstallPath = Join-Path $RuntimeDir 'install.json'
$InstallationId = $null
if (Test-Path -LiteralPath $InstallPath -PathType Leaf) {
    try { $InstallationId = (Get-Content -LiteralPath $InstallPath -Raw | ConvertFrom-Json).installationId } catch {}
}
if ($InstallationId -notmatch '^[a-f0-9]{32}$') { exit 3 }

Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class OmpNotifyNative {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int command);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr SetActiveWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint source, uint target, bool attach);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();

    public static bool FocusWindow(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return false;
        if (IsIconic(hWnd)) ShowWindowAsync(hWnd, 9);
        IntPtr foreground = GetForegroundWindow();
        uint ignored;
        uint foregroundThread = foreground == IntPtr.Zero ? 0 : GetWindowThreadProcessId(foreground, out ignored);
        uint targetThread = GetWindowThreadProcessId(hWnd, out ignored);
        uint currentThread = GetCurrentThreadId();
        bool attachedForeground = foregroundThread != 0 && foregroundThread != currentThread && AttachThreadInput(currentThread, foregroundThread, true);
        bool attachedTarget = targetThread != 0 && targetThread != currentThread && AttachThreadInput(currentThread, targetThread, true);
        try {
            BringWindowToTop(hWnd);
            SetForegroundWindow(hWnd);
            SetActiveWindow(hWnd);
            SetFocus(hWnd);
        } finally {
            if (attachedTarget) AttachThreadInput(currentThread, targetThread, false);
            if (attachedForeground) AttachThreadInput(currentThread, foregroundThread, false);
        }
        Thread.Sleep(200);
        return GetForegroundWindow() == hWnd;
    }
}
'@

$Tokens = @()
$MappedHandle = [IntPtr]::Zero
if (Test-Path -LiteralPath $MapPath -PathType Leaf) {
    try {
        $mapping = Get-Content -LiteralPath $MapPath -Raw | ConvertFrom-Json
        $Tokens = @($mapping.matchTokens | Where-Object { $_ -is [string] -and $_.Length -ge 2 } | Select-Object -First 4)
        $parsedHandle = 0L
        if ($mapping.windowHandle -is [string] -and [Int64]::TryParse($mapping.windowHandle, [Globalization.NumberStyles]::None, [Globalization.CultureInfo]::InvariantCulture, [ref]$parsedHandle) -and $parsedHandle -gt 0) {
            $MappedHandle = [IntPtr]::new($parsedHandle)
        }
    } catch {}
}

$windows = [System.Collections.Generic.List[object]]::new()
$callback = [OmpNotifyNative+EnumWindowsProc]{
    param([IntPtr]$handle, [IntPtr]$state)
    if (-not [OmpNotifyNative]::IsWindowVisible($handle)) { return $true }
    [uint32]$processId = 0
    [void][OmpNotifyNative]::GetWindowThreadProcessId($handle, [ref]$processId)
    try {
        $process = Get-Process -Id $processId -ErrorAction Stop
        if ($process.ProcessName -ne 'WindowsTerminal') { return $true }
        $builder = [Text.StringBuilder]::new(512)
        [void][OmpNotifyNative]::GetWindowText($handle, $builder, $builder.Capacity)
        $windows.Add([pscustomobject]@{
            Handle = $handle
            Title = $builder.ToString()
            ProcessId = $processId
        })
    } catch {}
    return $true
}
[void][OmpNotifyNative]::EnumWindows($callback, [IntPtr]::Zero)

$target = $null
$matchedByHandle = $false
$matchedByToken = $false
if ($MappedHandle -ne [IntPtr]::Zero -and [OmpNotifyNative]::IsWindow($MappedHandle) -and [OmpNotifyNative]::IsWindowVisible($MappedHandle)) {
    $target = $windows | Where-Object { $_.Handle -eq $MappedHandle } | Select-Object -First 1
    $matchedByHandle = [bool]$target
}
if (-not $target) {
    foreach ($token in $Tokens) {
        $target = $windows | Where-Object { $_.Title.IndexOf($token, [StringComparison]::OrdinalIgnoreCase) -ge 0 } | Select-Object -First 1
        if ($target) {
            $matchedByToken = $true
            break
        }
    }
}
if (-not $target) {
    # EnumWindows follows top-level Z order, so the first Terminal is the best
    # available approximation of the most recently used Terminal window.
    $target = $windows | Select-Object -First 1
}

$ok = $false
if ($target) {
    $ok = [OmpNotifyNative]::FocusWindow($target.Handle)
}

New-Item -ItemType Directory -Path $RuntimeDir -Force | Out-Null
$verificationPath = Join-Path $RuntimeDir 'verified.json'
$tempPath = "$verificationPath.$PID.tmp"
@{
    ok = [bool]$ok
    verifiedAt = [DateTimeOffset]::UtcNow.ToString('o')
    installationId = $InstallationId
    sessionKey = $SessionKey
    matchedHandle = $matchedByHandle
    matchedTitle = $matchedByToken
    targetFound = [bool]$target
    foregroundConfirmed = [bool]$ok
} | ConvertTo-Json | Set-Content -LiteralPath $tempPath -Encoding UTF8
Move-Item -LiteralPath $tempPath -Destination $verificationPath -Force

exit $(if ($ok) { 0 } else { 1 })
