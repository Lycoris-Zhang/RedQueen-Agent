# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

RedQueen（红皇后）是维护 CLAIN 实验室中台的飞书机器人。她在飞书里用只读工具对话；另有一条自主流水线：接手 `whunextgen/whunextgen.github.io` 里分配给主人的议题，改代码、验证、开 PR，并跟进审核意见。README.md 是面向使用和运维的权威文档。代码注释、日志、用户可见文案和测试名都用简体中文，保持这个习惯。

## 命令

```bash
npm ci
npm test                      # node --test "test/**/*.test.js"；需要 Node ≥ 22（glob 支持）
node --test test/issues.test.js                               # 跑一个文件
node --test --test-name-pattern="迁移" test/issues.test.js     # 按测试名子串跑单个测试
npm run doctor                # 只读自检：配置、飞书凭据、代理、模型、GitHub、git/npm
npm start                     # node bin/redqueen.js
npm run dev                   # node --watch src/index.js
node scripts/smoke-workspace.js [npm_test web_typecheck ...]   # 把中台仓库克隆到 work/ 并跑它的检查（不写 GitHub）
node scripts/dry-run-issue.js <N> [--base <sha>] [--comments-before <ISO>] [--verbose]   # 在真实议题上走完整流水线，真实调用模型；不写 GitHub
```

没有构建步骤、没有 lint、没有 TypeScript，是纯 ESM JavaScript。依赖刻意只保留两个（`.env` 解析是手写的，为的是不引入 dotenv）。

**Node 版本：** Windows 宿主机上系统的 `node` 是 20.20.0，属于姐妹机器人白皇后，绝不要升级。在 Node 20 上，`npm test` 会直接失败（不展开 glob），代理那条测试也会失败（还没有 `http.setGlobalProxyFromEnv`）。用红皇后专用的 Node 24（如 `D:\RedQueen\node`）。没有的话，就显式列出测试文件，并预期那一条代理测试失败。

**不要随手启动机器人。** 一个飞书 App ID 只能有一个进程；第二个实例会分走消息事件，还可能在 GitHub 上认领议题。生产实例以计划任务 `RedQueenAgent` 跑在 Windows 宿主机上。不要在 Syncthing 同步的目录里运行（见 `docs/windows-migration.md`）。跑测试是安全的：测试全用假对象，不写 `data/`。

## 架构

入口：`bin/redqueen.js` → `src/index.js`。后者组装配置、代理、FeishuClient、GitHubClient、模型后端、UsageMeter、工具注册表、SessionStore、Workspace、DelegateAgent、IssueAgent 和 AgentBot，然后建立飞书 WebSocket 长连接。事件立即 ack，处理在后台进行。

### 两条主路径，刻意分开（外加代回复）

1. **对话**（`bot.js`）：每条飞书消息依次经过去重、`shouldRespond`（`message.js`）、限流，然后要么是斜杠命令，要么是一轮模型对话。
   - 命令只在 `commands.js` 的 `DEFS` 表里定义，`/帮助` 由它生成。命令从不调用模型；未知的 `/xxx` 回固定提示。新增命令：加进 `DEFS`，再在 `AgentBot.#handleCommand` 里处理。
   - 模型回复流式写进飞书卡片（`cards.js` 构建，`streamer.js` 更新）。同一会话由 `KeyedQueue` 串行，全局并发由信号量限制。
   - 对话工具（`tools.js`）**全部只读**：时间、飞书文档、GitHub 议题、中台 MCP 白名单（`clain.js`）、`ask_whitequeen`。这里注册了什么，模型在对话里就只能做什么。`clain.js` 另有一个写操作 `setUnitKey`（登记研究单元的 API key），只给 `unitkeys.js` 用，不在对话工具里。
   - `ownerOnly` 工具（中台、问白皇后）只在主人私聊或 `ctx.delegate` 时可见，判断在 `tools.js` 的 `allowed`。
   - 新增对话工具时，同时在 `bot.js` 的 `TOOL_STATUS` 里加状态文案，并同步 `prompts/system.md` 里对能力的描述。
2. **议题流水线**（`issues.js`，`IssueAgent`）：唯一会改代码的地方。
   - 触发：@ 了主人的群消息、`/修复 N`、PR 轮询定时器。群消息有两条来路，都进 `inspectGroupMessage`，按消息 ID 去重（`StateStore.claim`）：长连接实时推送（每条群消息在 `shouldRespond` 之前经过它），和定时读群 `pollGroups`。**飞书不把别的机器人发的群消息推给机器人**，中台通报、各家 agent 的消息只能靠读群拿到；启动时的第一轮读群兼做停机补看。
   - 任务在一条 Promise 链上**一次只跑一个**。
   - 流程：分拣 → 认领评论 → `workspace.prepare` → coding agent → `guard.checkChanges` 加复跑检查（最多返工 2 轮）→ 提交并推送（没有写权限就推 fork）→ 开 PR → 跟进审核意见和冲突。
   - 任务状态见 `STATUS_LABEL`；重试、返工、尝试次数的上限是文件顶部的常量。
3. **代回复**（`delegate.js`，`DelegateAgent`）：`#screen` 分析出待办、且发消息的在代回复范围内（`DELEGATE_APP_IDS` 里的机器人；`DELEGATE_EVERYONE` 时所有人）时，不再私聊提醒，而是排进它自己的队列（不挡议题链）。
   - 非工作时间（`OFF_HOURS`，北京时间，`inHours` 判断）优先：不调模型工具，直接回「已通知」再私聊主人（`offHours`，不排队、不受范围限制）。
   - 它用对话工具（`ctx.delegate`）查清楚，在原消息下回复「【RedQueen 代为回复】」，再私聊主人；出错时退回私聊提醒。人设在 `prompts/delegate.md`，模型只输出 `{"reply","owner_todo"}`。
   - `ask_whitequeen` 走本机 HTTP（`WHITEQUEEN_URL`，只允许 127.0.0.1/localhost）：先把问题发进协作群 `PEER_CHAT_ID`，再 `POST /peer/ask` 拿编号、每 5 秒 `GET /peer/ask/<id>` 轮询（白皇后的只读查询直接执行，改集群的命令要主人审批，可能很久；不用长连接，因为 fetch 5 分钟收不到响应头会断）。

### 模型后端抽象（`providers/`）

`createProvider(config)` 返回 `claude`（默认）或 `codex`，统一接口是 `runTurn({ system, history, input, tools, executeTool, onText, onToolCall, signal, maxRounds?, onUsage? })`。**工具循环由后端自己驱动。**

对话、coding agent 和代回复共用同一个后端实例，分别用 `UsageMeter.wrap(provider, 'chat' | 'issues' | 'delegate')` 包一层做费用统计。

`providers/claude.js` 里的约束：
- 一轮之内只往 `messages` 追加，绝不改写：thinking 块绑定会话前缀，改写会返回 400。
- 跨轮历史只保存纯文本。
- 工具开了 `eager_input_streaming`，服务端不校验工具参数，所以本地的 `validateInput`（在 `tools.js`，`coder.js` 也复用）必不可少。
- 工具轮数用尽时，最后再发一次 `tool_choice: none` 的请求让模型收尾。
- 服务端兜底通过 beta 开关启用（`CLAUDE_FALLBACKS`）。

Codex 通过 stdio JSON-RPC 运行 `codex app-server`，它自带的 shell、插件和 MCP 全部关闭。

### coding agent 沙箱（安全关键）

- `coder.js`：coding agent 的工具限定在 `work/repo` 内。路径解析会拒绝 `..`、`.git`、指向仓库外的符号链接，写入时还会拒绝 `guard.FORBIDDEN_PATHS`。**没有任意 shell**：能跑的命令只有固定的 `CHECKS`（`npm test`、web/worker 的 `tsc`、worker 测试）。人设和规矩在 `prompts/coder.md`。
- `guard.js`：推送前的硬性检查，不依赖模型自觉。
  - 不能改 CHANGELOG、版本号、`.env`、`internal/`、CI 配置。
  - 迁移：只能新增一个 `supabase/migrations/NNNN_name.sql`，编号 = 基线最大编号 + 1。
  - 新增行里不能有飞书编号、token、数据库地址或本机持有的密钥原文。
- `proc.js` 的 `childEnv()` 从子进程环境里去掉所有像凭据的变量，因为检查跑的是不可信的仓库代码。Windows 上 npm/npx 经 shell 启动。
- `workspace.js`：
  - GitHub token 通过 `GIT_CONFIG_*` 环境变量按次注入，不出现在命令行里，也不写进 `.git/config`。
  - 每条 git 命令都强制 `core.autocrlf=false`（否则在 Windows 上 `edit_file` 永远匹配不上），并设置 `GCM_INTERACTIVE=never`。
  - `preparePr` 把现有 PR 的改动 squash 到最新基线上，让 guard 看到的始终是整个 PR；冲突时重置，把旧补丁交给模型重做。
- 隐私：真实姓名只在内存里比对。议题正文里的姓名行会被去掉（`scrubIssueBody`），主人的名字在交给模型前替换成「【我】」。PR 和评论里只出现 GitHub 用户名。

### 配置与运行目录

- `config.js` 的 `loadDotEnv`：**`.env` 里出现的键覆盖继承来的环境变量**，空值表示「不设置」。这是故意的，防止父进程注入的变量（如 Claude Code 的 `ANTHROPIC_BASE_URL`、`CLAUDE_EFFORT`）混进来。不要把它「修」成 dotenv 通常的优先级。
- `loadConfig(env)` 是纯函数，返回 `{ config, errors }`。
- `applyProxyFromEnv()` 必须在 `loadDotEnv` 之后、发出任何请求之前调用。Claude 和 GitHub 走 `HTTPS_PROXY`，飞书域名强制加入 `NO_PROXY`。
- `REDQUEEN_RUNTIME_DIR`（`RUNTIME_ROOT`）把代码和运行数据分开：`.env`、`logs/agent.log`、`work/repo`（中台仓库克隆，约 400 MB）和 `data/`。
  - `data/` 里有 `jobs.json`、`state.json`（每个群处理到哪条消息，供补看用）、`sessions.json`、`usage.json`。
  - 这些文件都是原子写入（先写 tmp 再 rename）。
  - 运行目录下的 `prompts/` 会覆盖仓库自带的人设。
- `prompts/system.md` 按修改时间热更新；`prompts/coder.md` 每个议题读一次；`prompts/delegate.md` 每次代回复读一次。

### 代码里写死的中台仓库约定

- 中台源码在 `nas-rewrite` 分支（`GITHUB_BASE_BRANCH`）。`main` 是对外的官网，**推送到 `main` 会自动部署生产环境**，绝不要以它为目标。
- 分支命名为 `redqueen/issue-N`，PR 提到 `nas-rewrite`，正文写 `Closes #N`。

## 测试

测试用 `node:test`，假对象都在 `test/helpers.js`，不需要密钥，也不联网：
- `testConfig(env)` 构造配置，并清空 `jobsFile` / `stateFile`：测试绝不能写真实运行数据。
- `fakeAnthropic(script)` 按脚本依次返回 assistant 消息（或抛 `Error` 模拟流中断），并把请求参数记在 `.calls` 里。
- `FakeFeishu` 记录卡片、回复和更新。
- `feishuEvent(text, opts)` 构造飞书消息事件。

`issues.test.js` 里的流水线测试给 `Workspace` 注入假的 `runner`，用脚本模拟 git 和 npm 的结果。测试数据（包括姓名和编号）一律虚构。

## Windows 宿主机

- 白皇后跑在同一台机器上，她的停止和安装脚本会结束命令行匹配 `src\index.js` / `run-hidden.vbs` 的进程。所以红皇后的入口是 `bin/redqueen.js`、启动器是 `windows/redqueen-hidden.vbs`。保持这两个名字；红皇后的脚本也只匹配自己的名字。
- `.ps1` / `.vbs` / `.txt` 必须是 CRLF（`.gitattributes` 强制）；`.ps1` 还必须带 UTF-8 BOM，PowerShell 5.1 才能正确读中文。
- 脚本：
  - `windows/start.ps1 -NodeDir ... -RuntimeDirectory ...` 前台运行（会先跑自检）。
  - `install-autostart.ps1` 注册或重启计划任务。
  - `stop.ps1` 停止。
