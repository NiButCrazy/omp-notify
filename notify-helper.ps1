param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('Show', 'Remove', 'CaptureWindow', 'Setup', 'Uninstall', 'Doctor')]
    [string]$Action,
    [string]$Title = '',
    [string]$Subtitle = '',
    [string]$Body = '',
    [string]$SessionKey = '',
    [string]$ActivationScript = '',
    [string]$RuntimeDir = ''
)

$ErrorActionPreference = 'Stop'
$AppId = 'Microsoft.WindowsTerminal_8wekyb3d8bbwe!App'
$ProtocolName = 'pi-notify'
$ProtocolKey = "HKCU:\Software\Classes\$ProtocolName"
$Group = 'pi-notify'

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
public static class PiNotifyCaptureNative {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
}
'@
    $handle = [PiNotifyCaptureNative]::GetForegroundWindow()
    if ($handle -eq [IntPtr]::Zero) { return $null }
    [uint32]$processId = 0
    [void][PiNotifyCaptureNative]::GetWindowThreadProcessId($handle, [ref]$processId)
    try {
        $process = Get-Process -Id $processId -ErrorAction Stop
        if ($process.ProcessName -ne 'WindowsTerminal') { return $null }
        return $handle.ToInt64().ToString([Globalization.CultureInfo]::InvariantCulture)
    } catch {
        return $null
    }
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
        $launch = "pi-notify://focus/$SessionKey"
        $xmlText = @"
<toast activationType="protocol" launch="$(Encode-Xml $launch)">
  <visual>
    <binding template="ToastGeneric">
      <text>$(Encode-Xml $Title)</text>
      <text>$(Encode-Xml $Subtitle)</text>
      <text>$(Encode-Xml $Body)</text>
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
        Write-JsonResult @{ ok = $true; action = 'show' }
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
            $existingOwner = (Get-ItemProperty -LiteralPath $ProtocolKey -Name 'PiNotifyOwner' -ErrorAction SilentlyContinue).PiNotifyOwner
            $existingCommandKey = Join-Path $ProtocolKey 'shell\open\command'
            $existingCommand = if (Test-Path -LiteralPath $existingCommandKey) { (Get-ItemProperty -LiteralPath $existingCommandKey -Name '(Default)' -ErrorAction SilentlyContinue).'(Default)' } else { $null }
            if (($existingOwner -ne $resolvedScript -or $existingCommand -ne $command) -and -not (Test-LegacyOwnership $existingOwner $existingCommand $resolvedScript)) {
                throw 'protocol_owned_by_another_application'
            }
        }
        New-Item -Path $ProtocolKey -Force | Out-Null
        Set-ItemProperty -Path $ProtocolKey -Name '(Default)' -Value 'URL:Pi Notify Focus Protocol'
        Set-ItemProperty -Path $ProtocolKey -Name 'URL Protocol' -Value ''
        Set-ItemProperty -Path $ProtocolKey -Name 'PiNotifyOwner' -Value $resolvedScript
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
        $owner = if (Test-Path -LiteralPath $ProtocolKey) { (Get-ItemProperty -LiteralPath $ProtocolKey -Name 'PiNotifyOwner' -ErrorAction SilentlyContinue).PiNotifyOwner } else { $null }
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
            $owner = (Get-ItemProperty -LiteralPath $ProtocolKey -Name 'PiNotifyOwner' -ErrorAction SilentlyContinue).PiNotifyOwner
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
