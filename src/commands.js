/**
 * 斜杠命令注册表：唯一事实来源。/帮助 和参数解析都从这里生成。
 * 命令只做固定的「看」，不调用模型；未知的 /xxx 直接回提示，不丢给模型编一份假命令表。
 */
export const LEVEL = {
  PUBLIC: 'public', // 所有人
  ADMIN: 'admin', // OWNER_OPEN_ID 本人（私聊或群里都算）
};

const DEFS = [
  { name: 'unitQuota', aliases: ['/查询额度'], level: LEVEL.PUBLIC, usage: '/查询额度 [研究单元编号]', desc: '仅私聊查询本人所在研究单元的 API 额度，不需要发送 Key', args: true },
  { name: 'worklist', aliases: ['/待办'], level: LEVEL.ADMIN, usage: '/待办', desc: '管理员私聊 查看实际任务、异常和待跟进事项，支持添加、更新、完成', args: true },
  { name: 'facts', aliases: ['/记忆'], level: LEVEL.ADMIN, usage: '/记忆', desc: '管理员私聊 查看已确认事实和近期事件', args: true },
  { name: 'remember', aliases: ['/记住'], level: LEVEL.ADMIN, usage: '/记住', desc: '管理员私聊 名称=内容 [7天]，同名替换，默认 90 天', args: true },
  { name: 'forget', aliases: ['/忘记'], level: LEVEL.ADMIN, usage: '/忘记', desc: '管理员私聊 名称，删除同名事实', args: true },
  { name: 'recall', aliases: ['/撤回', '/撤回上一条'], level: LEVEL.ADMIN,
    usage: '/撤回 [数量或消息链接]', desc: '回复原消息发 /撤回，或 /撤回上一条、/撤回 3。群里请只 @我，结果私发管理员。', args: true },
  { name: 'help', aliases: ['/帮助', '/help', '/h', '/?'], level: LEVEL.PUBLIC, usage: '/帮助', desc: '查看用法和命令' },
  { name: 'reset', aliases: ['/new', '/clear', '/清空', '/新对话'], level: LEVEL.PUBLIC, usage: '/new', desc: '清空本会话的上下文（整个清掉；只想压缩用 /压缩）' },
  { name: 'compact', aliases: ['/压缩', '/compact'], level: LEVEL.PUBLIC, usage: '/压缩 [要重点保留的内容]', desc: '把较早的对话压缩成摘要，最近几轮原样保留（和 Claude Code 的 /compact 一样）', args: true },
  { name: 'context', aliases: ['/上下文', '/context', '/ctx'], level: LEVEL.PUBLIC, usage: '/上下文', desc: '看当前对话占了多少上下文' },
  { name: 'id', aliases: ['/id'], level: LEVEL.PUBLIC, usage: '/id', desc: '查看 chat_id 和自己的 open_id' },
  { name: 'model', aliases: ['/模型', '/model'], level: LEVEL.PUBLIC, usage: '/模型 [auto|claude|codex]', desc: '查看模型，切换仅限管理员私聊', args: true },
  { name: 'service', aliases: ['/服务', '/status'], level: LEVEL.ADMIN, usage: '/服务', desc: '机器人运行状态' },
  { name: 'fix', aliases: ['/修复', '/fix', '/修'], level: LEVEL.ADMIN, usage: '/修复 <议题号> [强制|演练]', desc: '认领并修复一个议题，提 PR；演练只改不提交', args: true },
  { name: 'usage', aliases: ['/用量', '/usage', '/cost'], level: LEVEL.ADMIN, usage: '/用量', desc: 'API 用量和估算费用（今天、近 7 天、本月、累计）' },
  { name: 'jobs', aliases: ['/任务', '/jobs'], level: LEVEL.ADMIN, usage: '/任务', desc: '议题修复任务的进度' },
  {
    name: 'cc',
    aliases: ['/cc', '/claude'],
    level: LEVEL.ADMIN,
    usage: '/cc [开 [仓库]|关|状态|切 <仓库>|新|停|批|不批 [原因]]',
    desc: '私聊接入本机 Claude Code 改代码：开了以后私聊消息交给它，跑命令要你批',
    args: true,
  },
  {
    name: 'gr',
    aliases: ['/gr', '/greatrouter'],
    level: LEVEL.ADMIN,
    usage: '/gr [状态|登录|授权|对账|原始|降额 单元编号 金额]',
    desc: 'GreatRouter 账户：登录状态、各个 key 的额度和已花金额；登录 用邮箱验证码自动登录；授权 一次性授权主账户（管研究单元的 key 用）；对账 仅自动增加额度；降额 单元编号 金额 仅限管理员本人私聊或 Hive；原始 看官方接口的原始返回',
    args: true,
  },
  {
    name: 'dm',
    aliases: ['/私聊', '/dm'],
    level: LEVEL.ADMIN,
    usage: '/私聊 [禁止|恢复|回复 <名字>]',
    desc: '主动私聊默认开放（禁止 <名字> 可关）；普通私聊默认不回（回复 <名字> 可开），/查询额度 单独核验。无参数查看设置',
    args: true,
  },
];

/** /cc 的子命令：中英文都认 */
export const CC_ACTIONS = {
  on: ['开', '打开', '开启', '接入', 'on'],
  off: ['关', '关闭', '断开', 'off'],
  status: ['状态', 'status'],
  switch: ['切', '切换', '换', 'switch', 'use'],
  new: ['新', '新会话', 'new', 'reset'],
  stop: ['停', '停止', '中断', 'stop'],
  allow: ['批', '批准', '允许', '同意', 'y', 'yes', 'ok'],
  deny: ['不批', '拒绝', '不行', 'n', 'no'],
};

export function ccAction(word = '') {
  const w = String(word).toLowerCase();
  if (!w) return 'status';
  return Object.entries(CC_ACTIONS).find(([, words]) => words.includes(w))?.[0] || '';
}

/** /gr 的子命令 */
export const GR_ACTIONS = {
  status: ['状态', 'status', 'key', 'keys'],
  login: ['登录', 'login'],
  auth: ['授权', 'auth', 'oauth', '授权主账户'],
  sync: ['对账', 'sync'],
  raw: ['原始', 'raw', '接口'],
};

export function grAction(word = '') {
  const w = String(word).toLowerCase();
  if (!w) return 'status';
  return Object.entries(GR_ACTIONS).find(([, words]) => words.includes(w))?.[0] || '';
}

const BY_ALIAS = new Map();
for (const def of DEFS) {
  for (const alias of def.aliases) BY_ALIAS.set(alias.toLowerCase(), def);
}

/** 全角斜杠、全角空格、句末标点都不该让命令失效 */
export function normalizeCommandText(text) {
  let s = String(text ?? '').replace(/^\uFEFF/, '').trim();
  s = s.replace(/^／/, '/');
  s = s.replace(/\u3000/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/[。．.!！?？，,、;；]+$/, '');
  return s;
}

/**
 * @returns {null | {name:string, level:string, usage:string, desc:string, args:string[], error?:string}}
 */
export function parseCommand(text) {
  const s = normalizeCommandText(text);
  if (!s.startsWith('/')) return null;
  const tokens = s.split(' ');
  const def = BY_ALIAS.get(tokens[0].toLowerCase());
  if (!def) return null;
  const args = tokens.slice(1);
  const base = { name: def.name, level: def.level, usage: def.usage, desc: def.desc, args };
  if (args.length > 0 && !def.args) return { ...base, error: `用法：${def.usage}` };
  return base;
}

/**
 * 「像命令但没认出来」：`/帮主`、`/foo`。
 * 刻意保守：只认单个词，带路径分隔符或点号的不算（`/etc/hosts 是什么` 是提问）。
 */
export function looksLikeUnknownCommand(text) {
  const s = normalizeCommandText(text);
  if (!s.startsWith('/')) return false;
  const tokens = s.split(' ');
  if (tokens.length !== 1) return false;
  if (BY_ALIAS.has(tokens[0].toLowerCase())) return false;
  return !/[/.\\]/.test(tokens[0].slice(1));
}

export function commandGroups({ admin = false } = {}) {
  const pick = (level) => DEFS.filter((d) => d.level === level).map(({ usage, desc }) => ({ usage, desc }));
  const groups = [{ title: '通用', commands: pick(LEVEL.PUBLIC) }];
  if (admin) groups.push({ title: '管理员', commands: pick(LEVEL.ADMIN) });
  return groups;
}
