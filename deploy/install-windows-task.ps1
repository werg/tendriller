# Current-user logon task, NOT a Windows SCM service. No password or elevation required.
[CmdletBinding(SupportsShouldProcess)]
param(
  [Parameter(Mandatory=$true)][string]$AppDirectory,
  [ValidatePattern('^[A-Za-z0-9_-]{1,64}$')][string]$TaskName = 'TendrillerAgent',
  # The standalone tendril binary (powershell -ExecutionPolicy Bypass -c "irm https://YOUR_SERVICE/install.ps1 | iex").
  [string]$TendrilExe = (Get-Command tendril -CommandType Application -ErrorAction Stop).Source
)
$ErrorActionPreference = 'Stop'
$directory = (Resolve-Path -LiteralPath $AppDirectory).Path
$tendril = (Resolve-Path -LiteralPath $TendrilExe).Path
if (-not (Test-Path -LiteralPath (Join-Path $directory 'tendriller.json') -PathType Leaf)) { throw "Missing agent workspace file: $(Join-Path $directory 'tendriller.json')" }
& $tendril --version | Out-Null
if ($LASTEXITCODE -ne 0) { throw "$tendril does not run; reinstall the tendril binary." }
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
# Windows paths cannot contain double quotes. Keep both paths individually quoted.
$action = New-ScheduledTaskAction -Execute $tendril -Argument 'agent run' -WorkingDirectory $directory
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
if ($PSCmdlet.ShouldProcess($TaskName, 'Register current-user agent program logon task (no overwrite)')) {
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
  Write-Host "Registered logon task $TaskName. Start-ScheduledTask -TaskName '$TaskName' starts it now. It runs only while this user is logged on."
}
