import { createLogger } from './logger.js';

export class FeishuError extends Error {
  constructor(message, { code, status, path, logId, payload } = {}) {
    super(message);
    this.name = 'FeishuError';
    this.code = code;
    this.status = status;
    this.path = path;
    this.logId = logId;
    this.payload = payload;
  }
}

const TOKEN_INVALID_CODES = new Set([99991661, 99991663, 99991664, 99991668, 20005]);
const RATE_LIMIT_CODES = new Set([99991400, 99991401, 230020]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 群成员列表缓存 10 分钟：中台存错编号时才按姓名兜底查，不必每回都翻一遍所有群
const MEMBER_CACHE_MS = 10 * 60_000;
// 姓名比对前统一成 NFKC、去掉空白、小写：「Ａlice  Wang」和「alicewang」算同一个
const normName = (s) => String(s || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();

/**
 * 飞书开放平台 REST 封装：只在事件通道上依赖官方 SDK，HTTP 调用保持透明可控。
 */
export class FeishuClient {
  constructor({ appId, appSecret, domain = 'https://open.feishu.cn', logger }) {
    this.appId = appId;
    this.appSecret = appSecret;
    this.domain = domain;
    this.log = logger || createLogger('info', 'feishu');

    this._token = '';
    this._tokenExpiresAt = 0;
    this._tokenPromise = null;
  }

  get baseUrl() {
    return `${this.domain}/open-apis`;
  }

  async tenantAccessToken({ force = false } = {}) {
    const now = Date.now();
    if (!force && this._token && now < this._tokenExpiresAt) return this._token;
    if (this._tokenPromise) return this._tokenPromise;

    this._tokenPromise = (async () => {
      const res = await fetch(`${this.baseUrl}/auth/v3/tenant_access_token/internal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
        signal: AbortSignal.timeout(20_000),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.code !== 0 || !json.tenant_access_token) {
        throw new FeishuError(
          `获取 tenant_access_token 失败：code=${json.code} msg=${json.msg || res.statusText}`,
          { code: json.code, status: res.status, path: '/auth/v3/tenant_access_token/internal' },
        );
      }
      this._token = json.tenant_access_token;
      const ttl = Number(json.expire) || 7200;
      this._tokenExpiresAt = Date.now() + Math.max(60, ttl - 120) * 1000;
      return this._token;
    })();

    try {
      return await this._tokenPromise;
    } catch (err) {
      this._token = '';
      this._tokenExpiresAt = 0;
      throw err;
    } finally {
      this._tokenPromise = null;
    }
  }

  /**
   * 通用请求：自动附带 token、刷新 token、限频重试。
   */
  async request(method, path, { query, body, timeoutMs = 30_000, retries = 2 } = {}) {
    let attempt = 0;
    let tokenRefreshed = false;

    for (;;) {
      const token = await this.tenantAccessToken({ force: tokenRefreshed });
      const url = new URL(path.startsWith('http') ? path : `${this.baseUrl}${path}`);
      if (query) {
        for (const [k, v] of Object.entries(query)) {
          if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
        }
      }

      let res;
      try {
        res = await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json; charset=utf-8',
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        if (attempt < retries) {
          attempt += 1;
          await sleep(300 * attempt);
          continue;
        }
        throw new FeishuError(`请求飞书接口失败（${method} ${path}）：${err.message}`, {
          path,
          status: 0,
        });
      }

      const text = await res.text();
      let json = {};
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        throw new FeishuError(`飞书接口返回非 JSON（${method} ${path}）：${text.slice(0, 300)}`, {
          path,
          status: res.status,
        });
      }

      const code = json.code ?? 0;
      if (res.ok && code === 0) return json;

      const logId = json.error?.log_id || res.headers.get('x-tt-logid') || '';

      if (TOKEN_INVALID_CODES.has(code) && !tokenRefreshed) {
        tokenRefreshed = true;
        this._token = '';
        this._tokenExpiresAt = 0;
        continue;
      }

      if ((RATE_LIMIT_CODES.has(code) || res.status === 429 || res.status >= 500) && attempt < retries) {
        attempt += 1;
        await sleep(400 * 2 ** (attempt - 1));
        continue;
      }

      throw new FeishuError(
        `飞书接口错误：${method} ${path} → code=${code} msg=${json.msg || res.statusText}`,
        { code, status: res.status, path, logId, payload: json },
      );
    }
  }

  async getBotInfo() {
    const res = await this.request('GET', '/bot/v3/info');
    return res.bot || {};
  }

  /**
   * 回复某条消息（群里保持话题上下文）。
   * @param {string} messageId
   * @param {{msgType: string, content: object|string, replyInThread?: boolean}} options
   */
  async replyMessage(messageId, { msgType, content, replyInThread = false, uuid = crypto.randomUUID() }) {
    const body = {
      msg_type: msgType,
      content: typeof content === 'string' ? content : JSON.stringify(content),
      reply_in_thread: replyInThread,
      uuid: uuid.slice(0, 40),
    };
    const res = await this.request('POST', `/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
      body,
    });
    this.recall?.track(res.data);
    this.continuity?.recordReply(messageId,res.data?.message_id);
    return res.data || {};
  }

  async sendMessage(receiveIdType, receiveId, { msgType, content, uuid = crypto.randomUUID(), remember = true, recallNotice = false }) {
    const body = {
      receive_id: receiveId,
      msg_type: msgType,
      content: typeof content === 'string' ? content : JSON.stringify(content),
      uuid: uuid.slice(0, 40),
    };
    const res = await this.request('POST', '/im/v1/messages', {
      query: { receive_id_type: receiveIdType },
      body,
    });
    this.recall?.track(res.data, recallNotice);
    const data = res.data || {};
    try {
      this.onSent?.({ receiveIdType, receiveId, msgType, content, remember, data });
    } catch { /* 钩子出错不能影响发消息 */ }
    return data;
  }

  /** 读一条消息（引用回复时看被引用的那条）→ { messageType, content, sender } 或 null */
  async getMessage(messageId) {
    const res = await this.request('GET', `/im/v1/messages/${encodeURIComponent(messageId)}`, { timeoutMs: 10_000, retries: 1 });
    const item = res.data?.items?.[0];
    if (!item) return null;
    return { chatId:item.chat_id, messageId:item.message_id, deleted:item.deleted, createTime:item.create_time,
      messageType: item.msg_type, content: item.body?.content || '', sender: item.sender || {}, mentions: item.mentions || [] };
  }

  /** 机器人所在的群 → [{chat_id, name}] */
  async listChats() {
    const out = [];
    let pageToken = '';
    for (let i = 0; i < 5; i += 1) {
      const res = await this.request('GET', '/im/v1/chats', { query: { page_size: 100, page_token: pageToken } });
      out.push(...(res.data?.items || []).map((c) => ({ chat_id: c.chat_id, name: c.name || '' })));
      if (!res.data?.has_more) break;
      pageToken = res.data.page_token;
    }
    return out;
  }

  /** 群成员 → [{open_id, name}]（只含人，不含机器人） */
  async listChatMembers(chatId) {
    const out = [];
    let pageToken = '';
    for (let i = 0; i < 20; i += 1) {
      const res = await this.request('GET', `/im/v1/chats/${encodeURIComponent(chatId)}/members`, {
        query: { member_id_type: 'open_id', page_size: 100, page_token: pageToken },
      });
      out.push(...(res.data?.items || []).map((m) => ({ open_id: m.member_id, name: m.name || '' })));
      if (!res.data?.has_more) break;
      pageToken = res.data.page_token;
    }
    return out;
  }

  /**
   * 在机器人所在的群里按姓名找成员 → { hit: { open_id, name, chat } } 或 { error, candidates }。
   * 中台记的编号可能属于别的飞书应用（对方报 99992361 open_id cross app），这里查到的编号是本应用认的。
   * 先全等，再唯一包含；重名不猜。群成员列表缓存 MEMBER_CACHE_MS。
   */
  async findMemberByName(name) {
    const want = normName(name);
    if (!want) return { error: '名字是空的' };
    const now = Date.now();
    if (!this._members || now - this._membersAt > MEMBER_CACHE_MS) {
      const byId = new Map(); // open_id 去重：同一个人可能在多个群里
      for (const c of await this.listChats()) {
        let members = [];
        try {
          members = await this.listChatMembers(c.chat_id);
        } catch (err) {
          this.log?.warn?.(`读群成员失败（${c.name || c.chat_id}）：${err.message}`);
          continue;
        }
        for (const m of members) {
          if (!m.open_id || byId.has(m.open_id)) continue;
          byId.set(m.open_id, { open_id: m.open_id, name: m.name || '', chat: c.name || c.chat_id });
        }
      }
      this._members = [...byId.values()];
      this._membersAt = now;
    }
    const exact = this._members.filter((m) => normName(m.name) === want);
    if (exact.length === 1) return { hit: exact[0] };
    if (exact.length > 1) return { error: `机器人所在的群里有多个人叫「${name}」`, candidates: exact.map((m) => `${m.name}（${m.chat}）`) };
    const loose = this._members.filter((m) => normName(m.name).includes(want) || want.includes(normName(m.name)));
    if (loose.length === 1) return { hit: loose[0] };
    if (!loose.length) return { error: `机器人所在的群里找不到「${name}」` };
    return { error: `「${name}」对应多个成员`, candidates: loose.map((m) => `${m.name}（${m.chat}）`) };
  }

  /**
   * 群里一段时间内的消息（按时间正序），转成和长连接事件一样的形状，方便复用同一套处理逻辑。
   * @param {string} chatId
   * @param {{startMs:number, endMs:number, max?:number}} range
   */
  async listChatMessages(chatId, { startMs, endMs, max = 500 }) {
    const out = [];
    let pageToken = '';
    while (out.length < max) {
      const res = await this.request('GET', '/im/v1/messages', {
        query: {
          container_id_type: 'chat',
          container_id: chatId,
          start_time: Math.floor(startMs / 1000),
          end_time: Math.floor(endMs / 1000),
          sort_type: 'ByCreateTimeAsc',
          page_size: 50,
          page_token: pageToken,
        },
      });
      for (const item of res.data?.items || []) {
        if (item.deleted) continue;
        // 人发的消息 sender.id 是 open_id；机器人发的是它的 app_id（cli_…），用来认出自己和别的机器人
        const idType = item.sender?.id_type;
        out.push({
          sender: {
            sender_id: idType === 'open_id' ? { open_id: item.sender.id } : idType === 'app_id' ? { app_id: item.sender.id } : {},
            sender_type: item.sender?.sender_type || '',
          },
          message: {
            message_id: item.message_id,
            parent_id: item.parent_id || '',
            root_id: item.root_id || '',
            chat_id: item.chat_id || chatId,
            chat_type: 'group',
            message_type: item.msg_type,
            create_time: item.create_time,
            content: item.body?.content || '',
            // 列表接口里 mentions[].id 是字符串，事件里是 { open_id }：统一成事件的形状
            mentions: (item.mentions || []).map((m) => ({
              key: m.key,
              name: m.name,
              id: typeof m.id === 'string' ? { open_id: m.id_type === 'open_id' || !m.id_type ? m.id : undefined } : m.id,
            })),
          },
        });
      }
      if (!res.data?.has_more) break;
      pageToken = res.data.page_token;
    }
    return out.slice(0, max);
  }

  async replyText(messageId, text) {
    return this.replyMessage(messageId, { msgType: 'text', content: { text } });
  }

  async createCard(cardJson) {
    const res = await this.request('POST', '/cardkit/v1/cards', {
      body: { type: 'card_json', data: JSON.stringify(cardJson) },
    });
    const cardId = res.data?.card_id;
    if (!cardId) throw new FeishuError('创建卡片实体失败：响应中没有 card_id', { payload: res });
    return cardId;
  }

  async updateCardSettings(cardId, settings, { sequence, uuid } = {}) {
    return this.request('PATCH', `/cardkit/v1/cards/${encodeURIComponent(cardId)}/settings`, {
      body: {
        settings: JSON.stringify(settings),
        sequence,
        uuid: uuid || crypto.randomUUID(),
      },
    });
  }

  async updateElementContent(cardId, elementId, content, { sequence, uuid } = {}) {
    return this.request(
      'PUT',
      `/cardkit/v1/cards/${encodeURIComponent(cardId)}/elements/${encodeURIComponent(elementId)}/content`,
      {
        body: { content, sequence, uuid: uuid || crypto.randomUUID() },
      },
    );
  }

  /** 读取新版文档（docx）纯文本内容 */
  async getDocxRawContent(documentId) {
    const res = await this.request(
      'GET',
      `/docx/v1/documents/${encodeURIComponent(documentId)}/raw_content`,
      { query: { lang: 0 } },
    );
    return res.data?.content || '';
  }

  /** 知识库节点 → 实际文档 token */
  async getWikiNode(token) {
    const res = await this.request('GET', '/wiki/v2/spaces/get_node', {
      query: { token, obj_type: 'wiki' },
    });
    return res.data?.node || null;
  }
}
