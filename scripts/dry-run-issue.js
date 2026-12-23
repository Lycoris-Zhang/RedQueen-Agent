// 在真实议题上演练一次流水线：分拣 → 修改 → 复核。不认领、不推送、不开 PR，GitHub 上不留任何东西。
// 用法：node scripts/dry-run-issue.js <议题号> [--base <提交>] [--comments-before <ISO 时间>]
//   --base：从历史提交开始，重做一个已经修好的议题，和真实修复对比
//   --comments-before：只给模型看这个时间之前的评论（藏住修复者的说明）
import { execFileSync } from 'node:child_process';

import { loadConfig, loadDotEnv } from '../src/config.js';
import { applyProxyFromEnv } from '../src/proxy.js';
import { createLogger, useLogFile } from '../src/logger.js';
import { GitHubClient } from '../src/github.js';
import { createProvider } from '../src/providers/index.js';
import { IssueAgent } from '../src/issues.js';
import { Workspace } from '../src/workspace.js';

const number = Number.parseInt(process.argv[2], 10);
const opt = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
if (!number) {
  console.error('用法：node scripts/dry-run-issue.js <议题号>');
  process.exit(1);
}
loadDotEnv();
applyProxyFromEnv();
const { config } = loadConfig();
config.issues.jobsFile = ''; // 演练不写任务记录
const log = createLogger(process.argv.includes('--verbose') ? 'debug' : 'info', 'dry-run');
useLogFile(new URL('../logs/dry-run.log', import.meta.url).pathname);
const github = new GitHubClient({ repo: config.github.repo, token: config.github.token, apiUrl: config.github.apiUrl });
const workspace = new Workspace({ root: config.issues.workDir, repo: config.github.repo, baseBranch: config.github.baseBranch, logger: log.child('workspace') });
const provider = createProvider(config, { logger: log });
const feishu = { replyText: async (_, text) => console.log(`\n[通知]\n${text}\n`), sendMessage: async (_, __, { content }) => console.log(`\n[通知]\n${content.text}\n`) };
const agent = new IssueAgent({ config, github, provider, feishu, workspace, logger: log.child('issues') });

const started = Date.now();
agent.enqueue(number, { source: 'command', messageId: 'dry-run' }, {
  dryRun: true, force: true, baseRef: opt('--base'), commentsBefore: opt('--comments-before'),
});
await agent.idle();
log.info(`用时 ${((Date.now() - started) / 60_000).toFixed(1)} 分钟`);
try {
  console.log(execFileSync('git', ['diff', '--cached', '--stat'], { cwd: workspace.dir, encoding: 'utf8' }));
} catch { /* 没有改动 */ }
