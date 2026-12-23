/**
 * 按人 / 全局限流（每分钟最多几条消息）。
 *
 * 为什么需要：机器人接进实验室群之后，有人会把它当聊天机器人刷。
 * 每条消息都是一次模型调用（还有卡片接口），闲聊也要花钱、占并发，
 * 一条「在吗」也会带着上下文调用一次模型。
 *
 * 实现是滑动窗口：只保留最近 windowMs 内的请求时间戳，不依赖定时器，
 * 过期的在新请求进来时顺手清掉。被拒绝的请求**不**记入窗口，
 * 否则一直刷就一直续期，等于永久封禁。
 *
 * 限流只管「消息条数」，不管模型返回长度；同一轮里模型多调一次工具不算新请求。
 */
const MAX_KEYS = 2000;

const normalize = (value) => {
  const n = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

export class RateLimiter {
  constructor({ perMinute = 0, globalPerMinute = 0, windowMs = 60_000, now = Date.now } = {}) {
    this.perMinute = normalize(perMinute);
    this.globalPerMinute = normalize(globalPerMinute);
    this.windowMs = Math.max(1000, Number(windowMs) || 60_000);
    this.now = now;

    /** key（用户 open_id）→ 最近 windowMs 内的请求时间戳，升序 */
    this.hits = new Map();
    /** 全局请求时间戳，升序 */
    this.globalHits = [];
    /** key → 上次给他发「慢一点」提示的时间，避免刷屏 */
    this.notices = new Map();
    this.limited = { user: 0, global: 0 };
  }

  get enabled() {
    return this.perMinute > 0 || this.globalPerMinute > 0;
  }

  /**
   * 记一次请求并返回裁决。
   *
   * @param {string} key 一般是用户 open_id
   * @param {{bypass?: boolean}} [options] bypass=true 时不计入、不拦截（管理员本人）
   * @returns {{ok: true, remaining: number} |
   *           {ok: false, scope: 'user'|'global', limit: number, retryAfterMs: number}}
   */
  take(key, { bypass = false } = {}) {
    if (bypass || !this.enabled) return { ok: true, remaining: Infinity };

    const now = this.now();
    const k = String(key || '');

    this.#prune(this.globalHits, now);
    const hits = this.hits.get(k);
    if (hits) this.#prune(hits, now);

    if (this.perMinute > 0 && hits && hits.length >= this.perMinute) {
      this.limited.user += 1;
      return {
        ok: false,
        scope: 'user',
        limit: this.perMinute,
        retryAfterMs: this.#retryAfter(hits[0], now),
      };
    }
    if (this.globalPerMinute > 0 && this.globalHits.length >= this.globalPerMinute) {
      this.limited.global += 1;
      return {
        ok: false,
        scope: 'global',
        limit: this.globalPerMinute,
        retryAfterMs: this.#retryAfter(this.globalHits[0], now),
      };
    }

    const mine = hits || [];
    mine.push(now);
    this.hits.set(k, mine);
    this.globalHits.push(now);
    this.#evict(now);

    const remaining =
      this.perMinute > 0 ? Math.max(0, this.perMinute - mine.length) : Number.POSITIVE_INFINITY;
    return { ok: true, remaining };
  }

  /**
   * 同一个 key 在冷却期内只提示一次。
   * 返回 true 表示这次该回「慢一点」，false 表示静默丢弃（对方在连点）。
   */
  hint(key, cooldownMs = 45_000) {
    const now = this.now();
    const k = String(key || '');
    const last = this.notices.get(k);
    // 注意用 undefined 判断：时间戳可能是 0（测试里的假时钟），用 `|| 0` 会永远判定为「刚提示过」
    if (last !== undefined && now - last < Math.max(0, cooldownMs)) return false;
    this.notices.set(k, now);
    if (this.notices.size > MAX_KEYS) {
      const cutoff = now - 10 * 60_000;
      for (const [id, at] of this.notices) {
        if (at < cutoff) this.notices.delete(id);
      }
    }
    return true;
  }

  /** 排障 / 测试用：当前窗口里各有多少条 */
  snapshot() {
    const now = this.now();
    this.#prune(this.globalHits, now);
    let users = 0;
    for (const [key, list] of this.hits) {
      this.#prune(list, now);
      if (list.length > 0) users += 1;
      else this.hits.delete(key);
    }
    return {
      windowMs: this.windowMs,
      perMinute: this.perMinute,
      globalPerMinute: this.globalPerMinute,
      activeUsers: users,
      globalHits: this.globalHits.length,
      limited: { ...this.limited },
    };
  }

  reset() {
    this.hits.clear();
    this.globalHits.length = 0;
    this.notices.clear();
    this.limited = { user: 0, global: 0 };
  }

  #retryAfter(oldest, now) {
    return Math.max(1000, oldest + this.windowMs - now);
  }

  #prune(list, now) {
    const cutoff = now - this.windowMs;
    let i = 0;
    while (i < list.length && list[i] <= cutoff) i += 1;
    if (i > 0) list.splice(0, i);
  }

  #evict(now) {
    if (this.hits.size <= MAX_KEYS) return;
    for (const [key, list] of this.hits) {
      this.#prune(list, now);
      if (list.length === 0) this.hits.delete(key);
    }
    if (this.hits.size <= MAX_KEYS) return;
    // 还是太多：按最早一次请求淘汰，只留最近的 MAX_KEYS 个人
    const ordered = [...this.hits.entries()].sort((a, b) => a[1][0] - b[1][0]);
    for (const [key] of ordered.slice(0, ordered.length - MAX_KEYS)) this.hits.delete(key);
  }
}

/** 把配置里的限流参数收敛成 RateLimiter 能用的形状（enabled=false 时全部归零） */
export function limiterFromConfig(rateLimit = {}) {
  const enabled = rateLimit.enabled !== false;
  return new RateLimiter({
    perMinute: enabled ? rateLimit.perMinute : 0,
    globalPerMinute: enabled ? rateLimit.globalPerMinute : 0,
  });
}
