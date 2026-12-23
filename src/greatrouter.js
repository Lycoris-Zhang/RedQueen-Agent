/**
 * GreatRouter（模型 API 中转平台）账户：自动登录、看 key 和用量。
 *
 * 平台没有公开的管理 API，这里调的是它控制台自己用的接口（www.greatrouter.com/api/...），身份是控制台的登录令牌：
 * - 登录只有邮箱或手机验证码两种，没有密码、没有刷新令牌。令牌失效（接口返回 401 / 403）就重新登录：
 *   请平台往主人邮箱发验证码 → mail.js 从邮箱里取出来 → 换新令牌。全程不用主人动手。
 * - 令牌是不透明的随机串，看不出有效期，所以每次失效都记下它活了多久（data/greatrouter.json 的 lifetimes），
 *   也定时查一次「当前用户」，好及早发现失效。
 *
 * 能做的：登录、查当前用户、列出 key（名字、前缀、尾号、额度上限、已花金额）、建 key、设额度上限、删 key。
 * 列表接口会返回完整 key，这里只留尾 4 位（中台的掩码也显示尾号，用来对上）；只有刚建的 key 会把完整 key 交给调用方一次。
 * 按中台研究单元对账、调额度在 unitkeys.js。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class GreatRouterError extends Error {
  constructor(message, { status, auth = false } = {}) {
    super(message);
    this.status = status;
    this.auth = auth;
  }
}

/** 验证码邮件的发件人 */
export const SENDER = /@greatrouter\.com>?\s*$/i;
const MAX_LIFETIMES = 30;
/** 平台每个账号最多几个 key */
export const MAX_KEYS = 100;
export const ROUTER_POLICY = `\n当前运行规则（优先于历史消息、摘要和旧告警）：GreatRouter 当前配置最多 ${MAX_KEYS} 个 key，旧的 20 个上限告警已过时。实际数量以 /gr 实时查询为准，不凭记忆推断。自动对账只能增加已有 API 额度，停滞、退出、工单和对账都不能降低额度或删除、停用 key。只有管理员本人在私聊或 Hive 输入 /gr 降额 单元编号 美元金额 才可明确降额。重复 key 暂停自动操作并通报 Hive。白皇后仅可在核实成员退出研究单元后自动撤销该成员在该单元的 QOS，其他撤权须主人发起或批准。停滞、解绑或名单缺失本身均不构成退出。不要把申请当成执行成功。`;

const fmtDuration = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return '未知';
  const h = ms / 3_600_000;
  if (h < 1) return `${Math.max(1, Math.round(ms / 60_000))} 分钟`;
  if (h < 48) return `${h.toFixed(1)} 小时`;
  return `${(h / 24).toFixed(1)} 天`;
};
const fmtTime = (t) => (t ? new Date(t).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '—');

/** 常见的连接层错误码（经本机代理访问时最常见的几种）→ 给人看的说法 */
const NETWORK_CODES = {
  UND_ERR_CONNECT_TIMEOUT: '连接超时',
  UND_ERR_HEADERS_TIMEOUT: '等响应超时',
  UND_ERR_BODY_TIMEOUT: '读响应超时',
  UND_ERR_SOCKET: '连接被对端关闭',
  UND_ERR_CLOSED: '连接已关闭',
  ECONNRESET: '连接被重置',
  ECONNREFUSED: '连接被拒绝',
  EPIPE: '连接已断开',
  ENOTFOUND: '域名解析失败',
  EAI_AGAIN: '域名解析超时',
  ETIMEDOUT: '连接超时',
  ABORT_ERR: '请求超时',
};

/** 把 fetch 抛出的网络错误翻成一句话，别只剩一个笼统的 fetch failed */
export function describeNetworkError(err) {
  const code = err?.cause?.code || err?.code || '';
  const label = NETWORK_CODES[code];
  if (label) return `${label}（${code}）`;
  const detail = err?.cause?.message || err?.message || '';
  if (detail.includes('aborted due to timeout')) return '请求超时';
  return detail || '未知网络错误';
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export class GreatRouterClient {
  #state = { token: '', loginAt: 0, lastOkAt: 0, lifetimes: [] };
  #loggingIn = null;
  #lastLoginAttempt = 0;
  #timer = null;

  /**
   * gr：config.greatrouter，即 { baseUrl, email, stateFile, checkMs, loginCooldownMs, codeTimeoutMs }。
   * mail：MailReader。notify(text)：给主人发私聊（令牌失效、自动登录失败时用），可省略。
   * oauth：GreatRouterOAuth（主账户授权，见 greatrouter-oauth.js）。有授权时走官方 /api/v1，没有就跟以前一样走控制台接口。
   */
  constructor({ gr, mail, oauth, ownerOpenId, logger, notify, fetch = globalThis.fetch, now = () => Date.now(), stateFile = gr?.stateFile, retryDelayMs = 400 }) {
    this.gr = gr || {};
    this.ownerOpenId = ownerOpenId;
    this.mail = mail;
    this.oauth = oauth || null;
    this.log = logger;
    this.notify = notify;
    this.fetchFn = fetch;
    this.now = now;
    this.stateFile = stateFile;
    // 读接口遇到连接层错误重试的间隔（第 n 次重试等 n × retryDelayMs）
    this.retryDelayMs = retryDelayMs;
    this.#load();
  }

  get configured() {
    return Boolean(this.gr.email && this.mail?.configured);
  }

  get loggedIn() {
    return Boolean(this.#state.token);
  }

  /** 主账户授权过就用官方 /api/v1：管别人的 key 要靠它（控制台接口是平台自己用的，随时可能改） */
  get oauthReady() {
    return Boolean(this.oauth?.authorized);
  }

  get lifetimes() {
    return [...this.#state.lifetimes];
  }

  #load() {
    if (!this.stateFile) return;
    try {
      const saved = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      this.#state = { token: '', loginAt: 0, lastOkAt: 0, lifetimes: [], ...saved };
    } catch { /* 第一次运行没有文件 */ }
  }

  #save() {
    if (!this.stateFile) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.#state, null, 2));
      fs.renameSync(tmp, this.stateFile);
    } catch (err) {
      this.log?.warn(`保存 GreatRouter 状态失败：${err.message}`);
    }
  }

  async #post(pathname, body, token) {
    return this.#call('POST', pathname, body, token);
  }

  /**
   * 走代理的请求：读接口（GET）遇到连接层错误自动重试 2 次。
   * 写接口（POST）不重试——请求可能已经到了平台，重发会多建一个 key。
   */
  async #fetchOnce(method, url, { timeoutMs = 30_000, ...init } = {}) {
    const tries = method === 'GET' ? 3 : 1;
    for (let i = 0; ; i += 1) {
      try {
        // 超时信号每次尝试单独建：上一次等到超时了，重试不该一开始就是取消状态
        return await this.fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      } catch (err) {
        if (i + 1 >= tries) throw new GreatRouterError(`连不上 GreatRouter：${describeNetworkError(err)}`);
        const wait = this.retryDelayMs * (i + 1);
        this.log?.debug?.(`GreatRouter ${method} ${url} 失败（${describeNetworkError(err)}），${wait}ms 后重试`);
        await sleep(wait);
      }
    }
  }

  async #call(method, pathname, body, token) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await this.#fetchOnce(method, `${this.gr.baseUrl}${pathname}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    if (res.status === 401 || res.status === 403) throw new GreatRouterError(`GreatRouter 登录已失效（${res.status}）`, { status: res.status, auth: true });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      // 200 但解析不出 JSON，多半是网关或登录页返回了 HTML，要说清楚而不是只报「200」
      const why = json
        ? (json.message || json.error || `success=${String(json.success)}`)
        : `返回的不是 JSON（${res.status}，可能是登录页或网关错误页）`;
      throw new GreatRouterError(`GreatRouter ${method} ${pathname} 失败：${why}`, { status: res.status });
    }
    return json.data;
  }

  /**
   * 官方账户管理接口（/api/v1，OAuth 访问令牌）。成功时直接返回数据（有的接口包一层 data，这里统一拆掉）。
   * 访问令牌失效（401）就续期一次再试。
   */
  async #v1(method, pathname, body) {
    const send = async (token) => {
      const headers = { Accept: 'application/json', Authorization: `Bearer ${token}` };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const res = await this.#fetchOnce(method, `${this.gr.baseUrl}${pathname}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* 可能是空体 */ }
      if (res.status === 401) throw new GreatRouterError(`GreatRouter 授权已失效（401）`, { status: 401, auth: true });
      if (!res.ok) {
        const msg = json?.error_description || json?.error?.message || json?.error || json?.message || text.slice(0, 200) || res.status;
        throw new GreatRouterError(`GreatRouter ${method} ${pathname} 失败：${msg}`, { status: res.status });
      }
      return json?.data ?? json ?? null;
    };
    let token = await this.oauth.access();
    try {
      return await send(token);
    } catch (err) {
      if (!err.auth) throw err;
      this.oauth.invalidate();
      token = await this.oauth.access();
      return send(token);
    }
  }

  /** 官方接口返回的 key 字段名不完全固定，这里按几种可能的写法归一 */
  static normalizeKey(k) {
    const num = (v) => (v == null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
    // 官方 /api/v1/keys 用「毫分」（milli_cents），除以 100000 是美元；控制台接口直接给美元
    const usd = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v) / 100000);
    const full = typeof k.api_key === 'string' ? k.api_key : '';
    return {
      id: String(k.id ?? k.key_id ?? k.keyId ?? ''),
      name: k.name ?? k.key_name ?? '',
      prefix: k.key_prefix || k.prefix || (full ? full.slice(0, 8) : ''),
      tail: k.tail || (full ? full.slice(-4) : ''),
      limit: usd(k.max_cost_milli_cents) ?? num(k.max_cost_dollars ?? k.max_cost_usd ?? k.limit ?? k.max_cost),
      spent: usd(k.total_cost_milli_cents) ?? num(k.total_cost_dollars ?? k.total_cost_usd ?? k.spent ?? k.used) ?? 0,
      status: k.status || (k.disabled ? 'disabled' : 'active'),
      lastUsedAt: k.last_used_at || k.last_used || null,
      createdAt: k.created_at || null,
    };
  }

  /** 令牌失效：记下它活了多久，丢掉。 */
  #expire(why) {
    if (!this.#state.token) return null;
    const rec = { loginAt: this.#state.loginAt, lastOkAt: this.#state.lastOkAt, diedAt: this.now(), why };
    this.#state.lifetimes = [...this.#state.lifetimes, rec].slice(-MAX_LIFETIMES);
    this.#state.token = '';
    this.#save();
    this.log?.warn(`GreatRouter 登录令牌失效（${why}），这个令牌用了 ${fmtDuration(rec.diedAt - rec.loginAt)}，最后一次可用在 ${fmtTime(rec.lastOkAt)}`);
    return rec;
  }

  /**
   * 用邮箱验证码登录。同一时间只登录一次；两次登录至少隔 loginCooldownMs，免得出错时一直往主人邮箱发验证码。
   */
  login({ reason = '需要登录' } = {}) {
    if (this.#loggingIn) return this.#loggingIn;
    this.#loggingIn = this.#doLogin(reason).finally(() => { this.#loggingIn = null; });
    return this.#loggingIn;
  }

  async #doLogin(reason) {
    if (!this.configured) throw new GreatRouterError('没有配置 GreatRouter 账号或收信邮箱（GREATROUTER_EMAIL、MAIL_IMAP_USER、MAIL_IMAP_PASSWORD）');
    const wait = this.#lastLoginAttempt + this.gr.loginCooldownMs - this.now();
    if (wait > 0) throw new GreatRouterError(`刚尝试过登录，${Math.ceil(wait / 60_000)} 分钟后才能再试`);
    this.#lastLoginAttempt = this.now();
    this.log?.info(`GreatRouter 自动登录（${reason}）：请平台发邮箱验证码`);
    const since = new Date(this.now());
    await this.#post('/api/auth/send-email-code', { email: this.gr.email, type: 'login' });
    const mail = await this.mail.waitForCode({ from: SENDER, since, timeoutMs: this.gr.codeTimeoutMs, intervalMs: this.gr.codeIntervalMs });
    const data = await this.#post('/api/auth/email-login', { email: this.gr.email, code: mail.code });
    const token = data?.access_token;
    if (typeof token !== 'string' || token.length < 16) throw new GreatRouterError('GreatRouter 登录成功但没有返回令牌');
    const t = this.now();
    this.#state = { ...this.#state, token, loginAt: t, lastOkAt: t };
    this.#save();
    this.log?.info('GreatRouter 已登录（邮箱验证码）');
    return true;
  }

  /** 带登录令牌调控制台接口；令牌失效时自动重新登录再试一次。 */
  async #request(method, pathname, body) {
    if (!this.#state.token) await this.login();
    try {
      const data = await this.#call(method, pathname, body, this.#state.token);
      this.#state.lastOkAt = this.now();
      this.#save();
      return data;
    } catch (err) {
      if (!err.auth) throw err;
      this.#expire(`调 ${pathname} 时返回 ${err.status}`);
      await this.login({ reason: '令牌失效' });
      const data = await this.#call(method, pathname, body, this.#state.token);
      this.#state.lastOkAt = this.now();
      this.#save();
      return data;
    }
  }

  /** 当前登录的账户：邮箱和余额（美元；平台按「千分之一美分」记，1 美元 = 100000）。 */
  async me() {
    if (this.oauthReady) {
      const data = await this.#v1('GET', '/api/v1/balance');
      const b = data?.balance || data || {};
      const usd = (v) => (v == null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) / 100_000 : null);
      return {
        email: b.email || this.gr.email || '',
        balance: usd(b.balance_milli_cents ?? b.balance),
        recharged: usd(b.total_recharged_milli_cents ?? b.recharged_milli_cents),
        consumed: usd(b.total_consumed_milli_cents ?? b.consumed_milli_cents),
      };
    }
    const data = await this.#request('GET', '/api/auth/me');
    const u = data?.user || {};
    const b = data?.balance || {};
    const usd = (v) => (Number.isFinite(Number(v)) ? Number(v) / 100_000 : null);
    return {
      email: u.email || '',
      balance: usd(b.balance_milli_cents),
      recharged: usd(b.total_recharged_milli_cents),
      consumed: usd(b.total_consumed_milli_cents),
    };
  }

  async #rawKeys() {
    const data = await this.#request('GET', '/api/api-keys/list');
    return data?.api_keys || [];
  }

  /** 全部 key：[{ id, name, prefix, tail, limit, spent, status, lastUsedAt, createdAt }]。完整 key 不返回，只留尾 4 位。 */
  async listKeys() {
    if (this.oauthReady) {
      const data = await this.#v1('GET', '/api/v1/keys');
      const raw = Array.isArray(data) ? data : data?.keys || data?.items || data?.api_keys || [];
      return raw.map((k) => GreatRouterClient.normalizeKey(k)).filter((k) => k.id);
    }
    // 控制台接口的编号是数字，官方接口是字符串；统一成字符串，免得调用方用 Map 比对时对不上
    return (await this.#rawKeys()).map((k) => ({
      id: String(k.id ?? ''),
      name: k.name ?? k.key_name ?? '',
      prefix: k.key_prefix || '',
      tail: typeof k.api_key === 'string' && k.api_key.length > 12 ? k.api_key.slice(-4) : '',
      limit: k.max_cost_dollars == null ? null : Number(k.max_cost_dollars),
      spent: Number(k.total_cost_dollars ?? 0),
      status: k.status || '',
      lastUsedAt: k.last_used_at || null,
      createdAt: k.created_at || null,
    }));
  }

  /**
   * 建一个 key 并设好额度上限（美元，至少 0.01）。平台的建 key 接口不返回 key，建完再列一次，找新出现的同名 key。
   * 返回 { id, name, key, tail }：key 是完整 key，只此一次，调用方交给主人后不要留存。
   */
  async createKey(name, limit, base = name) {
    const ensureUnique = keys => {
      const stem = base.toLowerCase();
      if (keys.some(k => {
        const label = String(k.name ?? k.key_name ?? '').trim().toLowerCase();
        return label === stem || label.startsWith(stem + '-');
      })) throw new GreatRouterError('平台已有同单元 key，禁止重复创建');
    };
    if (this.oauthReady) {
      const keys = await this.listKeys();
      ensureUnique(keys);
      if (keys.length >= MAX_KEYS) throw new GreatRouterError(`GreatRouter 上已有 ${keys.length} 个 key，到平台上限 ${MAX_KEYS} 了`);
      // operation_id 让重试不会重复建（平台要求 16–80 位字母数字横线下划线）
      const operationId = `rq${crypto.randomUUID().replace(/-/g, '')}`;
      const data = await this.#v1('POST', '/api/v1/keys', {
        name,
        max_cost_dollars: limit == null ? null : Math.round(limit * 100) / 100,
        operation_id: operationId,
      });
      const full = data?.api_key || data?.key || '';
      const id = data?.id ?? data?.key_id ?? data?.key?.id;
      if (!full || id == null) throw new GreatRouterError(`建了 key「${name}」，但平台没有返回完整 key 或编号，请到控制台看一下`);
      this.log?.info(`GreatRouter 建了 key「${name}」（尾号 ${full.slice(-4)}，上限 ${limit == null ? '不限' : `$${limit}`}）`);
      return { id: String(id), name, key: full, tail: full.slice(-4) };
    }
    const snapshot = await this.#rawKeys();
    ensureUnique(snapshot);
    const before = new Set(snapshot.map(k => k.id));
    if (before.size >= MAX_KEYS) throw new GreatRouterError(`GreatRouter 上已有 ${before.size} 个 key，到平台上限 ${MAX_KEYS} 了`);
    await this.#request('POST', '/api/api-keys/create', { key_name: name });
    const made = (await this.#rawKeys()).filter((k) => !before.has(k.id) && (k.name ?? k.key_name) === name);
    if (made.length !== 1 || made[0].id == null) throw new GreatRouterError(`建了 key「${name}」，但没能在列表里认出它，请到平台上看一下`);
    const k = made[0];
    if (limit != null) await this.#writeLimit(k.id, limit);
    const full = await this.revealKey(k);
    return { id: String(k.id), name, key: full, tail: full.slice(-4) };
  }

  // Only reveal the selected console key. Never fetch secrets for the full list.
  async revealKey(k) {
    const valid = value => typeof value === 'string' && /^sk-[A-Za-z0-9_-]{13,}$/.test(value) && value !== k.key_prefix;
    if (valid(k.api_key)) return k.api_key;
    if (k.can_reveal !== true || k.id == null) throw new GreatRouterError('平台未允许查看这把 key，请检查控制台权限');
    const data = await this.#request('POST', '/api/api-keys/' + encodeURIComponent(k.id) + '/reveal');
    if (!valid(data?.api_key)) throw new GreatRouterError('平台没有返回完整密钥');
    return data.api_key;
  }

  /** 设额度上限（美元，累计花费到这个数就停）；平台最小 0.01，null 表示不限。改动最多 5 分钟后生效。 */
  async setLimit(id, limit, ownerRequest = null) {
    const found = (await this.listKeys()).filter(k => k.id === String(id));
    if (found.length !== 1 || !Number.isFinite(limit) || !(limit > 0)) throw new GreatRouterError('无法核实当前上限');
    const current = found[0].limit;
    if (ownerRequest) {
      const { sender, chatType, chatId, expected, code, amount } = ownerRequest;
      const allowed = chatType === 'p2p' || (chatType === 'group' && !!this.gr.unitChatId && chatId === this.gr.unitChatId);
      if (!this.ownerOpenId || sender !== this.ownerOpenId || !allowed || expected !== current || amount !== limit ||
          !code || !(found[0].name === 'unit-' + code || found[0].name.startsWith('unit-' + code + '-'))) {
        throw new GreatRouterError('管理员身份、目标或原额度不匹配');
      }
    } else if (!Number.isFinite(current) || Math.round(limit * 100) / 100 < current) {
      throw new GreatRouterError('禁止自动降低 API 额度');
    }
    await this.#writeLimit(id, limit);
  }

  async #writeLimit(id, limit) {
    if (limit != null && !(Number.isFinite(limit) && limit >= 0.01)) throw new GreatRouterError(`额度上限至少 $0.01：${limit}`);
    const amount = limit == null ? null : Math.round(limit * 100) / 100;
    if (this.oauthReady) {
      // 中台的额度是「累计换得多少就能花多少」，所以按 lifetime 算，不按每月重置
      await this.#v1('PUT', `/api/v1/keys/${encodeURIComponent(id)}/limit`, { max_cost_dollars: amount, budget_period: 'lifetime' });
      return;
    }
    await this.#request('PUT', `/api/api-keys/set-limit/${encodeURIComponent(id)}`, { max_cost_dollars: amount });
  }

  /** 原始返回，第一次接官方接口时用来看清字段名（/gr 原始） */
  async rawKeys() {
    return this.oauthReady ? this.#v1('GET', '/api/v1/keys') : { api_keys: await this.#rawKeys() };
  }

  // Keep member lookups separate from reconciliation. No secret reveal, account balance or writes.
  async listBudgets() {
    const data = await this.rawKeys();
    const items = Array.isArray(data) ? data : data?.keys || data?.items || data?.api_keys;
    if (!Array.isArray(items)) throw new GreatRouterError('无法读取 Key 额度');
    const amount = v => /^-?\d+$/.test(String(v)) ? Number(v) : null;
    return items.map(k => ({
      id: String(k.id ?? k.key_id ?? ''),
      name: String(k.name ?? k.key_name ?? '').trim().toLowerCase(),
      status: k.status,
      limit: amount(k.effective_limit_milli_cents ?? k.max_cost_milli_cents),
      used: amount(k.budget_used_milli_cents ?? (k.budget_period === 'lifetime' ? k.total_cost_milli_cents : null)),
      remaining: amount(k.budget_remaining_milli_cents ?? k.remaining_milli_cents),
      available: amount(k.budget_available_milli_cents ?? k.available_milli_cents),
    }));
  }

  /**
   * 定时检查：令牌还能不能用。失效了记下寿命、私聊主人，再自动登录（下一个令牌接着量寿命）。
   * 没登录过的不在后台主动登录（第一次登录由主人发 /gr 登录 触发，免得一启动就往邮箱发验证码）。
   */
  async check() {
    if (!this.configured || !this.#state.token) return { ok: false, skipped: true };
    try {
      await this.#call('GET', '/api/auth/me', undefined, this.#state.token);
      this.#state.lastOkAt = this.now();
      this.#save();
      return { ok: true };
    } catch (err) {
      if (!err.auth) {
        this.log?.warn(`GreatRouter 检查失败：${err.message}`);
        return { ok: false, error: err.message };
      }
      const rec = this.#expire('定时检查返回 ' + err.status);
      try {
        await this.login({ reason: '令牌失效' });
        await this.notify?.(`GreatRouter 登录令牌失效了，已自动用邮箱验证码重新登录。上一个令牌用了 ${fmtDuration(rec.diedAt - rec.loginAt)}（${fmtTime(rec.loginAt)} 登录）。`);
        return { ok: true, relogged: true, lifetime: rec };
      } catch (e) {
        await this.notify?.(`GreatRouter 登录令牌失效，自动重新登录失败：${e.message}\n发 /gr 登录 重试。`);
        return { ok: false, error: e.message, lifetime: rec };
      }
    }
  }

  start() {
    if (!this.configured || this.#timer || !this.gr.checkMs) return;
    this.#timer = setInterval(() => { this.check().catch((err) => this.log?.warn(`GreatRouter 检查出错：${err.message}`)); }, this.gr.checkMs);
    this.#timer.unref?.();
  }

  stop() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** /gr 状态 用的几行。 */
  statusRows() {
    const s = this.#state;
    const rows = [
      ['账号', this.gr.email ? this.gr.email.replace(/^(.).*?(@.*)$/, '$1***$2') : '未配置（GREATROUTER_EMAIL）'],
      ['收信邮箱', this.mail?.configured ? `${this.mail.mail.host}` : '未配置（MAIL_IMAP_USER / MAIL_IMAP_PASSWORD）'],
      ['登录', s.token ? `已登录，${fmtTime(s.loginAt)} 登录，已用 ${fmtDuration(this.now() - s.loginAt)}；最近一次可用 ${fmtTime(s.lastOkAt)}` : '未登录（/gr 登录）'],
    ];
    const lives = s.lifetimes.filter((r) => r.loginAt);
    if (lives.length) {
      rows.push(['令牌寿命', lives.slice(-5).map((r) => fmtDuration(r.diedAt - r.loginAt)).join('、') + `（最近 ${Math.min(5, lives.length)} 个）`]);
    }
    return rows;
  }
}

export { fmtDuration, fmtTime };
