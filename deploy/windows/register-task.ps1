$ErrorActionPreference = "Stop"

param(
  [string]$TaskName = "ShippingWorkerEvery30Mins",
  [string]$WorkerDir = "C:\shipping-worker",
  [string]$NodePath = "C:\Program Files\nodejs\node.exe"
)

$Action = New-ScheduledTaskAction -Execute $NodePath -Argument "src\index.js run --once" -WorkingDirectory $WorkerDir
$Trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 30)
$Principal = New-ScheduledTaskPrincipal -UserId $env:UserName -LogonType Interactive -RunLevel Highest
$Settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Principal $Principal -Settings $Settings -Force
Write-Host "Task registered: $TaskName"
