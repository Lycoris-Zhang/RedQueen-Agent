#Requires -Version 5.1
<#
  停止红皇后：结束计划任务和她自己的进程（不影响白皇后）。
  用法：  .\windows\stop.ps1
#>
$ErrorActionPreference = 'SilentlyContinue'
. (Join-Path $PSScriptRoot 'common.ps1')

Stop-ScheduledTask -TaskName $script:TaskName
$n = Stop-RedQueen
if ($n -eq 0) {
  Write-Host '没有发现运行中的红皇后进程。' -ForegroundColor Yellow
} else {
  Write-Host "✔ 已停止（$n 个进程）" -ForegroundColor Green
}
Write-Host "重新启动：Start-ScheduledTask -TaskName $($script:TaskName)"
