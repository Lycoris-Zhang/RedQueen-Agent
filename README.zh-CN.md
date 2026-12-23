# RedQueen · 红皇后

[English](./README.md) · **简体中文**

红皇后在飞书里维护研究中台。她先核对议题归属，再提交修复 PR，跟进测试和审查。她还负责 API 额度对账和私聊查询。有人兑换 GPU 卡时，她会请白皇后去集群核实。

[成员查额度](#成员查额度) · [快速开始](#快速开始) · [中台对接](./docs/portal-integration.md) · [Windows 部署](./docs/windows-migration.md)

## 为什么叫红皇后？

《生化危机》里的红皇后掌管着地下研究设施「蜂巢」。我们的「蜂巢」是个飞书群。这里偶尔也有东西会死而复生。

> 通常是在周一早上。通常是上周五刚关掉的工单。

## 成员查额度

直接私聊红皇后，发送 `/查询额度` 查看本人有权访问的研究单元，或发送 `/查询额度 P-01-01` 查询指定单元。**无需发送 API Key。**

| 查询结果 | 含义 |
| --- | --- |
| 上限、已用、使用率 | 研究单元的 Key 预算与已消耗额度 |
| 剩余、可用 | 进行中的请求会占用预算，因此可用额度可能低于剩余预算 |
| 无法核实身份或匹配 Key | 请管理员检查飞书绑定、中台在册状态和单元 Key 记录 |

查询只在私聊中返回结果。每次查询都会核实本机身份绑定、中台负责人或当前直接成员关系及 Key 归属。结果不包含密钥、主账户余额或其他单元的信息。普通私聊默认仅回复管理员和已放行联系人，额度查询有独立的身份校验。

## 两条工作流程

```mermaid
flowchart LR
    F["飞书消息与轮转提醒"] --> R["RedQueen"]
    R <-->|核对归属与兑换| P["中台 MCP"]
    R <-->|Issue、PR、检查与审查| G["GitHub"]
    R <-->|单元 Key 和预算| A["GreatRouter"]
    R -->|请求复核| W["WhiteQueen"]
    W -->|Slurm 用量| P
    R -->|进度通报或私聊结果| F
```

### 议题与 PR

1. 从轮转提醒和中台 `assist_item` 获取议题，核对目标仓库、Issue 编号、GitHub 指派与已有 PR。
2. 已有人处理或归属有冲突时，在协作群询问相关人员并跟进回复。重新核实后决定是否接手，避免重复提交。
3. 对可执行的代码任务，在独立工作目录修复、测试并提交英文 PR。跟进 CI、审查意见和合并冲突，在协作群报告接单、返工和提交进度。

### API 与卡时

- **API 兑换**　中台登记兑换，红皇后核对 GreatRouter。符合条件时创建单元 Key 或增加额度，登记结果后私聊负责人，成功或失败都通报协作群。匹配异常或疑似重复时停止创建并提醒。
- **权限边界**　自动对账不得降额、停用或删除 Key。研究单元停滞也不能触发这些操作。完整 Key 不发到群里。
- **GPU 兑换**　红皇后通报兑换并向白皇后请求复核。白皇后核验成员、处理 Slurm QOS，并把用量直接写回中台。

## 当前运行配置

| 项目 | 宿主机设置 |
| --- | --- |
| 主模型 | Claude Sonnet 5.5，`claude-sonnet-5-5`，`low` |
| 额度备用 | Codex `gpt-6.2-sol`，`low`。自动模式下识别到额度错误时切换，冷却 15 分钟后再次尝试主模型 |
| 中台代码 | PR 目标为 `nas-rewrite`，本仓库维护分支为 `main` |
| 跟进频率 | 每分钟补查群消息，每 10 分钟跟进 PR |
| API 对账 | 北京时间 00:00 起每 4 小时一次 |
| 群聊代回复 | 北京时间 23:00 至次日 09:30 仅按非工作时间规则应答。定时对账独立运行 |
| 对话上下文 | 预算 60,000 tokens，达到 80% 时触发压缩，可手动指定重点 |

### 管理员常用指令

| 指令 | 用途 |
| --- | --- |
| `/服务` · `/任务` | 检查服务和议题处理状态 |
| `/修复 123 演练` | 在工作目录演练指定议题，不提交 PR |
| `/gr 状态` · `/gr 对账` | 查看平台状态或发起对账。对账可能创建 Key 或增加额度 |
| `/模型 auto` · `/模型 claude` · `/模型 codex` | 管理员私聊中恢复自动模式或固定模型 |
| `/上下文` · `/压缩 保留待办和审查意见` | 查看上下文，压缩较早消息 |
| `/待办` · `/记忆` · `/撤回` | 跟进未完成工作、检查记忆或撤回机器人自己的消息 |

## 快速开始

推荐 Node.js 24 和 Git。以下测试使用模拟数据，无需生产凭据。

```powershell
npm ci
npm test
```

接入独立的测试机器人时，先在仓库外建立运行目录。

```powershell
$env:REDQUEEN_RUNTIME_DIR = Join-Path $HOME "redqueen-dev"
New-Item -ItemType Directory -Force $env:REDQUEEN_RUNTIME_DIR | Out-Null
$envFile = Join-Path $env:REDQUEEN_RUNTIME_DIR ".env"
if (!(Test-Path $envFile)) { Copy-Item .env.example $envFile }
```

1. 在飞书应用中启用机器人与长连接，订阅 `im.message.receive_v1`。在运行目录的 `.env` 中设置 `FEISHU_APP_ID`、`FEISHU_APP_SECRET` 和 `OWNER_OPEN_ID`。
2. 使用 Claude 时，在 `ANTHROPIC_API_KEY` 和配合 `ANTHROPIC_BASE_URL` 的 `ANTHROPIC_AUTH_TOKEN` 中二选一。如需备用 Codex，先用运行账号登录，再设置 `CODEX_QUOTA_FALLBACK=true`。
3. 首次联调请显式设置 `AUTO_CLAIM=false`、`PR_FOLLOWUP=false` 和 `GREATROUTER_SYNC_MINUTES=0`。在同一终端运行 `npm start`，私聊发送 `/帮助` 和 `/服务`。不要重复连接生产机器人。

## 按需接入

| 子系统 | 配置与代码 |
| --- | --- |
| GitHub | `GITHUB_REPO`、`GITHUB_BASE_BRANCH`、`GITHUB_TOKEN`。先验证目标分支，再启用 [议题处理](./src/issues.js) 和 [轮转核对](./src/rotation.js) |
| 中台 | `CLAIN_MCP_URL`、`CLAIN_MCP_TOKEN`。按所需视图和写入范围授权，见 [MCP 客户端](./src/clain.js) |
| GreatRouter | 配置 `GREATROUTER_EMAIL` 或 `MAIL_IMAP_USER`，按授权方式完成登录。检查 [额度对账](./src/unitkeys.js) 和 [成员绑定](./src/member-quota.js) |
| 白皇后 | `WHITEQUEEN_URL` 指向本机，`PEER_TOKEN` 和 `PEER_CHAT_ID` 两端一致。通过 `CLAIN_REDEMPTION_NOTICES` 启用 [兑换通报](./src/redemption-notices.js) |

[配置示例](./.env.example) · [完整配置](./src/config.js) · [模型切换](./src/providers/quota.js) · [指令表](./src/commands.js)

`data/quota-bindings.json` 保存已核实的身份映射。主动协调轮转需要本机 `data/rotation.json`。绑定、OAuth 凭据、邮件配置、任务状态和工作目录只保存在宿主机。升级时保留运行目录。提交、PR 和评论使用英文，飞书交互保留中文。
