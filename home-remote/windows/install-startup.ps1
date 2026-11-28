# Registers a scheduled task that starts Home Remote when Windows starts,
# before anyone signs in. Run it again after moving the folder or editing
# config.json: it restarts the server with the new settings.
$ErrorActionPreference = 'Stop'
$TaskName = 'Home Remote'
$AppDir = Split-Path -Parent $PSScriptRoot

# Re-launch with administrator rights if needed (Windows shows a UAC prompt).
$me = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Start-Process powershell.exe -Verb RunAs -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""
    exit
}

function Stop-HomeRemote {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    }
    # End the restart loop first so it cannot relaunch node, then the server itself.
    Get-CimInstance Win32_Process -Filter "Name = 'cmd.exe'" |
        Where-Object { $_.CommandLine -and $_.CommandLine.Contains('run-server.cmd') } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    $serverJs = Join-Path $AppDir 'server.js'
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
        Where-Object { $_.CommandLine -and $_.CommandLine.Contains($serverJs) } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

try {
    Write-Host "Home Remote folder: $AppDir"
    if (-not (Test-Path (Join-Path $AppDir 'server.js'))) { throw "server.js not found in $AppDir" }
    if (-not (Test-Path (Join-Path $AppDir 'config.json'))) { throw "config.json not found in $AppDir. Copy config.my-setup.json to config.json first." }

    $node = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $node) { throw 'Node.js was not found. Install the LTS version from https://nodejs.org and try again.' }
    $version = (& $node.Source --version).TrimStart('v')
    if ([int]($version.Split('.')[0]) -lt 22) { throw "Node.js $version is too old; Home Remote needs version 22 or newer." }
    Write-Host "Node.js $version found at $($node.Source)"

    $port = 8080
    $cfg = Get-Content (Join-Path $AppDir 'config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cfg.port) { $port = [int]$cfg.port }

    Stop-HomeRemote
    Start-Sleep -Seconds 1
    if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) {
        throw "Port $port is already in use. Close the command window where you ran 'npm start', then run this again."
    }

    $action = New-ScheduledTaskAction -Execute 'cmd.exe' `
        -Argument ('/c ""' + (Join-Path $PSScriptRoot 'run-server.cmd') + '" "' + $node.Source + '""') -WorkingDirectory $AppDir
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $trigger.Delay = 'PT30S'   # give the network a moment to come up
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
        -Principal $principal -Description 'Home Remote web app for Harmony hubs and Denon receivers' -Force | Out-Null
    Write-Host "Scheduled task '$TaskName' created."

    Start-ScheduledTask -TaskName $TaskName
    Write-Host 'Starting the server...'
    $ok = $false
    for ($i = 0; $i -lt 15 -and -not $ok; $i++) {
        Start-Sleep -Seconds 1
        try { Invoke-WebRequest "http://localhost:$port/" -UseBasicParsing -TimeoutSec 2 | Out-Null; $ok = $true } catch { }
    }
    if ($ok) {
        Write-Host ''
        Write-Host "Done. Home Remote is running and will start automatically with Windows." -ForegroundColor Green
        Write-Host "Open http://<this PC's IP>:$port on your phone. The log is in $(Join-Path $AppDir 'server.log')."
    } else {
        Write-Host ''
        Write-Host "The task was created but the server did not answer yet. Check $(Join-Path $AppDir 'server.log')." -ForegroundColor Yellow
    }
} catch {
    Write-Host ''
    Write-Host "Error: $($_.Exception.Message)" -ForegroundColor Red
} finally {
    Write-Host ''
    Read-Host 'Press Enter to close'
}
