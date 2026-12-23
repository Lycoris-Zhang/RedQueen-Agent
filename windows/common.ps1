# 红皇后各个 Windows 脚本共用的函数（由其他脚本 dot-source，不单独运行）

$script:TaskName = 'RedQueenAgent'
$script:RepoRoot = Split-Path -Parent $PSScriptRoot

# 只认红皇后自己的启动器和入口；白皇后用的是 run-hidden.vbs 和 src\index.js，不会被碰到
function Stop-RedQueen {
  $count = 0
  foreach ($p in Get-CimInstance Win32_Process -Filter "Name='wscript.exe'" -ErrorAction SilentlyContinue) {
    if ($p.CommandLine -and $p.CommandLine -like '*redqueen-hidden.vbs*') {
      Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
      $count += 1
    }
  }
  foreach ($p in Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue) {
    if ($p.CommandLine -and $p.CommandLine -like '*bin\redqueen.js*') {
      # /T 连同正在跑的 npm test 等子进程一起结束；被打断的议题下次启动会自动续做
      & taskkill.exe /PID $p.ProcessId /T /F | Out-Null
      $count += 1
    }
  }
  return $count
}

# 找到要用的 node.exe 并检查版本（中台 worker 测试要 22.6+）
function Resolve-RedQueenNode {
  param([string]$NodeDir)
  if ($NodeDir) {
    $exe = Join-Path $NodeDir 'node.exe'
    if (-not (Test-Path -LiteralPath $exe)) { throw "找不到 $exe。把 Node.js 24 的 Windows zip 解压到这个目录。" }
    if (-not (Test-Path -LiteralPath (Join-Path $NodeDir 'npm.cmd'))) { throw "$NodeDir 里没有 npm.cmd，请用官方 zip 版完整解压。" }
  } else {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $cmd) { throw '没有找到 Node.js。用 -NodeDir 指定红皇后专用的 Node 目录。' }
    $exe = $cmd.Source
  }
  $ver = (& $exe -p 'process.versions.node').Trim()
  $parts = $ver.Split('.') | ForEach-Object { [int]$_ }
  if ($parts[0] -lt 22 -or ($parts[0] -eq 22 -and $parts[1] -lt 6)) {
    throw "Node $ver 太旧（需要 22.6 以上）。不要升级白皇后在用的系统 Node：下载 Node.js 24 的 Windows zip，解压到单独目录（如 D:\RedQueen\node），再用 -NodeDir 指过去。"
  }
  return @{ Exe = $exe; Version = $ver }
}

# 让当前 PowerShell 进程（以及它启动的 npm / doctor）用红皇后的 Node 和运行目录
function Use-RedQueenEnv {
  param([string]$NodeDir, [string]$Runtime)
  if ($NodeDir) { $env:PATH = "$NodeDir;$env:PATH" }
  $env:REDQUEEN_RUNTIME_DIR = $Runtime
}

function Resolve-Runtime {
  param([string]$RuntimeDirectory)
  $runtime = if ($RuntimeDirectory) { (Resolve-Path -LiteralPath $RuntimeDirectory).Path } else { $script:RepoRoot }
  if (-not (Test-Path -LiteralPath (Join-Path $runtime '.env') -PathType Leaf)) {
    throw "运行目录 $runtime 里没有 .env。把 Mac 上的 .env 拷过来，改好 HTTPS_PROXY。"
  }
  return $runtime
}
