import fs from 'node:fs';
import path from 'node:path';

/**
 * 按会话保存多轮上下文。
 * key 规则：单聊 = chat_id；群聊 = chat_id + user_open_id（避免多人互相污染）。
 *
 * 传了 file 就会落盘（data/sessions.json），进程重启后历史还在——
 * 之前是纯内存，改一行代码重启一次，上下文就全丢了。
 */
export class SessionStore {
  constructor({ maxMessages = 20, ttlMs = 2 * 3600_000, maxSessions = 500, file = '' } = {}) {
    this.maxMessages = maxMessages;
    this.ttlMs = ttlMs;
    this.maxSessions = maxSessions;
    this.file = file;
    this.sessions = new Map();
    this.dirty = false;
    this.flushTimer = null;
    this.load();
  }

  /** 启动时把上次的会话读回来（ttlMs=0 时全部保留） */
  load() {
    if (!this.file) return 0;
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return 0;
    }
    const now = Date.now();
    let restored = 0;
    for (const [key, entry] of Object.entries(raw?.sessions || {})) {
      if (!Array.isArray(entry?.messages) || entry.messages.length === 0) continue;
      if (this.ttlMs > 0 && now - Number(entry.updatedAt || 0) > this.ttlMs) continue;
      const messages = entry.messages
        .filter((m) => m && typeof m.content === 'string' && m.content.trim());
      if (this.maxMessages > 0) messages.splice(0, Math.max(0, messages.length - this.maxMessages));
      if (messages.length === 0) continue;
      while (messages.length > 0 && messages[0].role !== 'user') messages.shift();
      if (messages.length === 0) continue;
      this.sessions.set(key, {
        messages,
        updatedAt: Number(entry.updatedAt) || now,
        createdAt: Number(entry.createdAt) || now,
      });
      restored += 1;
    }
    return restored;
  }

  /** 立刻写盘（退出前调用）；幂等，没有变化也写，避免抖动定时器抢先清掉标记后漏写 */
  flush() {
    if (!this.file) return false;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const sessions = Object.fromEntries(this.sessions);
      fs.writeFileSync(temporary, JSON.stringify({ savedAt: Date.now(), sessions }), 'utf8');
      fs.renameSync(temporary, this.file);
      // 写成功才清 dirty：写失败（磁盘满/占用）下一次还会重试
      this.dirty = false;
      return true;
    } catch {
      try {
        fs.rmSync(temporary, { force: true });
      } catch {
        // 文件可能被其他进程占用，后续写盘会重试。
      }
      return false;
    }
  }

  /** 抖动写盘：连续对话时不会每条都写文件 */
  schedule() {
    if (!this.file) return;
    this.dirty = true;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, 800);
    this.flushTimer.unref?.();
  }

  #entry(key) {
    const now = Date.now();
    let entry = this.sessions.get(key);
    if (!entry) {
      entry = { messages: [], updatedAt: now, createdAt: now };
      this.sessions.set(key, entry);
    }
    entry.updatedAt = now;
    return entry;
  }

  get size() {
    return this.sessions.size;
  }

  history(key) {
    const entry = this.sessions.get(key);
    if (!entry) return [];
    // ttlMs = 0 表示永不过期：上下文只在用户 /clear 时才清空
    if (this.ttlMs > 0 && Date.now() - entry.updatedAt > this.ttlMs) {
      this.sessions.delete(key);
      this.schedule();
      return [];
    }
    return entry.messages;
  }

  /** 这条会话现在有多少条消息、多少字符（算上下文预算用） */
  stats(key) {
    const entry = this.sessions.get(key);
    if (!entry) return { messages: 0, chars: 0 };
    return {
      messages: entry.messages.length,
      chars: entry.messages.reduce((sum, m) => sum + String(m.content || '').length, 0),
    };
  }

  append(key, role, content) {
    this.appendTurn(key, [{ role, content }]);
  }

  appendTurn(key, messages) {
    const valid = messages.filter(({ content }) => typeof content === 'string' && content.trim());
    if (!valid.length) return;
    const entry = this.#entry(key);
    entry.messages.push(...valid);
    this.#trim(entry);
    this.#evict();
    this.schedule();
  }

  /**
   * 红皇后主动发给主人的消息（代回复后的待办提醒、议题通报、令牌失效通知……）。
   * 这些消息不是对话里的一问一答，不记进去的话，主人回一句「1.是 2.没有替代」时模型根本不知道在回答什么。
   * 记成 assistant 消息；会话是空的就先放一条 user 占位（历史不能以 assistant 开头）；上一条也是 assistant 就并进去（API 不接受连续同角色）。
   */
  appendOutbound(key, text, { max = 2000 } = {}) {
    const body = String(text || '').trim();
    if (!body) return;
    const clipped = body.length > max ? `${body.slice(0, max)}…（后面略）` : body;
    const content = `【红皇后主动发给你的消息】
${clipped}`;
    const entry = this.#entry(key);
    const last = entry.messages.at(-1);
    if (!last) entry.messages.push({ role: 'user', content: '（以下是红皇后在你开口之前主动发来的消息）' });
    if (last?.role === 'assistant') last.content = `${last.content}

${content}`;
    else entry.messages.push({ role: 'assistant', content });
    this.#trim(entry);
    this.#evict();
    this.schedule();
  }

  #trim(entry) {
    const limit = this.maxMessages;
    // maxMessages = 0：不按条数截断，交给上下文预算去管
    if (!limit || limit <= 0) return;
    if (entry.messages.length <= limit) return;
    entry.messages = entry.messages.slice(entry.messages.length - limit);
    // 历史不能以 assistant 开头，否则模型缺少提问上下文
    while (entry.messages.length > 0 && entry.messages[0].role !== 'user') {
      entry.messages.shift();
    }
  }

  /** 整个换掉一个会话的消息（压缩上下文用） */
  replace(key, messages) {
    const valid = messages.filter(({ content }) => typeof content === 'string' && content.trim());
    if (!valid.length) return;
    const entry = this.#entry(key);
    entry.messages = valid;
    this.schedule();
  }

  /** 清空会话，返回清掉了多少条消息 */
  reset(key) {
    const entry = this.sessions.get(key);
    const removed = entry ? entry.messages.length : 0;
    this.sessions.delete(key);
    this.schedule();
    return removed;
  }

  #evict() {
    if (this.sessions.size <= this.maxSessions) return;
    const now = Date.now();
    if (this.ttlMs > 0) {
      for (const [key, entry] of this.sessions) {
        if (now - entry.updatedAt > this.ttlMs) this.sessions.delete(key);
      }
    }
    if (this.sessions.size <= this.maxSessions) return;
    const ordered = [...this.sessions.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    for (const [key] of ordered.slice(0, this.sessions.size - this.maxSessions)) {
      this.sessions.delete(key);
    }
  }
}

/** 同一会话串行处理，避免两条消息并发写同一张卡片/上下文 */
export class KeyedQueue {
  constructor() {
    this.chains = new Map();
  }

  run(key, task) {
    const prev = this.chains.get(key) || Promise.resolve();
    const next = prev.then(task, task);
    const settled = next.catch(() => {});
    this.chains.set(key, settled);
    settled.finally(() => {
      if (this.chains.get(key) === settled) this.chains.delete(key);
    });
    return next;
  }
}
