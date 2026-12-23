import fs from 'node:fs';
import path from 'node:path';

import { parseRepos } from './cc.js';

export const ROOT = path.resolve(import.meta.dirname, '..');
/** 运行数据（.env、会话、日志）所在目录；发版部署时代码目录和运行目录分开 */
export const RUNTIME_ROOT = path.resolve(process.env.REDQUEEN_RUNTIME_DIR || ROOT);

const bundledPrompt = path.join(ROOT, 'prompts', 'system.md');
const runtimePrompt = path.join(RUNTIME_ROOT, 'prompts', 'system.md');
export const DEFAULT_PROMPT_FILE = fs.existsSync(runtimePrompt) ? runtimePrompt : bundledPrompt;

export const PROVIDERS = ['claude', 'codex'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * 极简 .env 解析：避免为了一个文件引入 dotenv 依赖。
 * 支持 KEY=VALUE、# 注释、可选的单/双引号、CRLF、BOM。
 */
export function parseEnv(text) {
  const out = {};
  for (const rawLine of String(text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.startsWith('"') || value.startsWith("'")) {
      const quote = value[0];
      const end = value.indexOf(quote, 1);
      value = end > 0 ? value.slice(1, end) : value.slice(1);
    } else {
      const hash = value.indexOf(' #');
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    out[key] = value;
  }
  return out;
}

/**
 * 读 .env 填进环境变量。**.env 里出现的键以 .env 为准**，空值表示「不设置」（从环境里删掉）；
 * .env 里没写的键才沿用继承来的环境变量。
 *
 * 为什么不让继承的环境优先：父进程会注入同名变量。例如从 Claude Code 里启动时，
 * 环境里带着 CLAUDE_EFFORT=xhigh 和它自己的 ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN，
 * 会悄悄改掉 effort，甚至把 .env 里的官方 Key 发到别人的中转地址上。
 *
 * @returns {{parsed: object, overridden: string[]}} overridden：被 .env 覆盖掉的继承变量名（只给名字，不给值）
 */
export function loadDotEnv(file = path.join(RUNTIME_ROOT, '.env'), env = process.env) {
  if (!fs.existsSync(file)) return { parsed: {}, overridden: [] };
  const parsed = parseEnv(fs.readFileSync(file, 'utf8'));
  const overridden = [];
  for (const [k, v] of Object.entries(parsed)) {
    // 代理变量有大小写两种写法，.env 写了其中一种就两种一起管
    const keys = /_proxy$/i.test(k) ? [k.toUpperCase(), k.toLowerCase()] : [k];
    if (keys.some((key) => env[key] !== undefined && env[key] !== '' && env[key] !== v)) overridden.push(k);
    for (const key of keys) {
      if (v === '') delete env[key];
      else env[key] = v;
    }
  }
  return { parsed, overridden };
}

const bool = (v, fallback) => {
  if (v === undefined || v === '') return fallback;
  return ['1', 'true', 'yes', 'on', 'y'].includes(String(v).trim().toLowerCase());
};

const int = (v, fallback, { min = -Infinity, max = Infinity } = {}) => {
  const n = Number.parseInt(String(v ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

const str = (v, fallback = '') => {
  const s = String(v ?? '').trim();
  return s || fallback;
};

const list = (v) =>
  String(v || '')
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * 「23:00-09:30」（北京时间）→ { start, end, text }，start/end 是一天中的第几分钟，可以跨午夜。
 * 空 → null；格式不对 → undefined。
 */
export function parseHours(spec) {
  const s = str(spec);
  if (!s) return null;
  const m = /^(\d{1,2}):(\d{2})\s*[-–~～至]\s*(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) return undefined;
  const [h1, m1, h2, m2] = m.slice(1).map(Number);
  if (h1 > 23 || h2 > 23 || m1 > 59 || m2 > 59) return undefined;
  const start = h1 * 60 + m1;
  const end = h2 * 60 + m2;
  if (start === end) return undefined;
  const hhmm = (h, mm) => `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  return { start, end, text: `${hhmm(h1, m1)}–${hhmm(h2, m2)}` };
}

export const DEFAULT_SYSTEM_PROMPT = [
  '你是飞书里的 AI 助手 RedQueen（红皇后），负责维护实验室中台。',
  '回答使用简体中文，先给结论，再给必要的要点。',
  '不确定的内容明确说明，不要编造事实、链接或数据。',
].join('\n');

/** 人设优先级：prompts/system.md > SYSTEM_PROMPT 环境变量 > 内置默认 */
export function loadSystemPrompt({ file, envValue } = {}) {
  if (file) {
    try {
      if (fs.existsSync(file)) {
        const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
        if (text) return { text, source: 'file' };
      }
    } catch {
      /* 读不到就退到下一种来源 */
    }
  }
  const fromEnv = String(envValue || '').trim();
  if (fromEnv) return { text: fromEnv.replace(/\\n/g, '\n'), source: 'env' };
  return { text: DEFAULT_SYSTEM_PROMPT, source: 'default' };
}

/**
 * 把环境变量收敛成一份配置。返回 { config, errors }，errors 非空时不应启动。
 * 纯函数（只读 env 参数），方便单测。
 */
export function loadConfig(env = process.env) {
  const errors = [];

  const appId = str(env.FEISHU_APP_ID);
  const appSecret = str(env.FEISHU_APP_SECRET);
  if (!appId) errors.push('缺少 FEISHU_APP_ID（飞书开放平台 → 凭证与基础信息）');
  if (!appSecret) errors.push('缺少 FEISHU_APP_SECRET（飞书开放平台 → 凭证与基础信息）');
  if (appId && !appId.startsWith('cli_')) errors.push(`FEISHU_APP_ID 格式可疑："${appId}"，通常以 cli_ 开头`);

  const provider = str(env.CHAT_PROVIDER, 'claude').toLowerCase();
  if (!PROVIDERS.includes(provider)) errors.push(`CHAT_PROVIDER 必须是 ${PROVIDERS.join(' / ')}`);

  const claudeEffort = str(env.CLAUDE_EFFORT, 'low').toLowerCase();
  if (!EFFORTS.includes(claudeEffort)) errors.push(`CLAUDE_EFFORT 必须是 ${EFFORTS.join(' / ')}`);
  const codexEffort = str(env.CODEX_EFFORT, 'low').toLowerCase();
  if (!EFFORTS.includes(codexEffort)) errors.push(`CODEX_EFFORT 必须是 ${EFFORTS.join(' / ')}`);

  // Claude 凭据：官方 ANTHROPIC_API_KEY，或中转服务的 ANTHROPIC_AUTH_TOKEN（配 ANTHROPIC_BASE_URL）。
  // 两者都没有时 SDK 还会读 `ant auth login` 的本机登录，所以这里只提示不拦截
  const anthropicApiKey = str(env.ANTHROPIC_API_KEY);
  const anthropicAuthToken = str(env.ANTHROPIC_AUTH_TOKEN);
  if (anthropicApiKey && anthropicAuthToken) {
    errors.push('ANTHROPIC_API_KEY 和 ANTHROPIC_AUTH_TOKEN 只能填一个（官方 Key 或中转 token）');
  }

  const ccRepos = parseRepos(env.CC_REPOS);
  if (str(env.CC_REPOS) && ccRepos.length === 0) errors.push('CC_REPOS 格式应为「名字=目录」，多个用分号隔开，如 红皇后=D:\\RedQueen\\repo;中台=D:\\RedQueen\\cc\\portal');
  for (const r of ccRepos) if (!/^([A-Za-z]:[\\/]|[\\/])/.test(r.dir)) errors.push(`CC_REPOS 里「${r.name}」的目录要写绝对路径：${r.dir}`);

  const promptFile = str(env.SYSTEM_PROMPT_FILE)
    ? path.resolve(RUNTIME_ROOT, env.SYSTEM_PROMPT_FILE)
    : DEFAULT_PROMPT_FILE;
  const prompt = loadSystemPrompt({ file: promptFile, envValue: env.SYSTEM_PROMPT });

  const ownerOpenId = str(env.OWNER_OPEN_ID);
  if (ownerOpenId && !/^ou_[A-Za-z0-9_-]+$/.test(ownerOpenId)) {
    errors.push('OWNER_OPEN_ID 应以 ou_ 开头（私聊机器人发 /id 可以看到自己的 open_id）');
  }

  const peerUrl = str(env.WHITEQUEEN_URL);
  if (peerUrl) {
    try {
      const host = new URL(peerUrl).hostname;
      // token 是明文 Bearer：只允许发到本机
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) errors.push(`WHITEQUEEN_URL 只能是本机地址（如 http://127.0.0.1:8787），现在是 ${host}`);
    } catch {
      errors.push(`WHITEQUEEN_URL 不是合法地址：${peerUrl}`);
    }
    if (!str(env.PEER_TOKEN) || str(env.PEER_TOKEN).length < 24) errors.push('配置了 WHITEQUEEN_URL 时，PEER_TOKEN 必须填（至少 24 位随机串，两边 .env 一致）');
    if (!str(env.PEER_CHAT_ID).startsWith('oc_')) errors.push('配置了 WHITEQUEEN_URL 时，PEER_CHAT_ID 必须填（主人和两个机器人所在群的 chat_id，oc_ 开头）');
  }

  const offHours = parseHours(env.OFF_HOURS);
  if (offHours === undefined) errors.push(`OFF_HOURS 格式应为「23:00-09:30」（北京时间，可以跨午夜），现在是「${str(env.OFF_HOURS)}」`);

  const sessionFile = env.SESSION_FILE === undefined
    ? path.join(RUNTIME_ROOT, 'data', 'sessions.json')
    : (str(env.SESSION_FILE) ? path.resolve(RUNTIME_ROOT, env.SESSION_FILE) : '');

  const config = {
    appId,
    appSecret,
    feishuDomain: str(env.FEISHU_DOMAIN, 'https://open.feishu.cn').replace(/\/+$/, ''),
    botName: str(env.BOT_NAME, 'RedQueen'),
    ownerOpenId: /^ou_[A-Za-z0-9_-]+$/.test(ownerOpenId) ? ownerOpenId : '',

    provider,
    claude: {
      model: str(env.CLAUDE_MODEL, 'claude-sonnet-5-5'),
      effort: claudeEffort,
      maxTokens: int(env.CLAUDE_MAX_TOKENS, 64_000, { min: 1024, max: 128_000 }),
      // 安全分类器拒答时由服务端换模型重跑；off 关闭
      fallbacks: str(env.CLAUDE_FALLBACKS, 'default').toLowerCase() !== 'off',
      timeoutMs: int(env.CLAUDE_TIMEOUT_MS, 600_000, { min: 10_000 }),
      baseUrl: str(env.ANTHROPIC_BASE_URL),
      apiKey: anthropicApiKey,
      authToken: anthropicAuthToken,
      hasApiKey: Boolean(anthropicApiKey || anthropicAuthToken),
    },
    codex: {
      executable: str(env.CODEX_EXECUTABLE, 'codex'),
      model: str(env.CODEX_MODEL, 'gpt-6.2-sol'),
      quotaFallback: bool(env.CODEX_QUOTA_FALLBACK, false),
      cooldownMs: int(env.CODEX_QUOTA_COOLDOWN_SECONDS, 900, { min: 30, max: 86400 }) * 1000,
      effort: codexEffort,
      timeoutMs: int(env.CODEX_TIMEOUT_MS, 300_000, { min: 10_000 }),
    },

    systemPrompt: prompt.text,
    systemPromptSource: prompt.source,
    systemPromptFile: promptFile,

    sessionFile,
    maxHistoryMessages: int(env.MAX_HISTORY_MESSAGES, 0, { min: 0 }),
    sessionTtlMs: int(env.SESSION_TTL_MINUTES, 0, { min: 0 }) * 60_000,
    contextBudgetTokens: int(env.CONTEXT_BUDGET_TOKENS, 150_000, { min: 2_000 }),
    // 历史占到预算的百分之几时自动压缩（把较早的对话写成摘要）；0 = 不自动压缩，超预算只能从最老的丢
    contextCompactPercent: int(env.CONTEXT_COMPACT_PERCENT, 80, { min: 0, max: 100 }),
    maxToolRounds: int(env.MAX_TOOL_ROUNDS, 30, { min: 1, max: 200 }),

    groupRequireMention: bool(env.GROUP_REQUIRE_MENTION, true),
    allowedChatIds: list(env.ALLOWED_CHAT_IDS),

    stream: {
      enabled: bool(env.STREAM_ENABLED, true),
      intervalMs: int(env.STREAM_UPDATE_INTERVAL_MS, 350, { min: 100, max: 5000 }),
      printStep: int(env.STREAM_PRINT_STEP, 10, { min: 1, max: 100 }),
      printFrequencyMs: int(env.STREAM_PRINT_FREQUENCY_MS, 40, { min: 10, max: 1000 }),
    },
    showFooter: bool(env.SHOW_FOOTER, false),
    ownerUsageFooter: bool(env.OWNER_USAGE_FOOTER, true),

    tools: {
      enabled: bool(env.ENABLE_TOOLS, true),
      feishuDoc: bool(env.ENABLE_FEISHU_DOC_TOOL, true),
    },
    github: {
      repo: str(env.GITHUB_REPO, 'whunextgen/whunextgen.github.io'),
      // 中台源码在 nas-rewrite 孤儿分支上，main 是实验室官网
      baseBranch: str(env.GITHUB_BASE_BRANCH, 'nas-rewrite'),
      token: str(env.GITHUB_TOKEN),
      apiUrl: str(env.GITHUB_API_URL, 'https://api.github.com').replace(/\/+$/, ''),
    },
    // 中台 MCP：以主人本人的身份只读中台数据，只在主人私聊时可用
    clain: {
      url: str(env.CLAIN_MCP_URL, 'https://clain-finance.pages.dev/mcp'),
      token: str(env.CLAIN_MCP_TOKEN),
    },
    issues: {
      // 协助群里 @ 你、且议题「负责」是你时自动接单
      autoClaim: bool(env.AUTO_CLAIM, true),
      coordinationFile: path.join(RUNTIME_ROOT, 'data', 'rotation.json'),
      // 认领前先判断是否该改代码（业务事项不认领，只私聊告诉你）
      triage: bool(env.ISSUE_TRIAGE, true),
      // 群里 @ 你、要你本人去办的事（审批、确认、补材料……）私聊提醒你
      notifyTodos: bool(env.NOTIFY_TODOS, true),
      // 群里派来的议题开工（认领）时，在那条消息下回复一句「收到，已接手」
      groupAck: bool(env.GROUP_ACK, true),
      // 跟进自己开的 PR：审核意见返工、冲突重做、合并或关闭后结束
      prFollowUp: bool(env.PR_FOLLOWUP, true),
      prPollMs: int(env.PR_POLL_MINUTES, 10, { min: 2, max: 240 }) * 60_000,
      // 启动时补看停机期间的群消息（第一次启动没有记录时，往回看这么多小时）
      catchUpHours: int(env.CATCHUP_HOURS, 24, { min: 0, max: 72 }),
      // 定时读群：飞书不把别的机器人发的群消息实时推给她，中台通报、各家 agent 的消息只能这样拿到。0 关闭
      groupPollMs: (() => {
        const s = int(env.GROUP_POLL_SECONDS, 60, { min: 0, max: 3600 });
        return s === 0 ? 0 : Math.max(15, s) * 1000;
      })(),
      stateFile: path.join(RUNTIME_ROOT, 'data', 'state.json'),
      workDir: path.resolve(RUNTIME_ROOT, str(env.WORK_DIR, 'work')),
      jobsFile: path.join(RUNTIME_ROOT, 'data', 'jobs.json'),
      coderPromptFile: fs.existsSync(path.join(RUNTIME_ROOT, 'prompts', 'coder.md'))
        ? path.join(RUNTIME_ROOT, 'prompts', 'coder.md')
        : path.join(ROOT, 'prompts', 'coder.md'),
      coderMaxRounds: int(env.CODER_MAX_ROUNDS, 150, { min: 10, max: 400 }),
      rootTestTimeoutMs: int(env.ROOT_TEST_TIMEOUT_MINUTES, 60, { min: 1, max: 240 }) * 60_000,
      jobTimeoutMs: int(env.JOB_TIMEOUT_MINUTES, 210, { min: 5, max: 600 }) * 60_000,
    },

    // 代主人回复：群里有人 @ 主人要办事时，她自己查清楚、直接在群里回复，再私聊告诉主人
    delegate: {
      // 这些机器人（app_id，如中台「正则」）@ 主人时代回复
      appIds: list(env.DELEGATE_APP_IDS),
      // 所有人（群成员、任何机器人）@ 主人都代回复
      everyone: bool(env.DELEGATE_EVERYONE, false),
      // 非工作时间（北京时间）：有要主人办的事时不查，直接在群里回「已通知」，再私聊主人
      offHours: offHours || null,
      promptFile: fs.existsSync(path.join(RUNTIME_ROOT, 'prompts', 'delegate.md'))
        ? path.join(RUNTIME_ROOT, 'prompts', 'delegate.md')
        : path.join(ROOT, 'prompts', 'delegate.md'),
      maxRounds: int(env.DELEGATE_MAX_ROUNDS, 20, { min: 1, max: 100 }),
    },
    redemptionNotices: {
      enabled: bool(env.CLAIN_REDEMPTION_NOTICES, false),
      chatId: bool(env.CLAIN_REDEMPTION_NOTICES, false) ? str(env.PEER_CHAT_ID) : '',
      stateFile: path.join(RUNTIME_ROOT, 'data', 'redemption-notices.json'),
    },
    // 白皇后（集群）：问题发进「主人 + 两个机器人」的群里，再经本机端口交给她；她在群里回复
    peer: {
      chatId: str(env.PEER_CHAT_ID),
      url: str(env.WHITEQUEEN_URL).replace(/\/+$/, ''),
      token: str(env.PEER_TOKEN),
      // 白皇后改集群的命令要主人审批，等得久一点
      timeoutMs: int(env.PEER_TIMEOUT_MINUTES, 30, { min: 1, max: 240 }) * 60_000,
    },

    // 远程 Claude Code：主人私聊 /cc 开 后，私聊消息交给本机的 Claude Code（见 cc.js）
    cc: {
      repos: ccRepos,
      // 留空时自动找 VS Code 插件自带的 claude.exe
      executable: str(env.CC_EXECUTABLE),
      model: str(env.CC_MODEL),
      // 权限模式：auto = 由 Claude Code 自带的分类器判断放行或拒绝，不再每条命令都问主人；
      // acceptEdits = 改文件免批、其余命令都要主人批（旧默认）。其余取值见 cc.js 的 PERMISSION_MODES
      permissionMode: str(env.CC_PERMISSION_MODE, 'auto'),
      approvalTimeoutMs: int(env.CC_APPROVAL_MINUTES, 30, { min: 1, max: 720 }) * 60_000,
      timeoutMs: int(env.CC_TIMEOUT_MINUTES, 180, { min: 5, max: 1440 }) * 60_000,
      stateFile: path.join(RUNTIME_ROOT, 'data', 'cc.json'),
    },

    // 收信邮箱（IMAP，只读）：GreatRouter 用邮箱验证码登录，验证码从这里取（见 mail.js）
    // 密码填邮箱的「客户端授权码」，不是登录密码；变量名带 PASSWORD，childEnv 不会把它传给子进程
    mail: {
      host: str(env.MAIL_IMAP_HOST, 'imap.126.com'),
      port: int(env.MAIL_IMAP_PORT, 993, { min: 1, max: 65535 }),
      user: str(env.MAIL_IMAP_USER),
      password: str(env.MAIL_IMAP_PASSWORD),
    },

    // GreatRouter 账户：用邮箱验证码自动登录（验证码从上面的收信邮箱取），看 key 和用量（见 greatrouter.js）
    greatrouter: {
      baseUrl: str(env.GREATROUTER_URL, 'https://www.greatrouter.com').replace(/\/+$/, ''),
      email: str(env.GREATROUTER_EMAIL) || str(env.MAIL_IMAP_USER),
      // 每隔多久检查一次登录令牌还能不能用（顺便量它多久失效）；0 关闭
      checkMs: int(env.GREATROUTER_CHECK_MINUTES, 60, { min: 0, max: 1440 }) * 60_000,
      // 两次自动登录至少隔几分钟，免得出错时一直往邮箱发验证码
      loginCooldownMs: int(env.GREATROUTER_LOGIN_COOLDOWN_MINUTES, 10, { min: 1, max: 1440 }) * 60_000,
      codeTimeoutMs: 180_000,
      codeIntervalMs: 10_000,
      stateFile: path.join(RUNTIME_ROOT, 'data', 'greatrouter.json'),
      // 主账户 OAuth 授权（greatrouter-oauth.js）：管别人的 key（建、调上限、停用）要用官方 /api/v1，只有主账户能做。
      // 授权码流程要在浏览器里登录一次，红皇后在本机这个端口等回调；授权结果存在下面这个文件里，之后自己续期。
      oauthPort: int(env.GREATROUTER_OAUTH_PORT, 18790, { min: 1024, max: 65535 }),
      oauthStateFile: path.join(RUNTIME_ROOT, 'data', 'greatrouter-oauth.json'),
      oauthTimeoutMs: int(env.GREATROUTER_OAUTH_MINUTES, 15, { min: 1, max: 120 }) * 60_000,
      // 研究单元 API key 对账（unitkeys.js）：每隔几分钟按中台累计换得调 key 上限、给新研究单元建 key；0 关闭。要配中台 MCP
      syncMs: int(env.GREATROUTER_SYNC_MINUTES, 0, { min: 0, max: 1440 }) * 60_000,
      // 个人老 key 花到上限的百分之几私聊提醒
      nearCap: int(env.GREATROUTER_NEAR_CAP_PERCENT, 90, { min: 1, max: 100 }) / 100,
      unitStateFile: path.join(RUNTIME_ROOT, 'data', 'unit-keys.json'),
      // 研究单元 key 变动（换上限、建新 key、谁收到了私聊）通报到哪个群；默认用协作群
      unitChatId: str(env.UNIT_KEY_CHAT_ID) || str(env.PEER_CHAT_ID),
    },

    // 私聊设置：主动私聊默认对所有人开放（可禁止）、别人的私聊默认不回（见 contacts.js）
    contactsFile: path.join(RUNTIME_ROOT, 'data', 'contacts.json'),

    concurrency: int(env.MAX_CONCURRENCY, 3, { min: 1, max: 20 }),
    rateLimit: {
      enabled: bool(env.RATE_LIMIT_ENABLED, true),
      perMinute: int(env.RATE_LIMIT_PER_MINUTE, 6, { min: 0 }),
      globalPerMinute: int(env.RATE_LIMIT_GLOBAL_PER_MINUTE, 30, { min: 0 }),
      ownerBypass: bool(env.RATE_LIMIT_OWNER_BYPASS, true),
      noticeCooldownMs: int(env.RATE_LIMIT_NOTICE_COOLDOWN_SECONDS, 45, { min: 0 }) * 1000,
    },
    logLevel: str(env.LOG_LEVEL, 'info').toLowerCase(),
  };

  return { config, errors };
}

/** 当前后端的一行描述，用于启动横幅、/服务 和卡片页脚 */
export function providerLabel(config) {
  if (config.provider === 'codex') return `Codex ${config.codex.model}（${config.codex.effort}）`;
  const main = 'Claude ' + config.claude.model + '（' + config.claude.effort + '）';
  if (config.codex?.quotaFallback) return main + ' · 额度备用 Codex ' + config.codex.model + '（' + config.codex.effort + '）';
  return main;
}
