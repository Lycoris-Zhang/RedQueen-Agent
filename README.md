# RedQueen · Portal operations

**English** · [简体中文](./README.zh-CN.md)

RedQueen maintains the research portal from Feishu. She checks who owns an issue, opens a pull request and follows it through review. She also reconciles API budgets and asks WhiteQueen to verify GPU credits on the cluster.

[Check a budget](#check-a-budget) · [Quick start](#quick-start) · [Portal integration](./docs/portal-integration.md) · [Windows deployment](./docs/windows-migration.md)

## Why RedQueen?

In *Resident Evil*, the Red Queen runs an underground research facility called the Hive. Our Hive is a Feishu group chat. Things come back from the dead here, too.

> Usually on Monday morning. Usually an issue we closed on Friday.

## Check a budget

Send `/查询额度` in a direct message to list eligible research units. Use `/查询额度 P-01-01` to check one unit. **You never need to send an API key.**

| Response | Meaning |
| --- | --- |
| Limit, spent and percentage | Budget and consumption for the unit's key |
| Remaining and available | The platform can reserve part of the remaining budget for requests in progress |
| Identity or key cannot be verified | Ask the administrator to check the Feishu binding, active portal membership and unit key record |

Each lookup verifies the local identity binding, current unit ownership or direct membership, and the associated key. Results are private and exclude credentials, account-wide balances and unrelated units. General DMs are limited to the administrator and allowed contacts. The quota command has its own authorization path.

## Workflows

```mermaid
flowchart LR
    F["Feishu messages and rotation notices"] --> R["RedQueen"]
    R <-->|Assignments and redemptions| P["Portal MCP"]
    R <-->|Issues, PRs, checks and reviews| G["GitHub"]
    R <-->|Unit keys and budgets| A["GreatRouter"]
    R -->|Verification requests| W["WhiteQueen"]
    W -->|Slurm usage| P
    R -->|Progress or private replies| F
```

### Issues and pull requests

1. Match rotation notices and portal `assist_item` rows against the target repository, issue number, GitHub assignees and existing PRs.
2. If ownership is unclear or another contributor is working on the issue, ask in the collaboration chat, follow the replies and check the assignment again before proceeding.
3. For actionable coding work, use a separate workspace to implement and test the change. Open an English PR, follow up on CI failures, review comments and merge conflicts, and report progress in the collaboration chat.

### API budgets and GPU credits

- **API redemptions.** Compare portal entitlements with GreatRouter. Create an eligible unit key or raise its limit, register the result and DM the unit lead. Report delivery success or failure to the collaboration chat. Stop and flag possible duplicates or uncertain matches.
- **Budget safeguards.** Automatic reconciliation must never reduce limits, disable keys or delete them, including when a unit stalls. Full keys stay out of group messages.
- **GPU redemptions.** Announce the redemption and ask WhiteQueen to verify it. WhiteQueen checks membership, manages Slurm QOS and reports usage directly to the portal.

## Current host profile

| Setting | Running configuration |
| --- | --- |
| Primary model | Claude Sonnet 5.5, `claude-sonnet-5-5`, `low` |
| Quota fallback | Codex `gpt-6.2-sol`, `low`. In automatic mode, a recognized quota error triggers fallback. The primary becomes eligible again after 15 minutes |
| Portal development | Portal PRs target `nas-rewrite`. This agent repository uses `main` |
| Follow-up | Poll group history every minute and PRs every ten minutes |
| API reconciliation | Every four hours starting at 00:00 Beijing time (UTC+8) |
| Delegated group replies | Off-hours replies from 23:00 to 09:30 Beijing time. Scheduled reconciliation runs independently |
| Context | 60,000-token budget with compaction at 80%. Users can specify what to retain |

### Administrator commands

Feishu commands and replies remain in Chinese.

| Command | Purpose |
| --- | --- |
| `/服务` · `/任务` | Check service health and issue jobs |
| `/修复 123 演练` | Rehearse work on an issue without opening a PR |
| `/gr 状态` · `/gr 对账` | Check the provider or run reconciliation. A run can create keys or raise limits |
| `/模型 auto` · `/模型 claude` · `/模型 codex` | Restore automatic routing or select a provider in an administrator DM |
| `/上下文` · `/压缩 保留待办和审查意见` | Check context or compact older messages while retaining tasks and reviews |
| `/待办` · `/记忆` · `/撤回` | Resume tasks, inspect memory or recall the bot's own messages |

## Quick start

Use Git and Node.js 24. The fixture-based tests need no production credentials.

```powershell
npm ci
npm test
```

Create a runtime directory outside the repository for a separate test bot.

```powershell
$env:REDQUEEN_RUNTIME_DIR = Join-Path $HOME "redqueen-dev"
New-Item -ItemType Directory -Force $env:REDQUEEN_RUNTIME_DIR | Out-Null
$envFile = Join-Path $env:REDQUEEN_RUNTIME_DIR ".env"
if (!(Test-Path $envFile)) { Copy-Item .env.example $envFile }
```

1. Enable the Feishu bot and long connection. Subscribe to `im.message.receive_v1`. Set `FEISHU_APP_ID`, `FEISHU_APP_SECRET` and `OWNER_OPEN_ID` in the runtime `.env`.
2. For Claude, use either `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` with `ANTHROPIC_BASE_URL`. For backup Codex, sign in as the service user and set `CODEX_QUOTA_FALLBACK=true`.
3. For an initial test, set `AUTO_CLAIM=false`, `PR_FOLLOWUP=false` and `GREATROUTER_SYNC_MINUTES=0`. Run `npm start` in the same terminal and DM `/帮助` and `/服务`. Avoid running a second instance of the production bot.

## Optional integrations

| Subsystem | Settings and implementation |
| --- | --- |
| GitHub | `GITHUB_REPO`, `GITHUB_BASE_BRANCH`, `GITHUB_TOKEN`. Verify the target before enabling [issue processing](./src/issues.js) and [rotation checks](./src/rotation.js) |
| Portal | `CLAIN_MCP_URL`, `CLAIN_MCP_TOKEN`. Limit access to the required views and operations. See the [MCP client](./src/clain.js) |
| GreatRouter | Set `GREATROUTER_EMAIL` or `MAIL_IMAP_USER` and complete the applicable login flow. Review [reconciliation](./src/unitkeys.js) and [member verification](./src/member-quota.js) |
| WhiteQueen | Use a loopback `WHITEQUEEN_URL` with matching `PEER_TOKEN` and `PEER_CHAT_ID`. Enable [redemption notices](./src/redemption-notices.js) with `CLAIN_REDEMPTION_NOTICES` |

[Environment template](./.env.example) · [Configuration](./src/config.js) · [Model routing](./src/providers/quota.js) · [Commands](./src/commands.js)

`data/quota-bindings.json` stores verified identity mappings. Rotation coordination requires a local `data/rotation.json`. Keep bindings, OAuth credentials, mail settings, job state and workspaces on the host. Preserve the runtime directory during upgrades. Write commits, PRs and review comments in English.
