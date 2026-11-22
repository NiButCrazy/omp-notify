param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('Show', 'Remove', 'CaptureWindow', 'Setup', 'Uninstall', 'Doctor', 'FlashStop', 'SaveClipboardImage')]
    [string]$Action,
    [string]$Title = '',
    [string]$Subtitle = '',
    [string]$Body = '',
    [string]$SessionKey = '',
    [string]$ActivationScript = '',
    [string]$RuntimeDir = '',
    [string]$WindowHandle = '',
    [string]$Image = '',
    [string]$ImagePlacement = 'hero',
    [int]$DelaySeconds = 0
)

$ErrorActionPreference = 'Stop'
$AppId = 'Microsoft.WindowsTerminal_8wekyb3d8bbwe!App'
$ProtocolName = 'omp-notify'
$ProtocolKey = "HKCU:\Software\Classes\$ProtocolName"
$Group = 'omp-notify'

function Write-JsonResult([hashtable]$Value) {
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    [Console]::WriteLine(($Value | ConvertTo-Json -Compress -Depth 5))
}

function Import-ToastTypes {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    [void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
    [void][Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime]
    [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
}

function Encode-Xml([string]$Value) {
    return [System.Security.SecurityElement]::Escape($Value)
}

function Assert-SessionKey([string]$Value) {
    if ($Value -notmatch '^[a-f0-9]{16}$') {
        throw 'invalid_session_key'
    }
}

function Get-ForegroundTerminalHandle {
    Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class OmpNotifyCaptureNative {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
}
'@
    $handle = [OmpNotifyCaptureNative]::GetForegroundWindow()
    if ($handle -eq [IntPtr]::Zero) { return $null }
    [uint32]$processId = 0
    [void][OmpNotifyCaptureNative]::GetWindowThreadProcessId($handle, [ref]$processId)
    try {
        $process = Get-Process -Id $processId -ErrorAction Stop
        if ($process.ProcessName -ne 'WindowsTerminal') { return $null }
        return $handle.ToInt64().ToString([Globalization.CultureInfo]::InvariantCulture)
    } catch {
        return $null
    }
}

function Ensure-FlashNative {
    if ('OmpNotifyFlashNative' -as [type]) { return }
    Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class OmpNotifyFlashNative {
    [StructLayout(LayoutKind.Sequential)]
    public struct FLASHWINFO {
        public uint cbSize;
        public IntPtr hwnd;
        public uint dwFlags;
        public uint uCount;
        public uint dwTimeout;
    }
    [DllImport("user32.dll")] public static extern bool FlashWindowEx(ref FLASHWINFO pfwi);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
}

function Test-TerminalHandle([string]$Handle) {
    if ($Handle -notmatch '^\d{1,20}$') { return $false }
    Ensure-FlashNative
    $target = [IntPtr][long]$Handle
    [uint32]$processId = 0
    [void][OmpNotifyFlashNative]::GetWindowThreadProcessId($target, [ref]$processId)
    $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
    # 只操作来源的 Windows Terminal，避免句柄被复用时影响到别的程序。
    return ($null -ne $process -and $process.ProcessName -eq 'WindowsTerminal')
}

function Set-TerminalTaskbarFlash([string]$Handle, [uint32]$Flags) {
    if (-not (Test-TerminalHandle $Handle)) { return $false }
    $type = [OmpNotifyFlashNative+FLASHWINFO]
    $info = New-Object $type
    $info.cbSize = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf($info)
    $info.hwnd = [IntPtr][long]$Handle
    $info.dwFlags = $Flags
    $info.uCount = 0
    $info.dwTimeout = 0
    [void][OmpNotifyFlashNative]::FlashWindowEx([ref]$info)
    return $true
}

function Flash-TerminalTaskbar([string]$Handle) {
    # FLASHW_ALL(0x3) | FLASHW_TIMER(0x4)：持续闪烁，直到显式 FLASHW_STOP。
    # FLASHW_TIMERNOFG 对 Windows Terminal 无效，这里必须用 FLASHW_TIMER。
    return (Set-TerminalTaskbarFlash $Handle 7)
}

function Get-ProtocolCommand([string]$ScriptPath) {
    $extension = [System.IO.Path]::GetExtension($ScriptPath)
    if ($extension -ieq '.exe') {
        return '"{0}" "%1"' -f $ScriptPath.Replace('"', '')
    }
    if ($extension -ieq '.vbs') {
        return 'wscript.exe //B //NoLogo "{0}" "%1"' -f $ScriptPath.Replace('"', '')
    }
    return 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}" "%1"' -f $ScriptPath.Replace('"', '')
}

function Test-LegacyOwnership([string]$Owner, [string]$Command, [string]$NewScript) {
    $newExtension = [System.IO.Path]::GetExtension($NewScript)
    $directory = [System.IO.Path]::GetDirectoryName($NewScript)
    if ($newExtension -ieq '.exe') {
        $legacyVbs = Join-Path $directory 'activate.vbs'
        $legacyPs1 = Join-Path $directory 'activate.ps1'
        return ($Owner -eq $legacyVbs -and $Command -eq (Get-ProtocolCommand $legacyVbs)) -or
            ($Owner -eq $legacyPs1 -and $Command -eq (Get-ProtocolCommand $legacyPs1))
    }
    if ($newExtension -ine '.vbs') { return $false }
    $legacyScript = Join-Path $directory 'activate.ps1'
    return $Owner -eq $legacyScript -and $Command -eq (Get-ProtocolCommand $legacyScript)
}

switch ($Action) {
    'Show' {
        Assert-SessionKey $SessionKey
        Import-ToastTypes
        $launch = "omp-notify://focus/$SessionKey"
        # 本地图片必须是已存在的文件并转成 file URI；远程图片仅接受 http(s)。
        $imageXml = ''
        if ($Image) {
            $imageSrc = $null
            if ($Image -match '^https?://') {
                $imageSrc = $Image
            } elseif (Test-Path -LiteralPath $Image -PathType Leaf) {
                $imageSrc = ([System.Uri](Resolve-Path -LiteralPath $Image).Path).AbsoluteUri
            }
            if ($imageSrc) {
                $placement = 'hero'
                $hint = ''
                if ($ImagePlacement -eq 'logo') {
                    $placement = 'appLogoOverride'
                    $hint = ' hint-crop="circle"'
                }
                $imageXml = "      <image placement=`"$placement`"$hint src=`"$(Encode-Xml $imageSrc)`" />"
            }
        }
        $xmlText = @"
<toast activationType="protocol" launch="$(Encode-Xml $launch)">
  <visual>
    <binding template="ToastGeneric">
      <text>$(Encode-Xml $Title)</text>
      <text>$(Encode-Xml $Subtitle)</text>
      <text>$(Encode-Xml $Body)</text>
$imageXml
    </binding>
  </visual>
</toast>
"@
        $xml = [Windows.Data.Xml.Dom.XmlDocument]::new()
        $xml.LoadXml($xmlText)
        $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
        $toast.Tag = $SessionKey
        $toast.Group = $Group
        [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($AppId).Show($toast)
        # 闪烁失败只影响强调效果，不能让通知本身被判定为失败。
        $flashing = $false
        try { $flashing = Flash-TerminalTaskbar $WindowHandle } catch {}
        if ($flashing) {
            # 独立后台进程负责停止闪烁：用户切回窗口或 8 秒后停止，避免一直闪。
            $stopArgs = '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',('"{0}"' -f $PSCommandPath),'-Action','FlashStop','-WindowHandle',$WindowHandle,'-DelaySeconds','8'
            Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -WindowStyle Hidden -ArgumentList $stopArgs | Out-Null
        }
        Write-JsonResult @{ ok = $true; action = 'show' }
    }
    'FlashStop' {
        Ensure-FlashNative
        $target = [IntPtr]::Zero
        if ($WindowHandle -match '^\d{1,20}$') { $target = [IntPtr][long]$WindowHandle }
        # 句柄已失效时无需再等待。
        if ($target -ne [IntPtr]::Zero -and (Test-TerminalHandle $WindowHandle)) {
            $deadline = (Get-Date).AddSeconds([Math]::Max(1, $DelaySeconds))
            # 用户切回目标窗口时立即停止；否则最多等到截止时间。
            while ((Get-Date) -lt $deadline) {
                if ([OmpNotifyFlashNative]::GetForegroundWindow() -eq $target) { break }
                Start-Sleep -Milliseconds 200
            }
            Set-TerminalTaskbarFlash $WindowHandle 0 | Out-Null
        }
        Write-JsonResult @{ ok = $true; action = 'flashStop' }
    }
    'SaveClipboardImage' {
        if (-not $RuntimeDir) { throw 'invalid_runtime_dir' }
        Add-Type -AssemblyName System.Windows.Forms
        Add-Type -AssemblyName System.Drawing
        if (-not [System.Windows.Forms.Clipboard]::ContainsImage()) { throw 'no_image_in_clipboard' }
        $clipboardImage = [System.Windows.Forms.Clipboard]::GetImage()
        if ($null -eq $clipboardImage) { throw 'no_image_in_clipboard' }
        New-Item -ItemType Directory -Path $RuntimeDir -Force | Out-Null
        $imagePath = Join-Path $RuntimeDir 'notify-image.png'
        $clipboardImage.Save($imagePath, [System.Drawing.Imaging.ImageFormat]::Png)
        $clipboardImage.Dispose()
        Write-JsonResult @{ ok = $true; action = 'saveClipboardImage'; path = $imagePath }
    }
    'Remove' {
        Assert-SessionKey $SessionKey
        Import-ToastTypes
        [Windows.UI.Notifications.ToastNotificationManager]::History.Remove($SessionKey, $Group, $AppId)
        Write-JsonResult @{ ok = $true; action = 'remove' }
    }
    'CaptureWindow' {
        $handle = Get-ForegroundTerminalHandle
        Write-JsonResult @{ ok = $true; action = 'captureWindow'; windowHandle = $handle }
    }
    'Setup' {
        if (-not [System.IO.Path]::IsPathRooted($ActivationScript) -or -not (Test-Path -LiteralPath $ActivationScript -PathType Leaf)) {
            throw 'invalid_activation_script'
        }
        if (-not [System.IO.Path]::IsPathRooted($RuntimeDir)) {
            throw 'invalid_runtime_dir'
        }
        $resolvedScript = (Resolve-Path -LiteralPath $ActivationScript).Path
        $command = Get-ProtocolCommand $resolvedScript
        if (Test-Path -LiteralPath $ProtocolKey) {
            $existingOwner = (Get-ItemProperty -LiteralPath $ProtocolKey -Name 'OmpNotifyOwner' -ErrorAction SilentlyContinue).OmpNotifyOwner
            $existingCommandKey = Join-Path $ProtocolKey 'shell\open\command'
            $existingCommand = if (Test-Path -LiteralPath $existingCommandKey) { (Get-ItemProperty -LiteralPath $existingCommandKey -Name '(Default)' -ErrorAction SilentlyContinue).'(Default)' } else { $null }
            if (($existingOwner -ne $resolvedScript -or $existingCommand -ne $command) -and -not (Test-LegacyOwnership $existingOwner $existingCommand $resolvedScript)) {
                throw 'protocol_owned_by_another_application'
            }
        }
        New-Item -Path $ProtocolKey -Force | Out-Null
        Set-ItemProperty -Path $ProtocolKey -Name '(Default)' -Value 'URL:omp-notify Focus Protocol'
        Set-ItemProperty -Path $ProtocolKey -Name 'URL Protocol' -Value ''
        Set-ItemProperty -Path $ProtocolKey -Name 'OmpNotifyOwner' -Value $resolvedScript
        $commandKey = Join-Path $ProtocolKey 'shell\open\command'
        New-Item -Path $commandKey -Force | Out-Null
        Set-ItemProperty -Path $commandKey -Name '(Default)' -Value $command
        New-Item -ItemType Directory -Path $RuntimeDir -Force | Out-Null
        $installationId = [Guid]::NewGuid().ToString('N')
        Remove-Item -LiteralPath (Join-Path $RuntimeDir 'verified.json') -Force -ErrorAction SilentlyContinue
        @{ version = 1; installationId = $installationId; installedAt = [DateTimeOffset]::UtcNow.ToString('o'); activationScript = $resolvedScript } |
            ConvertTo-Json | Set-Content -LiteralPath (Join-Path $RuntimeDir 'install.json') -Encoding UTF8
        Write-JsonResult @{ ok = $true; action = 'setup'; protocol = $ProtocolName }
    }
    'Uninstall' {
        $owner = if (Test-Path -LiteralPath $ProtocolKey) { (Get-ItemProperty -LiteralPath $ProtocolKey -Name 'OmpNotifyOwner' -ErrorAction SilentlyContinue).OmpNotifyOwner } else { $null }
        $commandKey = Join-Path $ProtocolKey 'shell\open\command'
        $registeredCommand = if (Test-Path -LiteralPath $commandKey) { (Get-ItemProperty -LiteralPath $commandKey -Name '(Default)' -ErrorAction SilentlyContinue).'(Default)' } else { $null }
        $expectedScript = if ($ActivationScript -and (Test-Path -LiteralPath $ActivationScript -PathType Leaf)) { (Resolve-Path -LiteralPath $ActivationScript).Path } else { $null }
        if ($expectedScript -and (($owner -eq $expectedScript -and $registeredCommand -eq (Get-ProtocolCommand $expectedScript)) -or (Test-LegacyOwnership $owner $registeredCommand $expectedScript))) {
            Remove-Item -LiteralPath $ProtocolKey -Recurse -Force
        } elseif (Test-Path -LiteralPath $ProtocolKey) {
            throw 'protocol_ownership_mismatch'
        }
        if ($RuntimeDir -and [System.IO.Path]::IsPathRooted($RuntimeDir)) {
            Remove-Item -LiteralPath (Join-Path $RuntimeDir 'install.json') -Force -ErrorAction SilentlyContinue
            Remove-Item -LiteralPath (Join-Path $RuntimeDir 'verified.json') -Force -ErrorAction SilentlyContinue
        }
        Write-JsonResult @{ ok = $true; action = 'uninstall' }
    }
    'Doctor' {
        $commandKey = Join-Path $ProtocolKey 'shell\open\command'
        $registeredCommand = $null
        $owner = $null
        $expectedScript = if ($ActivationScript -and (Test-Path -LiteralPath $ActivationScript -PathType Leaf)) { (Resolve-Path -LiteralPath $ActivationScript).Path } else { $null }
        if (Test-Path -LiteralPath $ProtocolKey) {
            $owner = (Get-ItemProperty -LiteralPath $ProtocolKey -Name 'OmpNotifyOwner' -ErrorAction SilentlyContinue).OmpNotifyOwner
        }
        if (Test-Path -LiteralPath $commandKey) {
            $registeredCommand = (Get-ItemProperty -LiteralPath $commandKey -Name '(Default)' -ErrorAction SilentlyContinue).'(Default)'
        }
        $expectedCommand = if ($expectedScript) { Get-ProtocolCommand $expectedScript } else { $null }
        $installed = [bool]($expectedScript -and $owner -eq $expectedScript -and $registeredCommand -eq $expectedCommand)
        $installationId = $null
        if ($RuntimeDir -and [System.IO.Path]::IsPathRooted($RuntimeDir)) {
            $installPath = Join-Path $RuntimeDir 'install.json'
            if (Test-Path -LiteralPath $installPath -PathType Leaf) {
                try { $installationId = (Get-Content -LiteralPath $installPath -Raw | ConvertFrom-Json).installationId } catch {}
            }
        }
        $matchedHandle = $false
        $mappingFound = $false
        $foregroundConfirmed = $false
        if ($RuntimeDir -and [System.IO.Path]::IsPathRooted($RuntimeDir)) {
            $verifiedPath = Join-Path $RuntimeDir 'verified.json'
            if (Test-Path -LiteralPath $verifiedPath -PathType Leaf) {
                try {
                    $verification = Get-Content -LiteralPath $verifiedPath -Raw | ConvertFrom-Json
                    $verified = $installed -and $installationId -and $verification.ok -eq $true -and $verification.installationId -eq $installationId
                    $verifiedAt = $verification.verifiedAt
                    $matchedHandle = $verification.matchedHandle -eq $true
                    $mappingFound = $verification.mappingFound -eq $true
                    $foregroundConfirmed = $verification.foregroundConfirmed -eq $true
                } catch {}
            }
        }
        $terminalProcesses = @(Get-Process -Name WindowsTerminal -ErrorAction SilentlyContinue).Count
        Write-JsonResult @{
            ok = $true
            action = 'doctor'
            installed = $installed
            verified = $verified
            verifiedAt = $verifiedAt
            mappingFound = $mappingFound
            matchedHandle = $matchedHandle
            foregroundConfirmed = $foregroundConfirmed
            terminalProcesses = $terminalProcesses
            protocol = $ProtocolName
        }
    }
}
