// 真实仓库演练：克隆 → 检出基线 → 安装依赖 → 跑 AGENTS.md 规定的检查。不推送、不评论。
import { loadConfig, loadDotEnv } from '../src/config.js';
import { applyProxyFromEnv } from '../src/proxy.js';
import { createLogger } from '../src/logger.js';
import { Workspace } from '../src/workspace.js';
import { runCheck, CHECKS } from '../src/coder.js';
import { testDigest } from '../src/issues.js';

loadDotEnv();
applyProxyFromEnv();
const { config } = loadConfig();
const log = createLogger('info', 'smoke');
const ws = new Workspace({ root: config.issues.workDir, repo: config.github.repo, baseBranch: config.github.baseBranch, logger: log });
const t0 = Date.now();
const prepared = await ws.prepare('smoke');
log.info(`工作区就绪 ${prepared.branch} @ ${prepared.baseSha.slice(0, 8)}（${((Date.now() - t0) / 1000).toFixed(0)}s）`);
log.info(`基线最新迁移：${(await ws.baseMigrations()).slice(-2).join(', ')}`);
const only = process.argv.slice(2);
for (const name of only.length ? only : Object.keys(CHECKS)) {
  const t = Date.now();
  const r = await runCheck(ws, name);
  log.info(`${CHECKS[name].label}：${r.passed ? '通过' : `未通过 exit=${r.exitCode}`}（${((Date.now() - t) / 1000).toFixed(0)}s）${testDigest(r.output) ? ' · ' + testDigest(r.output) : ''}`);
  if (!r.passed) console.log(r.output.slice(-3000));
}
