import { Continuity } from './continuity.js';
import { ROUTER_POLICY } from './greatrouter.js';
import { Recall } from './recall.js';
import * as Lark from '@larksuiteoapi/node-sdk';
import path from 'node:path';

import { loadConfig, loadDotEnv, providerLabel, RUNTIME_ROOT } from './config.js';
import { createLogger, useLogFile } from './logger.js';
import { FeishuClient } from './feishu.js';
import { GitHubClient } from './github.js';
import { applyProxyFromEnv, redactProxy } from './proxy.js';
import { createProvider } from './providers/index.js';
import { createToolRegistry } from './tools.js';
import { SessionStore } from './sessions.js';
import { AgentBot } from './bot.js';
import { IssueAgent } from './issues.js';
import { ClainMcp } from './clain.js';
import { RedemptionNotices } from './redemption-notices.js';
import { Workspace } from './workspace.js';
import { UsageMeter } from './usage.js';
import { DelegateAgent } from './delegate.js';
import { ClaudeCodeBridge } from './cc.js';
import { MailReader } from './mail.js';
import { GreatRouterClient } from './greatrouter.js';
import { GreatRouterOAuth } from './greatrouter-oauth.js';
import { UnitKeySync } from './unitkeys.js';
import { MemberQuota } from './member-quota.js';
import { Contacts } from './contacts.js';

function banner(config, tools) {
  const promptSource = {
    file: `${path.relative(process.cwd(), config.systemPromptFile) || config.systemPromptFile}（热更新）`,
    env: '来自 SYSTEM_PROMPT',
    default: '内置默认',
  }[config.systemPromptSource];
  console.log([
    '',
    '  ┌───────────────────────────────────────────────┐',
    '  │   RedQueen · 红皇后                            │',
    '  └───────────────────────────────────────────────┘',
    `  模型      ${providerLabel(config)}`,
    `  流式卡片  ${config.stream.enabled ? '开启' : '关闭'}`,
    `  工具      ${tools.names.join(', ') || '无'}`,
    `  中台仓库  ${config.github.repo}（基线分支 ${config.github.baseBranch}）`,
    `  中台 MCP  ${config.clain.token ? '只读（仅主人私聊）' : '未配置'}`,
    `  代回复    ${!config.ownerOpenId ? '未配置' : config.delegate.everyone ? '开启（所有人）' : config.delegate.appIds.length ? `开启（${config.delegate.appIds.length} 个机器人）` : '未配置'}`,
    `  非工作时间 ${config.delegate.offHours && config.ownerOpenId ? `${config.delegate.offHours.text}（北京时间，只回「已通知」）` : '未设置'}`,
    `  白皇后    ${config.peer.url ? config.peer.url : '未配置'}`,
    `  GreatRouter ${config.greatrouter.email && config.mail.user && config.mail.password ? '已配置（/gr）' : '未配置（MAIL_IMAP_USER / MAIL_IMAP_PASSWORD）'}`,
    `  Claude Code ${config.cc.repos.length ? `可接入（/cc 开）：${config.cc.repos.map((r) => r.name).join('、')}` : '未配置（CC_REPOS）'}`,
    `  议题流水线 ${config.github.token ? (config.issues.autoClaim ? '开启（自动接单）' : '开启（仅 /修复）') : '未启用（缺 GITHUB_TOKEN）'}`,
    `  人设      ${promptSource}`,
    '',
  ].join('\n'));
}

async function main() {
  const { overridden } = loadDotEnv();
  const proxy = applyProxyFromEnv();
  const { config, errors } = loadConfig();
  if (errors.length > 0) {
    console.error('\n配置不完整：');
    for (const e of errors) console.error(`  ✖ ${e}`);
    console.error('\n请复制 .env.example 为 .env 并填写后重试。\n');
    process.exit(1);
  }

  const log = createLogger(config.logLevel, 'main');
  useLogFile(path.join(RUNTIME_ROOT, 'logs', 'agent.log'));
  log.info(`进程启动（pid=${process.pid}，Node ${process.version}，${process.platform}）`);
  if (overridden.length) log.info(`.env 覆盖了继承的环境变量：${overridden.join(', ')}`);
  log.info(proxy ? `代理：${redactProxy(proxy.proxy)}（飞书直连）` : '代理：未配置（国内网络下 Claude 接口会返回 403，见 .env 的 HTTPS_PROXY）');
  if (config.provider === 'claude' && !config.claude.hasApiKey) {
    log.warn('没有设置 ANTHROPIC_API_KEY：将尝试使用本机 `ant auth login` 的登录凭据');
  }

  const feishu = new FeishuClient({
    appId: config.appId,
    appSecret: config.appSecret,
    domain: config.feishuDomain,
    logger: log.child('feishu'),
  });
  feishu.recall = new Recall(feishu, config, path.join(RUNTIME_ROOT, 'data', 'recall.json'), log.child('recall'));
  feishu.continuity = new Continuity({
    api:feishu, config, log:log.child('continuity'), file:path.join(RUNTIME_ROOT,'data','continuity.json'),
    rules:ROUTER_POLICY,
  });
  const github = new GitHubClient({ repo: config.github.repo, token: config.github.token, apiUrl: config.github.apiUrl });
  const provider = createProvider(config, { logger: log, modeFile: path.join(RUNTIME_ROOT, 'data', 'model-mode.txt') });
  const meter = new UsageMeter({ file: path.join(RUNTIME_ROOT, 'data', 'usage.json'), logger: log.child('usage') });
  const clain = new ClainMcp({ url: config.clain.url, token: config.clain.token });
  clain.work = feishu.continuity;
  const tools = createToolRegistry({ config, feishu, github, clain, logger: log.child('tools') });
  const redemptionNotices = new RedemptionNotices({
    ...config.redemptionNotices, clain, feishu, peer: config.peer, logger: log.child('redemption-notices'),
  });
  banner(config, tools);

  const sessions = new SessionStore({
    maxMessages: config.maxHistoryMessages,
    ttlMs: config.sessionTtlMs,
    file: config.sessionFile,
  });
  if (sessions.size > 0) log.info(`已恢复 ${sessions.size} 个会话的上下文`);

  const workspace = new Workspace({
    root: config.issues.workDir,
    repo: config.github.repo,
    baseBranch: config.github.baseBranch,
    token: config.github.token,
    logger: log.child('workspace'),
  });
  workspace.reservations = branch => github.reservedMigrations(config.github.baseBranch,branch);
  const delegate = new DelegateAgent({ config, provider: meter.wrap(provider, 'delegate'), tools, feishu, logger: log.child('delegate') });
  const issues = new IssueAgent({ config, clain, github, provider: meter.wrap(provider, 'issues'), feishu, workspace, delegate, logger: log.child('issues') });
  if (!issues.ready) log.warn('没有设置 GITHUB_TOKEN：议题流水线（认领、修复、提 PR）不可用');
  else if (!config.ownerOpenId) log.warn('没有设置 OWNER_OPEN_ID：无法识别群里指派给你的议题，只能用 /修复 手动触发（也需要 OWNER_OPEN_ID）');

  const cc = new ClaudeCodeBridge({ config, quota: provider.quota, logger: log.child('cc') });
  if (cc.available) log.info(`远程 Claude Code：${cc.active ? `已接入（${cc.repo().name}）` : '未接入'}，可选仓库 ${cc.repos.map((r) => r.name).join('、')}`);
  const mail = new MailReader({ mail: config.mail, logger: log.child('mail') });
  // 红皇后主动私聊主人的文字消息，也记进主人私聊的上下文：主人回一句「1.是」时，模型才知道在答什么
  feishu.onSent = ({ receiveIdType, receiveId, msgType, content, remember, data }) => {
    if (receiveIdType !== 'open_id' || receiveId !== config.ownerOpenId || msgType !== 'text' || remember === false || !data?.chat_id) return;
    sessions.appendOutbound(data.chat_id, typeof content === 'string' ? JSON.parse(content).text : content?.text);
  };
  const notifyOwner = config.ownerOpenId
    ? (text, opts = {}) => feishu.sendMessage('open_id', config.ownerOpenId, { msgType: 'text', content: { text }, ...opts }).catch((err) => log.warn(`私聊主人失败：${err.message}`))
    : null;
  // 私聊名单：谁能收她的私聊、谁私聊她会回复（默认都不，主人除外）；/私聊 命令维护
  const contacts = new Contacts({ stateFile: config.contactsFile, logger: log.child('contacts') });
  // 私聊研究单元负责人：中台给的是 union_id（跨应用不变），没有就退 open_id。
  // 主动私聊默认对所有人开放，被 /私聊 禁止的人不发，只把这件事写进群里的通报。
  // 两个编号都不行时（中台存的是别的应用发的 open_id，飞书报 99992361），按姓名到机器人所在的群里找一次。
  // 带完整 key 的消息不进对话上下文（remember: false）。
  const dmUser = async (owner, text) => {
    if (!contacts.canDm(owner?.name)) throw new Error(owner?.name ? '已被禁止私聊' : '不知道负责人姓名');
    const tries = [];
    if (owner?.union_id) tries.push(['union_id', owner.union_id]);
    if (owner?.open_id) tries.push(['open_id', owner.open_id]);
    let lastErr;
    for (const [type, id] of tries) {
      try { return await feishu.sendMessage(type, id, { msgType: 'text', content: { text }, remember: false }); }
      catch (err) { lastErr = err; }
    }
    if (owner?.name) {
      const r = await feishu.findMemberByName(owner.name).catch((err) => ({ error: err.message }));
      if (r.hit) {
        try { return await feishu.sendMessage('open_id', r.hit.open_id, { msgType: 'text', content: { text }, remember: false }); }
        catch (err) { lastErr = err; }
      } else {
        lastErr = new Error(`${lastErr ? `${lastErr.message}；` : ''}按姓名也没找到：${r.error}`);
      }
    }
    throw lastErr || new Error('不知道负责人的飞书编号');
  };
  // 主账户 OAuth（greatrouter-oauth.js）：授权一次，之后用官方 /api/v1 管研究单元的 key
  const grOauth = new GreatRouterOAuth({
    baseUrl: config.greatrouter.baseUrl,
    port: config.greatrouter.oauthPort,
    stateFile: config.greatrouter.oauthStateFile,
    timeoutMs: config.greatrouter.oauthTimeoutMs,
    logger: log.child('greatrouter-oauth'),
    notify: notifyOwner,
  });
  const gr = new GreatRouterClient({ ownerOpenId: config.ownerOpenId, gr: config.greatrouter, mail, oauth: grOauth, logger: log.child('greatrouter'), notify: notifyOwner });
  // 研究单元 API key 对账：按中台累计换得调 key 上限、给新研究单元建 key；个人老 key 只盯着（见 unitkeys.js）
  const unitKeys = new UnitKeySync({
    gr,
    clain,
    logger: log.child('unitkeys'),
    notify: notifyOwner,
    dm: dmUser,
    // key 变动（换上限、建新 key、私聊了谁）通报到群里，主人能看到通知了谁
    announce: config.greatrouter.unitChatId
      ? (text) => feishu.sendMessage('chat_id', config.greatrouter.unitChatId, { msgType: 'text', content: { text } })
      : null,
    intervalMs: config.greatrouter.syncMs,
    nearCap: config.greatrouter.nearCap,
    stateFile: config.greatrouter.unitStateFile,
  });
  if (gr.configured) {
    const ms = config.greatrouter.syncMs;
    const sync = unitKeys.enabled && ms
      ? `每 ${ms >= 3_600_000 ? `${ms / 3_600_000} 小时` : `${ms / 60_000} 分钟`}一次（北京时间 00:00 起算）`
      : '未开启';
    log.info(`GreatRouter：${gr.loggedIn ? '已登录' : '未登录（私聊发 /gr 登录）'}；研究单元 key 对账${sync}`);
    gr.start();
    unitKeys.start();
  }
  const memberQuota = new MemberQuota({ gr, clain, contacts, feishu, file: path.join(RUNTIME_ROOT, 'data', 'quota-bindings.json') });
  const bot = new AgentBot({ config, feishu, provider: meter.wrap(provider, 'chat'), tools, sessions, issues, usage: meter, cc, gr, unitKeys, memberQuota, contacts, logger: log.child('bot') });
  await bot.start();

  const eventDispatcher = new Lark.EventDispatcher({}).register({
    'im.message.receive_v1': async (data) => {
      void bot.onEvent(data);
      return { code: 0 }; // 立即 ack，处理在后台进行
    },
    // 订阅了但用不到的轻量事件：注册空处理器，避免 SDK 刷 "no handle" 警告
    'im.message.reaction.created_v1': async () => ({}),
    'im.message.reaction.deleted_v1': async () => ({}),
    'im.message.message_read_v1': async () => ({}),
  });

  const wsClient = new Lark.WSClient({
    appId: config.appId,
    appSecret: config.appSecret,
    domain: config.feishuDomain,
    loggerLevel: config.logLevel === 'debug' ? Lark.LoggerLevel.debug : Lark.LoggerLevel.info,
  });

  log.info('正在建立飞书长连接（WebSocket）…');
  await wsClient.start({ eventDispatcher });
  log.info('已连接。在飞书里私聊机器人，或在群里 @ 它开始对话。');
  // 续做被打断的任务、定时跟进 PR、补看停机期间的群消息
  issues.start().catch((err) => log.warn(`议题流水线后台任务启动失败：${err.message}`));
  if (redemptionNotices.start()) log.info('GPU 卡时兑换通报已启动，每分钟核对中台');
  else if (config.redemptionNotices.enabled) log.warn('兑换通报缺少 Hive 群或中台配置');

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`收到 ${signal}，正在退出…`);
    redemptionNotices.stop();
    bot.shutdown();
    setTimeout(() => process.exit(0), 500);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => log.error('未处理的 Promise 异常：', reason));
  process.on('uncaughtException', (err) => log.error('未捕获异常：', err));
}

main().catch((err) => {
  console.error('启动失败：', err);
  process.exit(1);
});
