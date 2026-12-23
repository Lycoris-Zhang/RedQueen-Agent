/**
 * 环境自检：配置 → 飞书凭据 → 模型后端 → GitHub。全部只读，不发消息、不产生 token 费用。
 *   npm run doctor
 */
import { loadConfig, loadDotEnv, providerLabel } from '../src/config.js';
import { FeishuClient } from '../src/feishu.js';
import { GitHubClient } from '../src/github.js';
import { run } from '../src/proc.js';
import { createProvider, describeProviderError } from '../src/providers/index.js';
import { createLogger } from '../src/logger.js';
import { MailReader } from '../src/mail.js';
import { applyProxyFromEnv, redactProxy } from '../src/proxy.js';

const ok = (msg) => console.log(`  ✔ ${msg}`);
const bad = (msg) => console.log(`  ✖ ${msg}`);
const warn = (msg) => console.log(`  ! ${msg}`);

const { overridden } = loadDotEnv();
const proxy = applyProxyFromEnv();
const { config, errors } = loadConfig();
let failed = false;

console.log(`\nNode ${process.version}（${process.platform}/${process.arch}）`);
const [major, minor] = process.versions.node.split('.').map(Number);
// 中台 worker 的测试用 node --experimental-strip-types，22.6 起才有
if (major < 22 || (major === 22 && minor < 6)) {
  bad('需要 Node.js ≥ 22.6（中台 worker 测试要用 --experimental-strip-types）。和白皇后同机时，给红皇后单独放一份便携版 Node，见 README「Windows 宿主机」');
  failed = true;
}

console.log('\n[配置]');
if (errors.length) {
  for (const e of errors) bad(e);
  console.log('\n先修好配置再继续（复制 .env.example 为 .env）。\n');
  process.exit(1);
}
ok(`后端：${providerLabel(config)}${config.provider === 'claude' ? ` · ${config.claude.baseUrl || 'https://api.anthropic.com'} · ${config.claude.apiKey ? '官方 API Key' : config.claude.authToken ? '中转 token' : '无凭据（尝试本机 ant 登录）'}` : ''}`);
if (overridden.length) warn(`.env 覆盖了继承的环境变量：${overridden.join(', ')}`);
ok(`人设：${config.systemPromptSource === 'file' ? config.systemPromptFile : config.systemPromptSource}`);
if (!config.ownerOpenId) warn('没有设置 OWNER_OPEN_ID：/服务 等管理员命令不可用（私聊机器人发 /id 获取）');

console.log('\n[飞书]');
const log = createLogger('silent', 'doctor');
const feishu = new FeishuClient({ appId: config.appId, appSecret: config.appSecret, domain: config.feishuDomain, logger: log });
try {
  await feishu.tenantAccessToken();
  ok('tenant_access_token 获取成功（App ID / Secret 正确）');
  const info = await feishu.getBotInfo();
  ok(`机器人：${info.app_name || '（未返回名称）'} open_id=${info.open_id || '（未返回）'}`);
} catch (err) {
  bad(err.message);
  failed = true;
}

console.log('\n[网络]');
if (proxy) ok(`代理：${redactProxy(proxy.proxy)}（飞书域名直连）`);
else warn('没有配置 HTTPS_PROXY');
if (config.provider === 'claude') {
  const target = config.claude.baseUrl || 'https://api.anthropic.com';
  try {
    const res = await fetch(`${target.replace(/\/+$/, '')}/v1/models`, { signal: AbortSignal.timeout(15_000) });
    if (res.status === 403 && !config.claude.baseUrl) {
      bad(`${target} 返回 403：当前网络所在地区不受支持，需要在 .env 配置 HTTPS_PROXY`);
      failed = true;
    } else {
      ok(`${target} 可以连通（未带凭据的探测返回 ${res.status}）`);
    }
  } catch (err) {
    bad(`连不上 ${target}：${err.cause?.code || err.message}${proxy ? '（检查代理软件是否在运行）' : '（可能需要配置 HTTPS_PROXY）'}`);
    failed = true;
  }
}

console.log('\n[模型]');
try {
  const provider = createProvider(config, { logger: log });
  const info = await provider.ping();
  ok(`${provider.label} 可用${info.displayName ? `（${info.displayName}）` : ''}${info.version ? `（${info.version}）` : ''}`);
} catch (err) {
  bad(describeProviderError(err));
  failed = true;
}

console.log('\n[GitHub]');
try {
  const github = new GitHubClient({ repo: config.github.repo, token: config.github.token, apiUrl: config.github.apiUrl });
  const repo = await github.request('GET', `/repos/${config.github.repo}`);
  ok(`${repo.full_name}（${repo.private ? '私有' : '公开'}，默认分支 ${repo.default_branch}）`);
  await github.request('GET', `/repos/${config.github.repo}/branches/${encodeURIComponent(config.github.baseBranch)}`);
  ok(`基线分支 ${config.github.baseBranch} 存在`);
  if (!config.github.token) {
    warn('没有设置 GITHUB_TOKEN：议题流水线（认领、修复、提 PR）不可用');
  } else {
    const res = await fetch(`${config.github.apiUrl}/user`, {
      headers: { Authorization: `Bearer ${config.github.token}`, 'User-Agent': 'redqueen-agent', Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`GITHUB_TOKEN 无效：GET /user → ${res.status}`);
    const me = await res.json();
    const scopes = (res.headers.get('x-oauth-scopes') || '').split(',').map((s) => s.trim()).filter(Boolean);
    ok(`token 账号：${me.login}（提交作者用 ${me.login} 和 noreply 邮箱）`);
    if (config.github.token.startsWith('github_pat_')) {
      warn('这是 fine-grained token：通常不能在别人组织的仓库里评论和提 PR，建议换成 classic token（勾 public_repo）');
    } else if (!scopes.some((s) => s === 'public_repo' || s === 'repo')) {
      bad(`classic token 缺少 public_repo 权限（当前：${scopes.join(', ') || '无'}）`);
      failed = true;
    } else {
      ok(`token 权限：${scopes.join(', ')}`);
    }
    // 写权限实测：故意发缺少必填字段的请求。权限够 → 422（参数错误，GitHub 上什么也不会产生）；不够 → 403 / 404
    const headers = { Authorization: `Bearer ${config.github.token}`, 'User-Agent': 'redqueen-agent', Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' };
    const [latest] = await github.request('GET', `/repos/${config.github.repo}/issues`, { query: { state: 'all', per_page: 1 } });
    for (const [label, url] of [
      ['议题评论（认领）', `/repos/${config.github.repo}/issues/${latest.number}/comments`],
      ['开 PR', `/repos/${config.github.repo}/pulls`],
    ]) {
      const probe = await fetch(`${config.github.apiUrl}${url}`, { method: 'POST', headers, body: '{}', signal: AbortSignal.timeout(20_000) });
      if (probe.status === 422) ok(`${label}：有权限（空请求按预期被拒为 422，未产生任何内容）`);
      else {
        bad(`${label}：没有权限（${probe.status} ${(await probe.text()).slice(0, 120)}）`);
        failed = true;
      }
    }
    if (repo.permissions?.push) ok('有仓库写权限：直接推分支到上游');
    else warn(`不是 ${config.github.repo} 的协作者：先 fork 到 ${me.login} 名下、从 fork 提 PR（维护者加为协作者后自动改为直推）`);
  }
} catch (err) {
  bad(err.message);
  failed = true;
}

console.log('\n[议题流水线]');
{
  const res = await run('git', ['--version'], { timeoutMs: 10_000 });
  if (res.code === 0) ok(res.stdout.trim());
  else {
    bad('找不到 git：工作区需要 git');
    failed = true;
  }
  const npm = await run('npm', ['--version'], { timeoutMs: 20_000 });
  if (npm.code === 0) ok(`npm ${npm.stdout.trim()}`);
  else {
    bad('找不到 npm：跑中台测试需要 npm');
    failed = true;
  }
  ok(`工作区：${config.issues.workDir}`);
  ok(`自动接单：${config.issues.autoClaim ? '开启' : '关闭'} · 认领前分拣：${config.issues.triage ? '开启' : '关闭'} · 每个议题最多 ${config.issues.coderMaxRounds} 轮工具调用、${config.issues.jobTimeoutMs / 60_000} 分钟`);
  if (config.issues.autoClaim && !config.ownerOpenId) warn('自动接单需要 OWNER_OPEN_ID（用来识别群里 @ 你的议题通报）');
}

console.log('\n[收信邮箱]');
{
  const reader = new MailReader({ mail: config.mail });
  if (!reader.configured) warn('没有配置 MAIL_IMAP_USER / MAIL_IMAP_PASSWORD：GreatRouter 不能自动登录');
  else {
    try {
      // 只登录、数一下最近的信，不显示任何邮件内容
      const list = await reader.recent({ limit: 5 });
      ok(`${config.mail.host} 登录成功，收件箱可读（最近 ${list.length} 封）`);
    } catch (err) {
      bad(`${config.mail.host}：${err.message}${/LOGIN/.test(err.message) ? '（检查邮箱设置里是否开启了 IMAP，密码要填客户端授权码）' : ''}`);
      failed = true;
    }
  }
}

console.log(failed ? '\n有检查未通过。\n' : '\n全部通过，可以 npm start。\n');
process.exit(failed ? 1 : 0);
