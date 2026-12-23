import fs from 'node:fs';
import path from 'node:path';

/**
 * API 用量计量：按北京时间的日期 × 来源（chat 对话 / issues 议题流水线）× 模型累计 token，落盘到 data/usage.json。
 *
 * 每一轮 API 请求结束就记一次（不是整轮对话结束才记），所以 coding agent 跑到一半超时或失败，已经花掉的 token 也算在内。
 * 费用按 Anthropic 官方价估算；走中转时实际扣费以中转方为准。
 */

/** 美元 / 百万 token。cacheWrite 是 5 分钟 TTL 的写入价（本项目的 cache_control 用默认 5 分钟） */
export const PRICES = {
  'claude-sonnet-5-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
  'claude-opus-5-5': { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 0.2 },
};

export const SOURCE_LABEL = { chat: '对话', issues: '议题修复', delegate: '代回复' };
const RETAIN_DAYS = 400;
const EMPTY = () => ({ calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
const FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];

export function beijingDate(ms = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

/** 模型 ID 可能带日期后缀或平台前缀，按最长前缀匹配价格表 */
export function priceOf(model) {
  const id = String(model || '').replace(/^anthropic\./, '');
  const key = Object.keys(PRICES).sort((a, b) => b.length - a.length).find((k) => id === k || id.startsWith(`${k}-`) || id.startsWith(`${k}@`));
  return key ? PRICES[key] : null;
}

/** @returns {number|null} 美元；模型不在价格表里时为 null */
export function costOf(usage, model) {
  const p = priceOf(model);
  if (!p || !usage) return null;
  return ((usage.inputTokens || 0) * p.input + (usage.outputTokens || 0) * p.output
    + (usage.cacheWriteTokens || 0) * p.cacheWrite + (usage.cacheReadTokens || 0) * p.cacheRead) / 1e6;
}

export function formatTokens(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

export const formatCost = (usd) => (usd === null || usd === undefined ? '—' : `$${usd < 0.01 && usd > 0 ? usd.toFixed(4) : usd.toFixed(2)}`);

export class UsageMeter {
  constructor({ file = '', now = Date.now, logger } = {}) {
    this.file = file;
    this.now = now;
    this.log = logger;
    this.data = { since: new Date(now()).toISOString(), days: {} };
    this.#load();
  }

  #load() {
    if (!this.file || !fs.existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (parsed?.days) this.data = parsed;
    } catch (err) {
      this.log?.warn(`用量记录读取失败，重新开始计数：${err.message}`);
    }
  }

  #save() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (err) {
      this.log?.warn(`用量记录保存失败：${err.message}`);
    }
  }

  /** 记一次 API 请求的用量 */
  record(source, model, usage) {
    if (!usage) return;
    const day = beijingDate(this.now());
    const bucket = (this.data.days[day] ||= {});
    const key = `${source}|${model || 'unknown'}`;
    const entry = (bucket[key] ||= EMPTY());
    entry.calls += 1;
    for (const f of FIELDS) entry[f] += usage[f] || 0;
    this.#prune(day);
    this.#save();
  }

  #prune(today) {
    const days = Object.keys(this.data.days).sort();
    if (days.length <= RETAIN_DAYS) return;
    for (const d of days.slice(0, days.length - RETAIN_DAYS)) if (d !== today) delete this.data.days[d];
  }

  /**
   * 汇总一段日期（含两端）。
   * @returns {{total: object, cost: number|null, bySource: Record<string, {usage: object, cost: number|null}>}}
   */
  summarize(fromDay, toDay = beijingDate(this.now())) {
    const total = EMPTY();
    const bySource = {};
    let cost = 0;
    let unpriced = false;
    for (const [day, bucket] of Object.entries(this.data.days)) {
      if (day < fromDay || day > toDay) continue;
      for (const [key, entry] of Object.entries(bucket)) {
        const [source, model] = key.split('|');
        const s = (bySource[source] ||= { usage: EMPTY(), cost: 0 });
        s.usage.calls += entry.calls;
        total.calls += entry.calls;
        for (const f of FIELDS) {
          s.usage[f] += entry[f];
          total[f] += entry[f];
        }
        const c = costOf(entry, model);
        if (c === null) {
          unpriced = true;
          s.cost = null;
        } else {
          if (s.cost !== null) s.cost += c;
          cost += c;
        }
      }
    }
    return { total, cost: unpriced && cost === 0 ? null : cost, unpriced, bySource };
  }

  /** /用量 卡片的内容：今天、近 7 天、本月、累计 */
  report() {
    const now = this.now();
    const today = beijingDate(now);
    const weekAgo = beijingDate(now - 6 * 86_400_000);
    const periods = [
      ['今天', this.summarize(today)],
      ['近 7 天', this.summarize(weekAgo)],
      ['本月', this.summarize(`${today.slice(0, 8)}01`)],
      ['累计', this.summarize('0000-00-00')],
    ];
    const line = (u) => `输入 ${formatTokens(u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens)}（缓存命中 ${formatTokens(u.cacheReadTokens)}）/ 输出 ${formatTokens(u.outputTokens)}`;
    const rows = [];
    for (const [label, s] of periods) {
      rows.push(`**${label}**：${formatCost(s.cost)} · ${s.total.calls} 次请求 · ${line(s.total)}`);
      for (const [source, v] of Object.entries(s.bySource).sort()) {
        rows.push(`　- ${SOURCE_LABEL[source] || source}：${formatCost(v.cost)} · ${v.usage.calls} 次 · ${line(v.usage)}`);
      }
    }
    const sinceDay = beijingDate(Date.parse(this.data.since) || now);
    rows.push('', `> 费用按 Anthropic 官方价估算（Sonnet 5.5：输入 $2、输出 $10、缓存读 $0.1 / 百万 token），走中转时实际扣费以中转方为准。统计从 ${sinceDay} 开始。`);
    return rows.join('\n');
  }

  /** 包一层 provider：每轮请求结束记一次用量。其他属性和方法原样透传 */
  wrap(provider, source) {
    const meter = this;
    const runTurn = async (turn = {}) => {
      let perRound = false;
      const result = await provider.runTurn({
        ...turn,
        onUsage: (usage, model) => {
          perRound = true;
          meter.record(source, model || provider.model, usage);
          turn.onUsage?.(usage, model);
        },
      });
      // 不支持逐轮回调的后端（Codex）：整轮结束时记总量
      if (!perRound && result?.usage) meter.record(source, result.model || provider.model, result.usage);
      return result;
    };
    return new Proxy(provider, {
      get(target, prop) {
        if (prop === 'runTurn') return runTurn;
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }
}
