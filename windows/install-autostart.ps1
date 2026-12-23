#Requires -Version 5.1
<#
  注册红皇后的计划任务：登录 Windows 后在后台运行，异常退出 10 秒后自动拉起。
  任务名 RedQueenAgent，和白皇后的 FeishuDeepSeekAgent 互不影响。

  用法（在仓库根目录的 PowerShell 里）：
    .\windows\install-autostart.ps1 -NodeDir D:\RedQueen\node                    安装 / 重启
    .\windows\install-autostart.ps1 -NodeDir D:\RedQueen\node -RuntimeDirectory D:\RedQueen\runtime
    .\windows\install-autostart.ps1 -Uninstall                                    取消
  -NodeDir           红皇后专用的 Node 22.6+（不填就用 PATH 里的 node）
  -RuntimeDirectory  放 .env、data、logs、work 的目录（不填就是仓库根目录）
#>
param([string]$NodeDir = '', [string]$RuntimeDirectory = '', [switch]$Uninstall)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$root = $script:RepoRoot
$taskName = $script:TaskName

if ($Uninstall) {
  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    Write-Host "已移除计划任务 $taskName" -ForegroundColor Green
  } else {
    Write-Host "没有找到计划任务 $taskName" -ForegroundColor Yellow
  }
  $n = Stop-RedQueen
  if ($n -gt 0) { Write-Host "已结束 $n 个红皇后进程" -ForegroundColor Green }
  exit 0
}

$node = Resolve-RedQueenNode -NodeDir $NodeDir
$runtime = Resolve-Runtime -RuntimeDirectory $RuntimeDirectory
if ($NodeDir) { $NodeDir = (Resolve-Path -LiteralPath $NodeDir).Path }
Write-Host "Node $($node.Version)：$($node.Exe)"
Write-Host "运行目录：$runtime"

Use-RedQueenEnv -NodeDir $NodeDir -Runtime $runtime
Push-Location -LiteralPath $root
try {
  if (-not (Test-Path 'node_modules')) {
    Write-Host '安装依赖…' -ForegroundColor Cyan
    & npm.cmd ci --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'npm ci 失败' }
  }
  & $node.Exe scripts\doctor.js
  if ($LASTEXITCODE -ne 0) { throw '自检没通过，没有注册计划任务。按上面的提示修好再运行。' }
} finally {
  Pop-Location
}

# 重复安装时先清掉旧实例，避免两个进程同时收消息
Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
$null = Stop-RedQueen
Start-Sleep -Seconds 1

$launcher = Join-Path $PSScriptRoot 'redqueen-hidden.vbs'
$action = New-ScheduledTaskAction `
  -Execute 'wscript.exe' `
  -Argument ('"{0}" "{1}" "{2}"' -f $launcher, $runtime, $NodeDir) `
  -WorkingDirectory $root

$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -MultipleInstances IgnoreNew

$principal = New-ScheduledTaskPrincipal `
  -UserId "$env:USERDOMAIN\$env:USERNAME" `
  -LogonType Interactive `
  -RunLevel Limited

Register-ScheduledTask `
  -TaskName $taskName `
  -Action $action `
  -Trigger $trigger `
  -Settings $settings `
  -Principal $principal `
  -Description 'RedQueen 飞书智能体：登录后后台运行，异常退出 10 秒后自动拉起' `
  -Force | Out-Null

Write-Host "✔ 已注册计划任务：$taskName（触发：当前用户登录时）" -ForegroundColor Green
Start-ScheduledTask -TaskName $taskName
Start-Sleep -Seconds 10

$log = Join-Path $runtime 'logs\agent.log'
if (Test-Path $log) {
  Write-Host '--- 最近日志 ---' -ForegroundColor Cyan
  Get-Content $log -Encoding UTF8 -Tail 12
} else {
  Write-Host "日志还没生成，稍等再看：$log" -ForegroundColor Yellow
}
Write-Host "`n在飞书私聊红皇后发 /服务 确认在线。别忘了停掉其他机器上的红皇后。"
