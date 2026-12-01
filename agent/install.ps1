# Sets up the bridge: .env secret, Claude hooks, and a logon task so it is always running.
# Usage:  .\install.ps1            install
#         .\install.ps1 -Uninstall remove hooks + task
param([switch]$Uninstall)
$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$taskName = "TetherAgent"
# Remove the logon task of an install from before the rename.
if (-not $Uninstall) { try { Unregister-ScheduledTask -TaskName "ClaudeTelegramBridge" -Confirm:$false -ErrorAction Stop } catch {} }

# Stops a running bridge (its restart loop first, then node), so the new code can start.
function Stop-Bridge {
    $procs = Get-CimInstance Win32_Process -Filter "Name='cmd.exe' OR Name='node.exe' OR Name='powershell.exe'"
    # The restart loop of this install, with its whole process tree (node, tsx child, idle watcher).
    # (taskkill runs through cmd so "process not found" isn't a PowerShell error.)
    $procs | Where-Object { $_.Name -eq 'cmd.exe' -and $_.CommandLine -like "*$root\start-bridge.cmd*" } |
        ForEach-Object { cmd /c "taskkill /T /F /PID $($_.ProcessId) >nul 2>&1" }
    # Anything left that runs this install's bridge.ts (e.g. started by hand with npm start).
    $procs | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like "*$root*" -and $_.CommandLine -like '*bridge.ts*' } |
        ForEach-Object { cmd /c "taskkill /T /F /PID $($_.ProcessId) >nul 2>&1" }
}

if ($Uninstall) {
    node "$root\scripts\install-hooks.mjs" --remove
    try { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction Stop } catch {}
    Stop-Bridge
    Write-Host "Uninstalled and stopped."
    exit 0
}

# 1. .env with a random secret
$envFile = Join-Path $root ".env"
if (-not (Test-Path $envFile)) { Copy-Item (Join-Path $root ".env.example") $envFile }
$content = Get-Content $envFile -Raw
if ($content -match "(?m)^BRIDGE_SECRET=\s*$") {
    $secret = -join ((48..57) + (97..122) | Get-Random -Count 32 | ForEach-Object { [char]$_ })
    $content = $content -replace "(?m)^BRIDGE_SECRET=\s*$", "BRIDGE_SECRET=$secret"
    [IO.File]::WriteAllText($envFile, $content)
    Write-Host "Generated BRIDGE_SECRET in .env"
}
# Something has to be able to reach you: the Tether app (relay) or Telegram.
$hasApp = ($content -match "(?m)^RELAY_EMBEDDED=1\s*$") -or ($content -match "(?m)^RELAY_URL=\S+")
$hasTelegram = $content -match "(?m)^TELEGRAM_BOT_TOKEN=\S+"
if (-not $hasApp -and -not $hasTelegram) {
    Write-Host "Nothing can reach you yet: set RELAY_EMBEDDED=1 (Tether app over Tailscale) or TELEGRAM_BOT_TOKEN in .env, then run this again." -ForegroundColor Yellow
    exit 1
}

# Build dist/bridge.js so the always-on agent runs on plain node (less RAM, faster start).
Push-Location $root
try { npm run build --silent; if ($LASTEXITCODE -ne 0) { throw "build failed" } }
catch { Write-Host "Build failed; the agent will run through tsx instead (uses more memory)." -ForegroundColor Yellow }
finally { Pop-Location }

# 2. Claude Code hooks
node "$root\scripts\install-hooks.mjs"

# 3. Start at logon, hidden
$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$root\run-hidden.vbs`"" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Stop-Bridge
Start-Sleep -Seconds 1
Start-ScheduledTask -TaskName $taskName
Write-Host "Bridge task '$taskName' registered and started. Log: $root\data\bridge.log"
