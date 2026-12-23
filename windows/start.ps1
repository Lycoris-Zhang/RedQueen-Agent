#Requires -Version 5.1
<#
  前台运行红皇后（调试用，Ctrl+C 退出）。平时用 install-autostart.ps1 注册的计划任务。
  用法：  .\windows\start.ps1 -NodeDir D:\RedQueen\node [-RuntimeDirectory D:\RedQueen\runtime] [-SkipDoctor]
#>
param([string]$NodeDir = '', [string]$RuntimeDirectory = '', [switch]$SkipDoctor)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

$task = Get-ScheduledTask -TaskName $script:TaskName -ErrorAction SilentlyContinue
if ($task -and $task.State -eq 'Running') {
  Write-Host "计划任务 $($script:TaskName) 正在运行。先 .\windows\stop.ps1，免得两个红皇后同时收消息。" -ForegroundColor Yellow
  exit 1
}

$node = Resolve-RedQueenNode -NodeDir $NodeDir
$runtime = Resolve-Runtime -RuntimeDirectory $RuntimeDirectory
Use-RedQueenEnv -NodeDir $NodeDir -Runtime $runtime
Set-Location -LiteralPath $script:RepoRoot

if (-not (Test-Path 'node_modules')) {
  Write-Host '首次运行，安装依赖…' -ForegroundColor Cyan
  & npm.cmd ci --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
if (-not $SkipDoctor) {
  & $node.Exe scripts\doctor.js
  if ($LASTEXITCODE -ne 0) {
    Write-Host '自检没通过，已停止启动。' -ForegroundColor Yellow
    exit $LASTEXITCODE
  }
}
Write-Host '启动红皇后…（Ctrl+C 退出）' -ForegroundColor Cyan
& $node.Exe bin\redqueen.js
