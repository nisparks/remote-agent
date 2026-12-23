param(
    [string]$Target = (Join-Path $env:LOCALAPPDATA "CopilotRemoteAgent\runtime")
)

$ErrorActionPreference = "Stop"
$Target = (Resolve-Path $Target).Path
$exe = Join-Path $Target "releases\desktop-app\RemoteAgentDesktop.exe"
if (-not (Test-Path $exe)) {
    throw "Remote Agent executable not found: $exe"
}

$action = New-ScheduledTaskAction -Execute $exe -Argument "--recover --minimized `"$Target`"" -WorkingDirectory $Target
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName "CopilotRemoteAgent-SupervisorRecovery" -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Host "Supervisor recovery enabled: checks every minute while signed in, without a runtime limit."
