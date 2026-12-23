# 红皇后迁移到 Windows 宿主机（与白皇后同机）

本文假设：Mac 上的 RedQueen 目录已经通过 Syncthing 同步到 Windows，下面把 Windows 上的这份同步目录记作 `<同步目录>`。

## 先说思路：同步目录只当「搬运来源」，不在里面运行

红皇后在 Windows 上用三个独立目录：

| 目录 | 内容 | 从哪来 |
| --- | --- | --- |
| `D:\RedQueen\node` | 红皇后专用的 Node.js 24 | 官网 zip 解压 |
| `D:\RedQueen\RedQueen-Agent` | 代码 | 从 GitHub `git clone` |
| `D:\RedQueen\runtime` | `.env`、`data\`、`logs\`、`work\` | 从 `<同步目录>` 拷 5 个文件 |

不要直接在 `<同步目录>` 里启动，原因有三个：

1. **依赖是 Mac 的。** `<同步目录>\node_modules` 和 `work\repo\node_modules` 是在 Mac 上装的。启动脚本看到 `node_modules` 已存在，就不会重装，结果会拿 Mac 的依赖在 Windows 上跑。
2. **同步是双向的。** 在 Windows 上跑 `npm ci`、写日志、改中台工作区，这些改动都会同步回 Mac，把 Mac 那份弄坏，反过来也一样。两边同时改同一个文件还会产生冲突副本。
3. **会出现两个红皇后。** 运行数据如果在同步目录里，以后有人在 Mac 上 `npm start`，就会有两个进程同时收消息、同时处理议题。

> 没有 D 盘的话，换成任意**英文短路径**（例如 `C:\RedQueen`），并且不要放在 OneDrive 或 Syncthing 的同步范围里。下文的路径相应替换即可。

---

## 第 0 步：确认 Mac 上的红皇后已经停了

Mac 上的启动命令可能是 `npm start`（即 `node src/index.js`），也可能是 `node bin/redqueen.js`，所以不能只按文件名搜。正确的做法是找工作目录在 RedQueen 下的 node 进程。在 Mac 终端里执行：

```bash
lsof -a -c node -d cwd 2>/dev/null | grep 'RedQueen$'
```

没有输出就说明已经停了。如果有输出，第二列就是进程号，用 `kill <进程号>` 结束它。它的子进程 `caffeinate` 会跟着退出。然后再执行一次上面的命令确认。

停掉后，等 Syncthing 显示「最新」（Up to Date），保证 Windows 上 `<同步目录>\data` 里是最终数据。

从这一步开始，**Mac 上不要再启动红皇后。**

## 第 1 步：准备红皇后专用的 Node 24

1. 打开 <https://nodejs.org/en/download>，下载 **Node.js 24 LTS 的 Windows x64 `.zip`**（不要下 `.msi`，安装版会覆盖系统 Node）。
2. 把 zip 解压到 `D:\RedQueen\node`。解压后，`D:\RedQueen\node\node.exe` 和 `D:\RedQueen\node\npm.cmd` 应该直接在这一层，不要多套一层文件夹。
3. 验证：

   ```powershell
   D:\RedQueen\node\node.exe -v      # 应显示 v24.x
   node -v                           # 系统 Node，应仍是 v20.20.0（白皇后在用，不要动）
   ```

## 第 2 步：拉代码

```powershell
$owner = Read-Host "GitHub repository owner"
git clone "https://github.com/$owner/RedQueen-Agent.git" D:\RedQueen\RedQueen-Agent
```

这台机器已经能拉白皇后的私有仓库，用的是同一个 GitHub 账号，一般不用再登录。如果弹出登录窗口，按提示登录 GitHub 即可。

> 为什么不直接复制 `<同步目录>`？`git clone` 得到的是干净代码，没有 Mac 的依赖和工作区。`.ps1`、`.vbs` 也会按 `.gitattributes` 转成 Windows 需要的 CRLF。以后更新只要 `git pull`。

## 第 3 步：从同步目录拷运行数据

只拷 5 个文件：`.env`，以及 `data\` 下的 4 个 json。

```powershell
$src = '<同步目录>'                     # ← 改成实际路径
$rt  = 'D:\RedQueen\runtime'

New-Item -ItemType Directory -Force "$rt\data" | Out-Null
Copy-Item "$src\.env" "$rt\.env"
foreach ($f in 'jobs.json', 'state.json', 'usage.json', 'sessions.json') {
  Copy-Item "$src\data\$f" "$rt\data\$f"
}
Get-ChildItem $rt -Recurse -File | Select-Object FullName, Length
```

各文件的作用：

| 文件 | 作用 |
| --- | --- |
| `.env` | 飞书、Claude、GitHub 的凭据和配置 |
| `data\state.json` | 协助群已读位置。启动时会把迁移期间漏掉的群消息补看一遍 |
| `data\jobs.json` | 正在处理和跟进的议题、PR。带上它，进行中的 PR 不会断 |
| `data\usage.json` | 用量统计 |
| `data\sessions.json` | 对话上下文 |

**不要拷**以下内容：

- `node_modules\`：Mac 的依赖。
- `work\`：中台仓库的工作区（约 370 MB，里面也有 Mac 依赖）。第一次处理议题时会自动重新克隆。
- `logs\`。
- `data\clain_history.txt`：程序用不到。

## 第 4 步：改 `.env`

用记事本打开 `D:\RedQueen\runtime\.env`，**只改一行**：

```
HTTPS_PROXY=http://127.0.0.1:<这台机器上代理软件的 HTTP 端口>
```

端口就是白皇后访问外网用的那个代理端口（Clash Verge 默认 7897）。国内网络直连 Anthropic 会被拒，这一行必须对。其他配置一律不改。

> `.env` 里是密钥，不要截图，也不要发到群里。

## 第 5 步：前台试跑

打开 PowerShell：

```powershell
cd D:\RedQueen\RedQueen-Agent
.\windows\start.ps1 -NodeDir D:\RedQueen\node -RuntimeDirectory D:\RedQueen\runtime
```

如果提示「禁止运行脚本」，改用：

```powershell
powershell -ExecutionPolicy Bypass -File .\windows\start.ps1 -NodeDir D:\RedQueen\node -RuntimeDirectory D:\RedQueen\runtime
```

第一次运行会先装依赖，然后跑自检（飞书、模型、GitHub、git、npm、Node 版本），全部通过后启动。看到「已连接」后，保持这个窗口不要关。

**另开一个 PowerShell**，跑一遍中台仓库的完整检查。这一步只读，不推送、不评论，第一次要克隆仓库加装依赖，需要几分钟：

```powershell
cd D:\RedQueen\RedQueen-Agent
$env:PATH = "D:\RedQueen\node;$env:PATH"
$env:REDQUEEN_RUNTIME_DIR = 'D:\RedQueen\runtime'
node scripts\smoke-workspace.js
```

最后到飞书里验证：

1. 私聊红皇后 `/帮助`，确认她能回复。
2. 私聊 `/修复 169 演练`，确认整条议题流程在 Windows 上能走通。演练模式不会推送，也不会评论。

都没问题后，回到第一个窗口按 **Ctrl+C** 停掉前台进程。

## 第 6 步：注册常驻（开机登录后自动运行）

```powershell
cd D:\RedQueen\RedQueen-Agent
.\windows\install-autostart.ps1 -NodeDir D:\RedQueen\node -RuntimeDirectory D:\RedQueen\runtime
```

看到「✔ 已注册计划任务：RedQueenAgent」就完成了。这个脚本会注册计划任务 `RedQueenAgent`，进程崩溃 10 秒后会自动拉起。

和白皇后一样，红皇后在线的条件是：**电脑开着 + 当前账号已登录**。锁屏不影响，注销会停。电源设置里要关掉睡眠。

## 第 7 步（可选）：加速和收尾

- **Defender 排除项**：Windows 安全中心 → 病毒和威胁防护 → 排除项，添加文件夹 `D:\RedQueen\runtime\work`。`npm ci` 和测试会快很多。
- **Syncthing**：Windows 上的红皇后已经不依赖同步目录了，同步可以继续留着，在 Mac 上看代码用。如果想少同步几百 MB，可以在 Mac 的 RedQueen 目录里加一个 `.stignore`：

  ```
  node_modules
  work
  logs
  ```

  再次强调：**Mac 上不要再启动红皇后。**

---

## 日常操作

在 `D:\RedQueen\RedQueen-Agent` 下执行：

| 想做什么 | 命令 |
| --- | --- |
| 看是否在跑 | `Get-ScheduledTask -TaskName RedQueenAgent`（State 应为 Running） |
| 看日志 | `Get-Content D:\RedQueen\runtime\logs\agent.log -Encoding UTF8 -Tail 50 -Wait` |
| 重启 | 重新运行第 6 步的命令 |
| 停止 | `.\windows\stop.ps1` |
| 取消自启 | `.\windows\install-autostart.ps1 -Uninstall` |
| 更新代码 | `git pull`，然后重新运行第 6 步的命令 |

红皇后目前**没有**白皇后那种飞书内 `/部署`，更新只能用上面的手动方式。

## 和白皇后互不干扰

| | 白皇后 | 红皇后 |
| --- | --- | --- |
| 计划任务 | `FeishuDeepSeekAgent`（部署任务 `WhiteQueenDeploy`） | `RedQueenAgent` |
| 进程 | `run-hidden.vbs` → `src\index.js` | `redqueen-hidden.vbs` → `bin\redqueen.js` |
| Node | 系统 Node 20.20.0 | `D:\RedQueen\node` 里的 Node 24 |
| 飞书应用 | 白皇后的 App ID | 红皇后自己的 App ID |

两边的停止、部署脚本都只匹配自己的启动器和入口文件名，不会误杀对方的进程。

**不要升级系统 Node。** 白皇后的宿主机环境和 CI 都固定在 20.20.0。

## 排错

| 现象 | 处理 |
| --- | --- |
| `找不到 D:\RedQueen\node\node.exe` / `没有 npm.cmd` | zip 多套了一层目录，把里面的文件移到 `D:\RedQueen\node` 这一层 |
| `Node xx 太旧` | 没有带 `-NodeDir`，脚本用了系统的 Node 20 |
| `运行目录里没有 .env` | 第 3 步没拷成功，或者 `-RuntimeDirectory` 写错了 |
| 自检里模型那一项报 403 或超时 | `HTTPS_PROXY` 端口不对，或者代理软件没开 |
| 自检里 GitHub 那一项失败 | 先确认代理是否正常；仍然失败时，检查 `.env` 里的 `GITHUB_TOKEN` 是否过期 |
| `计划任务 RedQueenAgent 正在运行` | 前台试跑前，先执行 `.\windows\stop.ps1` |
| 飞书里同一条消息有两个回复 | Mac 上的红皇后没停，回到第 0 步 |
| `smoke-workspace.js` 卡在克隆或安装 | 第一次要下载 370 MB 左右，耐心等；网络断了就重跑 |
