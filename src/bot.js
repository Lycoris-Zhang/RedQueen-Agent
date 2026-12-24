import { needsInput } from './continuity.js';
import { DATA_RULE, getQuote } from './quote.js';
import fs from 'node:fs';
import { MAX_KEYS, ROUTER_POLICY } from './greatrouter.js';

import { createLogger, brief } from './logger.js';
import {
  buildAnswerCard,
  buildErrorCard,
  buildFooter,
  buildHelpCard,
  buildNoticeCard,
  buildServiceCard,
  buildStatus,
  clampText,
  ELEMENT,
  splitAnswer,
} from './cards.js';
import { CardStreamer } from './streamer.js';
import { KeyedQueue } from './sessions.js';
import { limiterFromConfig } from './ratelimit.js';
import { ccAction, grAction, LEVEL, looksLikeUnknownCommand, parseCommand } from './commands.js';
import { extractMessageText, estimateTokens, fitHistory, sessionKeyOf, shouldRespond } from './message.js';
import { compactSession, hasSummary, historyTokens } from './compact.js';
import { describeProviderError } from './providers/index.js';
import { beijingDate, costOf, formatCost } from './usage.js';
import { fmtTime } from './greatrouter.js';

const DEDUP_TTL_MS = 10 * 60_000;
const MAX_DEDUP = 3000;

/** 工具名 → 状态行里给人看的动作描述 */
const TOOL_STATUS = {
  get_current_time: '查看时间',
  read_feishu_doc: '读取飞书文档',
  clain_whoami: '确认中台身份',
  clain_list_views: '查找中台视图',
  clain_read_view: '读取中台数据',
  github_list_issues: '查看 issue 列表',
  github_get_issue: '读取 issue',
  ask_whitequeen: '询问白皇后（改集群要你审批）',
  feishu_list_chats: '查看所在的群',
  feishu_send_message: '发消息到群里',
};

/** 历史里记一笔这一轮调了什么工具、拿到什么结果（只存得下纯文本，所以存摘要）；没调工具返回空串 */
function toolTrace(calls = []) {
  if (!calls.length) return '';
  const one = (s, n) => String(s ?? '').replace(/\s+/g, ' ').slice(0, n);
  const lines = calls.slice(0, 12).map((c) => `· ${c.name}${c.ok === false ? '（失败）' : ''} ${one(JSON.stringify(c.input ?? {}), 200)} → ${one(c.result, 300)}`);
  const more = calls.length > 12 ? `\n· …另有 ${calls.length - 12} 次调用` : '';
  return `\n\n[系统记录：这一轮调用了工具]\n${lines.join('\n')}${more}`;
}


class Semaphore {
  constructor(limit) {
    this.limit = Math.max(1, limit);
    this.active = 0;
    this.waiters = [];
  }

  async acquire() {
    if (this.active < this.limit) {
      this.active += 1;
      return;
    }
    await new Promise((resolve) => this.waiters.push(resolve));
    this.active += 1;
  }

  release() {
    this.active -= 1;
    this.waiters.shift()?.();
  }
}

/**
 * 飞书消息 → 命令 / 模型对话。
 * 每个会话串行处理（KeyedQueue），全局并发由 Semaphore 限制。
 */
export class AgentBot {
  constructor({ config, feishu, provider, tools, sessions, issues = null, usage = null, cc = null, gr = null, unitKeys = null, memberQuota = null, contacts = null, logger }) {
    this.memberQuota = memberQuota;
    this.config = config;
    this.usage = usage;
    this.cc = cc;
    this.gr = gr;
    this.unitKeys = unitKeys;
    this.contacts = contacts;
    this.feishu = feishu;
    this.work = feishu.continuity;
    if (this.work) this.work.live = () => this.#liveTasks();
    this.provider = provider;
    this.tools = tools;
    this.sessions = sessions;
    this.issues = issues;
    this.log = logger || createLogger(config.logLevel, 'bot');

    this.bot = { open_id: '', app_name: config.botName || 'RedQueen' };
    this.startedAt = Date.now();
    this.queue = new KeyedQueue();
    this.semaphore = new Semaphore(config.concurrency);
    this.rateLimit = limiterFromConfig(config.rateLimit);
    this.dedup = new Map();
    this.controllers = new Set();
    this.stats = { answered: 0, failed: 0, groupEvents: 0, lastGroupEventAt: 0 };

    // 人设：prompts/system.md 改完下一条消息就生效
    this.systemPrompt = config.systemPrompt;
    this.promptMtime = 0;
  }

  #liveTasks() {
    const items = [];
    for (const c of Object.values(this.issues?.rotation?.cases || {})) {
      const status = c.paused ? '暂停计时' : c.handoff ? '待复核交接' : c.responded ? '已回复，待核实归属' : c.messageId ? '等待群成员回复' : '待发协调消息';
      items.push('Issue #'+c.number+' · '+status);
    }
    const states = {queued:'排队',running:'处理中',retry_wait:'待重试',pr_opened:'已提 PR，等待审核或测试',failed:'失败，需核查'};
    for (const job of Object.values(this.issues?.store?.jobs || {})) {
      if (!states[job.status] || job.followUpStopped || (job.status==='failed' && Date.now()-job.updatedAt>7*86400_000)) continue;
      items.push('Issue #'+job.number+(job.prNumber?' → PR #'+job.prNumber:'')+' · '+
        (job.revisionQueued?'待返工':states[job.status])+(job.attempts?' · 已尝试 '+job.attempts+' 次':''));
    }
    if(this.cc?.pending) items.push('开发助手等待本人审批');
    return items;
  }

  async start() {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const info = await this.feishu.getBotInfo();
        this.bot = { open_id: info.open_id || '', app_name: this.config.botName || info.app_name || 'RedQueen' };
        this.log.info(`机器人身份：${this.bot.app_name}（open_id=${this.bot.open_id || '未返回'}）`);
        return this.bot;
      } catch (err) {
        this.log.warn(`获取机器人信息失败（第 ${attempt} 次）：${err.message}`);
        if (attempt === 3) this.log.warn('将继续运行，但群聊 @ 识别可能失效；请检查 App ID/Secret');
        else await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
    return this.bot;
  }

  shutdown() {
    this.issues?.shutdown();
    this.cc?.stop('红皇后正在退出');
    this.gr?.stop();
    this.unitKeys?.stop();
    for (const controller of this.controllers) controller.abort();
    this.sessions.flush?.();
  }

  #isDuplicate(messageId) {
    if (!messageId) return false;
    if (this.dedup.has(messageId)) return true;
    this.dedup.set(messageId, Date.now());
    if (this.dedup.size > MAX_DEDUP) {
      const cutoff = Date.now() - DEDUP_TTL_MS;
      for (const [id, ts] of this.dedup) if (ts < cutoff) this.dedup.delete(id);
    }
    return false;
  }

  #isAdmin(userOpenId) {
    return Boolean(this.config.ownerOpenId) && userOpenId === this.config.ownerOpenId;
  }

  /**
   * 事件入口：立刻返回，真正的处理在后台进行（飞书要求长连接事件尽快 ack）。
   * 返回后台任务的 Promise，测试里可以 await。
   */
  onEvent(raw) {
    // v2 事件在 SDK 里被拍平到顶层，这里同时兼容两种形态
    const event = raw?.event?.message ? raw.event : raw;
    const message = event?.message;
    const sender = event?.sender;
    if (!message) return Promise.resolve();

    try {
      if (this.#isDuplicate(message.message_id)) {
        this.log.debug(`重复推送，已忽略：${message.message_id}`);
        return Promise.resolve();
      }
      const recall = this.feishu.recall?.intercept(message, sender, this.bot);
      if (recall) return recall;
      const management = this.work?.command(message, sender);
      if (management) return management;
      // 群消息先交给议题流水线看一眼（@ 了主人的才处理）。长连接只推人发的消息；
      // 机器人发的（中台通报等）由流水线定时读群拿到，同一条消息只处理一次
      if (message.chat_type === 'group') {
        this.stats.groupEvents += 1;
        this.stats.lastGroupEventAt = Date.now();
        if (this.stats.groupEvents === 1) this.log.info('收到第一条群消息事件：群消息推送正常（自动接单依赖它）');
      }
      const screening = message.chat_type === 'group' ? this.issues?.inspectGroupMessage({ message, sender }) : null;
      if (screening?.coordination) return screening;
      const userOpenId = sender?.sender_id?.open_id || '';
      let { text, supported } = extractMessageText(message);
      const command = supported && text ? parseCommand(text) : null;
      const quota = command?.name === 'unitQuota';
      if (quota && (sender?.sender_type !== 'user' || !userOpenId)) return Promise.resolve();
      if (!shouldRespond({ message, sender, bot: this.bot, config: this.config,
        replyPrivate: this.contacts ? (id) => quota || this.contacts.canReply(id) : undefined })) return screening || Promise.resolve();
      const rateKey = userOpenId || message.chat_id;

      const verdict = this.rateLimit.take(rateKey, {
        bypass: this.config.rateLimit.ownerBypass && this.#isAdmin(userOpenId),
      });
      if (!verdict.ok) return this.#replyRateLimited(message, rateKey, verdict);

      if (!supported) {
        return this.#replyText(message, `目前我只理解文本消息（收到的是 ${message.message_type}）。可以把内容转成文字再发我。`);
      }
      if (!text) return Promise.resolve();

      const sessionKey = sessionKeyOf(message, userOpenId);
      if (command) {
        const task = () => this.#handleCommand(command, { message, sessionKey, userOpenId });
        // 清空和压缩都要等这个会话正在进行的回答结束，不能和它同时改历史
        return command.name === 'reset' || command.name === 'compact' ? this.queue.run(sessionKey, task) : task();
      }
      if (looksLikeUnknownCommand(text)) {
        return this.#replyText(message, `没有这个命令：${text.trim()}。发 /帮助 查看可用命令。`);
      }

      this.log.info(`收到消息 chat=${message.chat_id} type=${message.chat_type} user=${userOpenId} text="${brief(text, 120)}"`);
      // 用飞书「回复」引用了某条消息的：把被引用那条的内容带上，不然「1.是 2.没有替代」这类回复谁也看不懂在答什么。
      // 放在排队任务里再取，同一个会话里的消息顺序不会因为取引用而乱
      const withQuote = () => this.#withQuote(message, text);
      // 接入 Claude Code 后，主人私聊的消息交给它；群里照旧由红皇后回答
      if (this.cc?.active && message.chat_type === 'p2p' && this.#isAdmin(userOpenId)) {
        if (this.cc.pending) {
          return this.#replyText(message, `有一个操作在等你审批：${this.cc.pending.summary}\n回 /cc 批 允许，/cc 不批 [原因] 拒绝。`);
        }
        const notice = this.cc.running ? this.#replyText(message, '上一条还在做，这条排在它后面。要打断就发 /cc 停。') : null;
        // 排队期间主人可能已经 /cc 关 了，轮到时再看一次
        const task = async () => (this.cc.active ? this.#answerWithClaudeCode({ message, text: await withQuote() }) : this.#answer({ message, text: await withQuote(), sessionKey, userOpenId }));
        return Promise.all([notice, this.queue.run(sessionKey, task)]);
      }
      return this.queue.run(sessionKey, async () => this.#answer({ message, text: await withQuote(), sessionKey, userOpenId }));
    } catch (err) {
      this.log.error('处理事件异常：', err);
      return Promise.resolve();
    }
  }

  /** 引用回复：返回「【这条消息是在回复下面这条消息】…」加正文；读不到被引用的消息就原样返回 */
  async #withQuote(message, text) {
    const quote = await getQuote({api:this.feishu,message,config:this.config,extract:extractMessageText,
      peers:this.work?.peers,self:'红皇后',log:this.log});
    return quote ? quote+'\n【回复内容】\n'+text : text;
  }

  /** 压缩一个会话的上下文（手动 /压缩 和自动都走这里）；预留四分之一预算给原样保留的最近几轮 */
  #compact(sessionKey, { focus = '', signal } = {}) {
    return compactSession({
      provider: this.provider,
      sessions: this.sessions,
      key: sessionKey,
      keepTokens: Math.floor(this.config.contextBudgetTokens * 0.25),
      focus,
      signal,
    }).catch((err) => ({ ok: false, reason: describeProviderError(err) }));
  }

  async #replyRateLimited(message, key, verdict) {
    if (!this.rateLimit.hint(key, this.config.rateLimit.noticeCooldownMs)) return;
    const seconds = Math.max(1, Math.ceil(verdict.retryAfterMs / 1000));
    this.log.warn(`限流：user=${key} chat=${message.chat_id} 上限=${verdict.limit}/分钟 scope=${verdict.scope}`);
    const text = verdict.scope === 'global'
      ? `⏳ 现在用的人太多（全局限 ${verdict.limit} 条/分钟），请约 ${seconds} 秒后再试。`
      : `⏳ 发得太快了：每人每分钟最多 ${verdict.limit} 条，请约 ${seconds} 秒后再试。`;
    await this.#replyText(message, text);
  }

  async #replyText(message, text) {
    try {
      await this.feishu.replyText(message.message_id, text);
      return true;
    } catch (err) {
      this.log.warn(`回复文本失败：${err.message}`);
      return false;
    }
  }

  /** 先用卡片实体接口创建，再按 card_id 回复；比内联卡片 JSON 更稳定 */
  async #replyCard(message, cardJson) {
    try {
      const cardId = await this.feishu.createCard(cardJson);
      await this.feishu.replyMessage(message.message_id, {
        msgType: 'interactive',
        content: { type: 'card', data: { card_id: cardId } },
      });
      return true;
    } catch (err) {
      this.log.warn(`发送卡片失败，改用文本：${err.message}`);
      const body = cardJson?.body?.elements?.map((e) => e.content).filter(Boolean).join('\n\n') || '发送卡片失败';
      return this.#replyText(message, body);
    }
  }

  /**
   * 发最终回答。超过一张卡片容量的拆成多张依次发，不丢内容：
   * 流式卡片放第一段，其余段各发一张卡片；底部小字挂在最后一张上。
   */
  async #deliverAnswer(message, streamer, { title, answer, footer }) {
    const parts = splitAnswer(answer);
    const last = parts.length - 1;
    const withFooter = (i) => (i === last && footer ? `${parts[i]}\n\n${footer}` : parts[i]);
    let next = 0;
    if (streamer) {
      const delivered = await streamer.finalize({ answer: parts[0], status: last === 0 ? footer || ' ' : ' ' });
      if (delivered) next = 1;
    }
    for (let i = next; i <= last; i += 1) {
      if (!await this.#replyCard(message, buildNoticeCard({ title, content: withFooter(i), template: 'red' }))) return false;
    }
    return true;
  }

  async #handleCommand(command, { message, sessionKey, userOpenId }) {
    const admin = this.#isAdmin(userOpenId);
    if (command.error) return this.#replyText(message, command.error);
    if (command.level === LEVEL.ADMIN && !admin) {
      return this.#replyText(message, `${command.usage} 仅管理员可用。`);
    }
    switch (command.name) {
      case 'unitQuota': {
        if (message.chat_type !== 'p2p') return this.#replyText(message, '请私聊我发送 /查询额度，不要发送 API Key。');
        if (this.contacts?.list().blocked.some(b => b.open_id === userOpenId)) return;
        const code = command.args[0]?.toUpperCase() || '';
        if (command.args.length > 1 || (code && !/^P-\d{2,}-\d{2,}$/.test(code))) {
          return this.#replyText(message, '请发送 /查询额度，或 /查询额度 P-01-01。不要发送 API Key。');
        }
        let ack;
        try {
          const acknowledge = () => ack ??= this.#replyText(message, '正在查询额度…');
          // Name-only blocks require a directory check before any response.
          if (!this.contacts?.list().blocked.length) acknowledge();
          const reply = await this.memberQuota.query(userOpenId, code, {
            verified: acknowledge,
            partial: async text => {
              await acknowledge();
              return this.#replyText(message, text);
            },
          });
          await ack;
          if (reply) return this.#replyText(message, reply);
        } catch {
          await ack;
          this.log.warn('研究单元额度查询失败，未返回金额');
          return this.#replyText(message, '暂时无法核实额度，请稍后重试。无需发送 API Key。');
        }
        return;
      }
      case 'help':
        return this.#replyCard(message, buildHelpCard({ provider: this.provider.label, tools: this.tools.names, admin }));
      case 'reset': {
        const removed = this.sessions.reset(sessionKey);
        if(message.chat_type==='p2p' && userOpenId===this.config.ownerOpenId) this.work?.clearConversation();
        return this.#replyText(message, removed > 0 ? `已清空上下文（${removed} 条）。` : '当前会话没有上下文。');
      }
      case 'compact': {
        const r = await this.#compact(sessionKey, { focus: command.args.join(' ') });
        if (!r.ok) return this.#replyText(message, `没有压缩：${r.reason}`);
        return this.#replyText(message, `已压缩：把较早的 ${r.summarized} 条消息写成摘要，最近 ${r.kept} 条原样保留。上下文约 ${r.before} → ${r.after} token。想看摘要写了什么，可以直接问我「你现在记得什么」。`);
      }
      case 'context': {
        const history = this.sessions.history(sessionKey);
        const budget = this.config.contextBudgetTokens;
        const used = historyTokens(history);
        const pct = this.config.contextCompactPercent;
        return this.#replyText(message, [
          `当前对话：${history.length} 条消息，约 ${used} token（预算 ${budget}，占 ${Math.round((used / budget) * 100)}%）${hasSummary(history) ? '；开头是一份压缩过的摘要' : ''}`,
          pct > 0 ? `占到 ${pct}%（约 ${Math.round((budget * pct) / 100)} token）时自动压缩。` : '没有开自动压缩，超预算会从最老的开始丢。',
          '/压缩 现在就压缩，/new 整个清掉。',
        ].join('\n'));
      }
      case 'id':
        return this.#replyText(message, `chat_id：${message.chat_id}\n你的 open_id：${userOpenId || '未知'}\n会话类型：${message.chat_type}`);
      case 'model':
        if (command.args.length) {
          if (!admin || message.chat_type !== 'p2p') return this.#replyText(message, '仅管理员私聊可切换模型。');
          const mode = command.args.join(' ').toLowerCase();
          if (!['auto', 'claude', 'codex'].includes(mode)) return this.#replyText(message, '用法：' + command.usage);
          if (!this.provider.quota) return this.#replyText(message, '尚未配置 Claude 和 Codex 双后端。');
          this.provider.quota.select(mode);
          return this.#replyText(message, '已切换，下一轮生效。' + this.provider.label +
            (mode === 'auto' ? '（自动切换已启用）' : '。恢复自动切换请发 /模型 auto'));
        }
        return this.#replyText(message, `当前模型：${this.provider.label}`);
      case 'service':
        return this.#replyCard(message, buildServiceCard({ rows: this.#serviceRows() }));
      case 'usage':
        if (!this.usage) return this.#replyText(message, '没有启用用量统计。');
        return this.#replyCard(message, buildNoticeCard({ title: 'RedQueen · API 用量', content: this.usage.report(), template: 'red' }));
      case 'fix':
        return this.#startFix(command, message);
      case 'jobs':
        if (!this.issues) return this.#replyText(message, '议题流水线没有启用。');
        return this.#replyCard(message, buildServiceCard({ title: 'RedQueen · 议题任务', rows: this.issues.statusRows() }));
      case 'cc':
        return this.#handleCc(command, message);
      case 'gr':
        if (command.args[0] === '降额') {
          const hive = this.config.greatrouter?.unitChatId;
          if (!admin || !(message.chat_type === 'p2p' || (message.chat_type === 'group' && hive && message.chat_id === hive))) {
            return this.#replyText(message, '仅限管理员本人在私聊或 Hive 明确发起。');
          }
          try {
            const result = await this.unitKeys.ownerDecrease(command.args.slice(1), {
              sender:userOpenId, chatId:message.chat_id, chatType:message.chat_type,
            });
            return this.#replyText(message, result);
          } catch (err) { return this.#replyText(message, err.message); }
        }
        return this.#handleGr(command, message);
      case 'dm':
        return this.#handleDm(command, message);
      default:
        return this.#replyText(message, '这个命令还没有实现。');
    }
  }

  #startFix(command, message) {
    if (!this.issues?.ready) return this.#replyText(message, '议题流水线不可用：.env 里没有配置 GITHUB_TOKEN。');
    const number = Number.parseInt(String(command.args[0] || '').replace(/^#/, ''), 10);
    if (!Number.isInteger(number) || number <= 0) return this.#replyText(message, `用法：${command.usage}`);
    const flags = command.args.slice(1);
    const force = flags.some((a) => /^(强制|force|-f)$/i.test(a));
    const dryRun = flags.some((a) => /^(演练|dry|dry-run|--dry-run)$/i.test(a));
    const { queued, job, ahead } = this.issues.enqueue(number, { source: 'command', messageId: message.message_id }, { force, dryRun });
    if (!queued) {
      const hint = ['queued', 'running'].includes(job.status) ? '' : '。要重做请加「强制」';
      return this.#replyText(message, `#${number} 当前状态：${job.note || job.status}${hint}`);
    }
    return this.#replyText(message, ahead > 0 ? `#${number} 已加入队列，前面还有 ${ahead} 个。` : `开始处理 #${number}。完成后在这里回复。`);
  }

  async #handleGr(command, message) {
    const gr = this.gr;
    if (!gr?.configured) return this.#replyText(message, '没有配置 GreatRouter：在 .env 里设置 MAIL_IMAP_USER、MAIL_IMAP_PASSWORD（收验证码的邮箱）后重启。');
    const title = 'RedQueen · GreatRouter';
    switch (grAction(command.args[0])) {
      case 'status': {
        const rows = gr.statusRows();
        if (this.unitKeys) rows.push(this.unitKeys.statusRow());
        // 没登录时不在这里自动登录（登录会往邮箱发验证码），要登录发 /gr 登录
        if (gr.loggedIn) {
          try {
            const me = await gr.me();
            if (me.balance != null) rows.push(['余额', `$${me.balance.toFixed(2)}（累计充值 $${(me.recharged ?? 0).toFixed(2)}，累计消费 $${(me.consumed ?? 0).toFixed(2)}）`]);
            const keys = await gr.listKeys();
            const total = keys.reduce((s, k) => s + k.spent, 0);
            rows.push(['key', `${keys.length} 个（平台上限 ${MAX_KEYS}），累计已花 $${total.toFixed(2)}`]);
            for (const k of keys) {
              const limit = k.limit == null ? '不限额' : `上限 $${Number(k.limit).toFixed(2)}`;
              const owner = this.unitKeys?.ownerOf(k.id) || '个人';
              rows.push([k.name || '（无名）', `${owner} · ${k.prefix}…${k.tail} · 已花 $${k.spent.toFixed(2)} / ${limit} · ${k.status || '—'} · 最近使用 ${k.lastUsedAt ? fmtTime(k.lastUsedAt) : '—'}`]);
            }
          } catch (err) {
            rows.push(['key', `读取失败：${err.message}`]);
          }
        }
        return this.#replyCard(message, buildServiceCard({ title, rows }));
      }
      case 'login': {
        if (gr.loggedIn) {
          const r = await gr.check();
          if (r.ok && !r.relogged) return this.#replyText(message, '已经登录着，令牌可用。');
          if (r.ok) return this.#replyText(message, '原来的令牌失效了，已重新登录。');
        }
        await this.#replyText(message, '正在登录 GreatRouter：请平台往邮箱发验证码，收到后自动填，最多等 3 分钟。');
        try {
          await gr.login({ reason: '主人发 /gr 登录' });
          return this.#replyText(message, '已登录 GreatRouter。发 /gr 看各个 key。');
        } catch (err) {
          this.log.warn(`GreatRouter 登录失败：${err.message}`);
          return this.#replyText(message, `登录失败：${err.message}`);
        }
      }
      case 'auth': {
        const oauth = gr.oauth;
        if (!oauth) return this.#replyText(message, '这个版本没带主账户授权模块，重启红皇后再试。');
        if (oauth.authorized) {
          try {
            await gr.listKeys();
            return this.#replyText(message, '主账户已经授权过了，令牌可用。发 /gr 看 key。');
          } catch { /* 令牌失效，往下走重新授权 */ }
        }
        let url;
        try {
          ({ url } = await oauth.begin());
        } catch (err) {
          return this.#replyText(message, `授权起不来：${err.message}`);
        }
        await this.#replyText(message, [
          'GreatRouter 主账户授权：在电脑的浏览器里打开这个链接，登录主账户并同意授权。',
          url,
          '同意后浏览器会跳到本机的一个页面上，看到「授权完成」就好了。15 分钟内有效；不等了重发 /gr 授权。',
          '勾选范围时至少要「Key 列表」和「调整额度和停用 Key」，红皇后要靠这两项管研究单元的 key。',
        ].join('\n'));
        try {
          await oauth.waitForCallback();
          return this.#replyText(message, '授权完成。以后用官方接口管研究单元的 key。发 /gr 对账 试一次。');
        } catch (err) {
          return this.#replyText(message, `授权没有完成：${err.message}`);
        }
      }
      case 'raw': {
        try {
          const text = JSON.stringify(await gr.rawKeys(), null, 1);
          return this.#replyText(message, text.slice(0, 3500));
        } catch (err) {
          return this.#replyText(message, `读取失败：${err.message}`);
        }
      }
      case 'sync': {
        if (!this.unitKeys?.enabled) return this.#replyText(message, '研究单元 key 对账没开：要配中台 MCP（CLAIN_MCP_TOKEN）。');
        if (!gr.loggedIn && !gr.oauthReady) return this.#replyText(message, 'GreatRouter 还没登录，先发 /gr 登录 或 /gr 授权。');
        try {
          const r = await this.unitKeys.run({ manual: true });
          const rows = [
            ['研究单元', r.units.length ? r.units.map((u) => `${u.code} 累计换得 $${u.quota.toFixed(2)}${u.hasKey ? '' : '（中台还没存 key）'}`).join('；') : '还没有研究单元换过 API 额度'],
            ['调整', r.actions.length ? r.actions.join('；') : '都对得上，没有调整'],
          ];
          if (r.warnings.length) rows.push(['要你看', r.warnings.join('；')]);
          if (r.notes.length) rows.push(['提醒', '已私聊发你']);
          return this.#replyCard(message, buildServiceCard({ title: `${title} · 研究单元 key 对账`, rows }));
        } catch (err) {
          this.log.warn(`研究单元 key 对账失败：${err.message}`);
          return this.#replyText(message, `对账失败：${err.message}`);
        }
      }
      default:
        return this.#replyText(message, `用法：${command.usage}`);
    }
  }

  async #handleDm(command, message) {
    const c = this.contacts;
    if (!c) return this.#replyText(message, '私聊设置不可用。');
    const show = () => {
      const { blocked, reply } = c.list();
      const fmt = (rows) => (rows.length ? rows.map((r) => r.name || r.open_id).join('、') : '（无）');
      return [
        '私聊设置：',
        `· 主动私聊：默认对所有人开放；已禁止：${fmt(blocked)}`,
        `· 私聊会回复：${fmt(reply)}`,
        '',
        '普通私聊只回复主人和回复名单中的人。/查询额度 单独核验成员身份。被禁止的人不发 Key、不提供额度。',
        `用法：${command.usage}`,
      ].join('\n');
    };
    const [action, ...rest] = command.args;
    const name = rest.join(' ').trim();
    if (!action) return this.#replyText(message, show());
    const word = String(action).toLowerCase();
    if (['禁止', 'deny', '禁'].includes(word)) {
      if (!name) return this.#replyText(message, `用法：${command.usage}`);
      c.deny(name);
      return this.#replyText(message, `已禁止私聊：${name}（也不再回复他的私聊）`);
    }
    if (['恢复', '允许', 'allow', 'dm', 'unblock'].includes(word)) {
      if (!name) return this.#replyText(message, `用法：${command.usage}`);
      const n = c.unblock(name);
      return this.#replyText(message, n ? `已恢复主动私聊：${name}` : `本来就可以主动私聊：${name}`);
    }
    if (!['回复', 'reply'].includes(word)) return this.#replyText(message, `用法：${command.usage}`);
    if (!name) return this.#replyText(message, `用法：${command.usage}`);
    const r = await this.feishu.findMemberByName(name).catch((err) => ({ error: err.message }));
    if (!r.hit) {
      return this.#replyText(message, `加不了「${name}」：${r.error}${r.candidates?.length ? `\n候选：${r.candidates.join('；')}` : ''}`);
    }
    c.allow('reply', r.hit.open_id, r.hit.name);
    return this.#replyText(message, `已允许回复私聊：${r.hit.name}（在「${r.hit.chat}」里找到）`);
  }

  #handleCc(command, message) {
    const cc = this.cc;
    if (!cc?.available) return this.#replyText(message, '没有配置 Claude Code：在 .env 里设置 CC_REPOS（如 红皇后=D:\\RedQueen\\repo）后重启。');
    if (message.chat_type !== 'p2p') return this.#replyText(message, '/cc 只能在私聊里用。');
    const [word = '', ...rest] = command.args;
    const action = ccAction(word);
    const repoLine = () => `仓库：${cc.repo().name}（${cc.repo().dir}）`;
    switch (action) {
      case 'status':
        return this.#replyCard(message, buildServiceCard({ title: 'RedQueen · Claude Code', rows: cc.statusRows() }));
      case 'on': {
        const r = cc.enable(rest[0]);
        if (!r.ok) return this.#replyText(message, r.error);
        this.log.info(`主人接入 Claude Code：${r.repo.name}`);
        return this.#replyText(message, `已接入 Claude Code。现在私聊我的消息都交给它。\n${repoLine()}\n改文件直接改，跑命令要你回 /cc 批。换仓库 /cc 切 <仓库>，开新会话 /cc 新，断开 /cc 关。`);
      }
      case 'off': {
        const { stopped } = cc.disable();
        this.log.info('主人断开 Claude Code');
        return this.#replyText(message, `已断开 Claude Code${stopped ? '，正在跑的那一轮已中断' : ''}。私聊消息恢复由红皇后回答。`);
      }
      case 'switch': {
        if (!rest[0]) return this.#replyText(message, `用法：/cc 切 <仓库>。可选：${cc.repos.map((r) => r.name).join('、')}`);
        const r = cc.switchTo(rest[0]);
        if (!r.ok) return this.#replyText(message, r.error);
        return this.#replyText(message, `已切到 ${r.repo.name}（${r.repo.dir}），${r.resumed ? '接着这个仓库上次的会话' : '开新会话'}。${cc.active ? '' : '\n现在还没接入，发 /cc 开 接入。'}`);
      }
      case 'new': {
        const r = cc.newSession();
        if (!r.ok) return this.#replyText(message, r.error);
        return this.#replyText(message, `${cc.repo().name} 下一条消息开新会话${r.had ? '（上次的会话不再接着聊）' : ''}。`);
      }
      case 'stop':
        return this.#replyText(message, cc.stop() ? '已中断正在跑的这一轮。' : '现在没有在跑的。');
      case 'allow':
        return this.#replyText(message, cc.answer(true) ? '已批准，继续。' : '现在没有要审批的操作。');
      case 'deny':
        return this.#replyText(message, cc.answer(false, rest.join(' ')) ? '已拒绝，告诉它了。' : '现在没有要审批的操作。');
      default:
        return this.#replyText(message, `用法：${command.usage}`);
    }
  }

  /** 把一条私聊交给 Claude Code，流式写进卡片；要审批时另发一条提示 */
  async #answerWithClaudeCode({ message, text }) {
    const cc = this.cc;
    const repo = cc.repo();
    const memo = this.work?.context(message,text);
    const tracked = this.work?.begin(message,extractMessageText(message).text);
    const title = (cc.quota ? '开发助手 · ' : 'Claude Code · ') + repo.name;
    let streamer = null;
    try {
      streamer = await this.#openStreamCard(message, { title, initialText: '正在处理…' });
    } catch (err) {
      this.log.warn(`卡片流式不可用，Claude Code 结果一次性回复：${err.message}`);
    }
    this.log.info('交给 Claude Code（'+repo.name+'）');
    let answer = '';
    try {
      const result = await cc.run({
        text: memo || message.parent_id ? DATA_RULE+'\n'+(memo||'')+'\n【本次消息】\n'+text : text,
        onText: (t) => streamer?.push(ELEMENT.ANSWER, clampText(t)),
        onStep: (step) => streamer?.push(ELEMENT.STATUS, buildStatus(step)),
        onApproval: (req) => this.#replyCard(message, buildNoticeCard({
          title: req.provider === 'Codex' ? '⏸ Codex 要你批准' : '⏸ Claude Code 要你批准',
          template: 'orange',
          content: [
            `**${req.tool}**`,
            '```',
            clampText(req.tool === 'Bash' || req.tool === 'PowerShell' ? String(req.input.command ?? '') : JSON.stringify(req.input, null, 2), 2000),
            '```',
            req.reason ? `> ${req.reason}` : '',
            `回 \`/cc 批\` 允许，\`/cc 不批 [原因]\` 拒绝。${Math.round(this.config.cc.approvalTimeoutMs / 60_000)} 分钟没回按不批处理。`,
          ].filter(Boolean).join('\n'),
        })),
      });
      answer = result.text || '';
      if (result.error) answer = answer ? `${answer}\n\n⚠️ ${result.error}` : `⚠️ ${result.error}`;
      if (!answer) answer = '（Claude Code 没有给出文字回复）';
      const footer = [
        (result.provider || 'Claude Code') + ' · ' + repo.name,
        `${(result.elapsedMs / 60_000).toFixed(1)} 分钟`,
        result.cost ? `约 $${result.cost.toFixed(2)}` : '',
        result.sessionId ? `会话 ${result.sessionId.slice(0, 8)}` : '',
      ].filter(Boolean).join(' · ');
      const posted = await this.#deliverAnswer(message, streamer, { title, answer, footer });
      this.work?.finish(tracked, !posted ? '回复未送达，待核实' : result.error || result.stopped || !result.text ? '开发结果待核实' : needsInput(answer)?'等你补充':'已答复',repo.name);
      this.log.info((result.provider || 'Claude Code') + ` 完成（${repo.name}）${result.elapsedMs}ms 约 $${(result.cost || 0).toFixed(3)}${result.error ? ` 出错：${brief(result.error, 200)}` : ''}`);
    } catch (err) {
      this.work?.finish(tracked,'开发中断，待核实',repo.name);
      this.log.error(`Claude Code 失败：${err.message}`);
      if (streamer) await streamer.fail(err.message);
      else await this.#replyCard(message, buildErrorCard({ message: err.message }));
    }
  }

  #serviceRows() {
    const uptime = Math.floor((Date.now() - this.startedAt) / 1000);
    const h = Math.floor(uptime / 3600);
    const m = Math.floor((uptime % 3600) / 60);
    const rl = this.rateLimit.snapshot();
    return [
      ['运行时长', `${h} 小时 ${m} 分`],
      ['进程', `pid ${process.pid} · Node ${process.version} · ${process.platform}`],
      ['模型', this.provider.label],
      ['工具', this.tools.names.join('、') || '无'],
      ['会话', `${this.sessions.size} 个`],
      ['并发', `${this.semaphore.active}/${this.semaphore.limit}，排队 ${this.semaphore.waiters.length}`],
      ['限流', `窗口内 ${rl.globalHits} 条，已拦截 ${rl.limited.user + rl.limited.global} 次`],
      ['对话', `完成 ${this.stats.answered}，失败 ${this.stats.failed}`],
      ...(this.gr?.configured ? [['GreatRouter', this.gr.loggedIn ? '已登录（/gr）' : '未登录（/gr 登录）']] : []),
      ...(this.cc?.available ? [['Claude Code', this.cc.active ? `已接入（${this.cc.repo()?.name}）${this.cc.running ? '，正在跑' : ''}` : '未接入（/cc 开）']] : []),
      ['群消息事件', this.stats.groupEvents
        ? `${this.stats.groupEvents} 条，最近 ${new Date(this.stats.lastGroupEventAt).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}`
        : '启动以来 0 条（自动接单依赖群消息推送）'],
      ...(this.usage ? [['今日 API 用量', (() => {
        const s = this.usage.summarize(beijingDate());
        return `${formatCost(s.cost)}，${s.total.calls} 次请求（详情 /用量）`;
      })()]] : []),
    ];
  }

  #currentPrompt() {
    const file = this.config.systemPromptSource === 'file' ? this.config.systemPromptFile : '';
    if (!file) return this.systemPrompt;
    try {
      const mtime = fs.statSync(file).mtimeMs;
      if (mtime !== this.promptMtime) {
        const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
        if (text) {
          if (this.promptMtime) this.log.info('人设文件已更新，下一轮起生效');
          this.systemPrompt = text;
        }
        this.promptMtime = mtime;
      }
    } catch {
      /* 文件暂时读不到时沿用上一次的内容 */
    }
    return this.systemPrompt;
  }

  async #openStreamCard(message, { title = this.bot.app_name, initialText } = {}) {
    const card = buildAnswerCard({
      title,
      ...(initialText ? { initialText } : {}),
      streaming: true,
      printStep: this.config.stream.printStep,
      printFrequencyMs: this.config.stream.printFrequencyMs,
    });
    const cardId = await this.feishu.createCard(card);
    await this.feishu.replyMessage(message.message_id, {
      msgType: 'interactive',
      content: { type: 'card', data: { card_id: cardId } },
    });
    return new CardStreamer({
      feishu: this.feishu,
      cardId,
      intervalMs: this.config.stream.intervalMs,
      logger: this.log.child('card'),
    });
  }

  async #answer({ message, text, sessionKey, userOpenId }) {
    await this.semaphore.acquire();
    const controller = new AbortController();
    this.controllers.add(controller);
    const started = Date.now();
    let tracked;
    const ownerDm = message.chat_type === 'p2p' && this.#isAdmin(userOpenId);
    const memo = ownerDm ? this.work?.context(message,text) : '';
    if(ownerDm) tracked=this.work?.begin(message,extractMessageText(message).text);
    let streamer = null;

    try {
      if (this.config.stream.enabled) {
        try {
          streamer = await this.#openStreamCard(message);
        } catch (err) {
          this.log.warn(`卡片流式不可用，降级为一次性回复：${err.message}`);
        }
      }

      const toolCtx = { userOpenId, chatId: message.chat_id, chatType: message.chat_type, isOwner: this.#isAdmin(userOpenId) };
      // 历史快满了先自动压缩：把较早的对话写成摘要，比直接从最老的丢要好；压缩失败就退回原来的丢法
      const pct = this.config.contextCompactPercent;
      if (pct > 0 && historyTokens(this.sessions.history(sessionKey)) + estimateTokens(text) > (this.config.contextBudgetTokens * pct) / 100) {
        streamer?.push(ELEMENT.STATUS, buildStatus('对话比较长，先压缩一下上下文…'));
        const r = await this.#compact(sessionKey, { signal: controller.signal });
        if (r.ok) this.log.info(`自动压缩上下文 chat=${message.chat_id}：${r.summarized} 条 → 摘要，约 ${r.before} → ${r.after} token`);
        else this.log.warn(`自动压缩上下文没成功（${r.reason}），超预算的部分会从最老的丢`);
      }
      const budget = Math.max(1,this.config.contextBudgetTokens - (memo ? estimateTokens(memo) : 0));
      const fitted = fitHistory(this.sessions.history(sessionKey), { budget });
      const result = await this.provider.runTurn({
        system: this.#currentPrompt() + ROUTER_POLICY + DATA_RULE,
        history: fitted.messages.map(m=>({...m,content:m.content.replace(/GreatRouter 上已有 20 个 key，到平台上限 20 了/g,'［旧额度告警已失效］')})),
        input: memo ? memo+'\n【本次消息】\n'+text : text,
        tools: this.tools.definitions(toolCtx),
        executeTool: (name, input) => this.tools.execute(name, input, toolCtx),
        onText: (visible) => streamer?.push(ELEMENT.ANSWER, clampText(visible || ' ')),
        onToolCall: ({ name }) => streamer?.push(ELEMENT.STATUS, buildStatus(`${TOOL_STATUS[name] || name}…`)),
        signal: controller.signal,
      });

      let answer = result.text?.trim() || '';
      if (result.refusal) {
        answer = answer || '这个请求被模型的安全策略拒绝了，换个说法或拆小一点再试。';
        this.log.warn(`模型拒答：category=${result.refusal.category}`);
      } else if (!answer) {
        answer = '（模型没有给出文字回复）';
      }
      if (result.truncated) answer += '\n\n> 回答达到长度上限，已截断。';

      const notes = [];
      if (fitted.dropped > 0) notes.push(`上下文过长，本轮略过了最早的 ${fitted.dropped} 条`);
      // 底部用量小字：SHOW_FOOTER 打开时所有会话都显示；没打开时也给主人私聊显示（群里不显示）
      const footer = this.config.showFooter || (ownerDm && this.config.ownerUsageFooter)
        ? buildFooter({
          provider: result.model || this.provider.label,
          elapsedMs: Date.now() - started,
          usage: result.usage,
          cost: costOf(result.usage, result.model || this.provider.model),
          note: notes.join('；'),
        })
        : notes.join('；');

      const posted = await this.#deliverAnswer(message, streamer, { title: this.bot.app_name, answer, footer });

      // 跨轮历史只存纯文本，工具结果存不下；至少记下这一轮真的调了哪些工具，免得下一轮看着自己的回答、却找不到依据而自我怀疑
      this.sessions.appendTurn(sessionKey, [
        { role: 'user', content: text },
        { role: 'assistant', content: `${answer}${toolTrace(result.toolCalls)}` },
      ]);
      const failures=result.toolCalls?.filter(t=>t.ok===false).map(t=>t.name) || [];
      const waiting=needsInput(answer);
      this.work?.finish(tracked, !posted ? '回复未送达，待核实' : failures.length || result.truncated || !result.text ? '待核实' : waiting?'等你补充':'已答复',
        waiting ? answer.slice(-130) : failures.length?'工具失败 '+failures.join('、'):result.truncated?'回复被截断':result.toolCalls?.map(t=>t.name).join('、'));
      this.stats.answered += 1;
      const tools = result.toolCalls?.map((c) => c.name).join(',') || '无';
      this.log.info(`回答完成 chat=${message.chat_id} ${Date.now() - started}ms 工具=${tools} 模型=${result.model || this.provider.label}`);
    } catch (err) {
      this.work?.finish(tracked,'回答中断，待核实','请核对已执行步骤');
      this.stats.failed += 1;
      const reason = describeProviderError(err);
      this.log.error(`回答失败 chat=${message.chat_id}：${reason}`);
      if (streamer) await streamer.fail(reason);
      else await this.#replyCard(message, buildErrorCard({ message: reason }));
    } finally {
      this.controllers.delete(controller);
      this.semaphore.release();
    }
  }
}
