import fs from 'node:fs';
import path from 'node:path';

const READ_LIMIT = 2000;
const POLL_INTERVAL = 60_000;
const GRANT_ID = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const CLUSTER_USER = /^[a-z_][a-z0-9_.-]{0,31}$/;
const UNIT_QOS = /^unit_[a-z0-9_]{1,40}$/;
/** 白皇后复核一般 4 分钟内回；超过这个时间还没结果，就在通报下面说一声 */
const REVIEW_TIMEOUT = 20 * 60_000;

// 中台返回的名称只当一行纯文本用：去掉换行和多余空白，过长截断
const cleanName = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 60) : '');

/** 中台 cluster_quota.members → [{ name, owner, user }]；user 是已核对的集群用户名，没核对的为空 */
export function parseMembers(list) {
  return (Array.isArray(list) ? list : []).map((m) => {
    const user = typeof m?.cluster_user === 'string' ? m.cluster_user.trim().toLowerCase() : '';
    return { name: cleanName(m?.name) || '（未具名）', owner: m?.owner === true, user: CLUSTER_USER.test(user) ? user : '' };
  });
}

/**
 * 兑换通报正文。members 有值时写明研究单元里有谁、按中台名单谁能用这个 QOS；
 * review 为真时说明白皇后会在下面回复集群侧的复核结果。
 */
export function noticeText(row) {
  const unit = row.unitName ? `${row.unit} ${row.unitName}` : row.unit;
  const who = row.buyer ? `${row.buyer}为` : '';
  const lines = [`GPU 卡时兑换｜${who}研究单元 ${unit} 兑换了 ${row.hours} 卡时，有效至 ${row.expiry}（北京时间）。`];
  if (Array.isArray(row.members)) {
    const qos = row.qos || '研究单元 QOS';
    const usable = row.members.filter((m) => m.user);
    const others = row.members.filter((m) => !m.user);
    lines.push(
      `研究单元成员 ${row.members.length} 人：${row.members.map((m) => `${m.name}${m.owner ? '（负责人）' : ''}`).join('、') || '中台没有返回成员'}`,
      `按中台名单可用 ${qos}（${usable.length} 人）：${usable.map((m) => `${m.name}（${m.user}）`).join('、') || '暂无'}`,
    );
    if (others.length) lines.push(`暂不能用（还没有核对过的集群账号）：${others.map((m) => m.name).join('、')}`);
    if (usable.length && row.qos) lines.push(`交作业时加 --qos=${row.qos}。`);
  }
  if (row.review) lines.push('白皇后落实后会在本条下回复集群侧的复核结果。');
  return lines.join('\n');
}

export class RedemptionNotices {
  /**
   * @param {object} opts
   * @param {{url:string, token:string}} [opts.peer] 白皇后协作端口；配了就在每条通报发出后请她复核
   */
  constructor({ chatId, stateFile, clain, feishu, logger, peer = null, fetchImpl = fetch, now = Date.now }) {
    this.chatId = chatId;
    this.stateFile = stateFile;
    this.clain = clain;
    this.feishu = feishu;
    this.log = logger;
    this.peer = peer?.url && peer?.token ? peer : null;
    this.fetch = fetchImpl;
    this.now = now;
    this.timer = null;
    this.running = null;
    this.state = null;
  }

  start() {
    if (this.timer || !this.chatId || !this.clain.enabled) return false;
    const refresh = () => {
      void this.poll().then(
        () => this.feishu.continuity?.observe('兑换通报轮询',null),
        error => {
          this.log.warn('兑换通报轮询失败：'+error.message);
          return this.feishu.continuity?.observe('兑换通报轮询',error);
        },
      );
    };
    this.timer = setInterval(refresh, POLL_INTERVAL);
    this.timer.unref?.();
    refresh();
    return true;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  poll() {
    if (!this.running) {
      this.running = this.#poll().finally(() => { this.running = null; });
    }
    return this.running;
  }

  async #poll() {
    if (!this.state) this.state = this.#load();
    // 先跟进已交给白皇后的复核；读中台失败也不耽误
    await this.#followReviews().catch((error) => this.log.warn(`跟进兑换复核失败：${error.message}`));

    const response = JSON.parse(await this.clain.call('read_view', { view: 'compute_grant', limit: READ_LIMIT }));
    const rows = response?.rows;
    if (!Array.isArray(rows) || rows.length !== response.count || rows.length >= READ_LIMIT) {
      throw new Error('中台未返回完整兑换流水');
    }
    const entries = rows.filter((row) => row.layer === 'paper').map((row) => {
      const boughtAt = Date.parse(row.bought_at);
      const hours = Number(row.hours);
      if (!GRANT_ID.test(row.id) || !GRANT_ID.test(row.project_id) || !Number.isFinite(boughtAt) || !Number.isSafeInteger(hours) || hours <= 0 ||
          !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(row.project_code) || !/^\d{4}-\d{2}-\d{2}$/.test(row.expires_on)) {
        throw new Error('中台返回了无法核对的兑换记录');
      }
      return {
        id: row.id, projectId: row.project_id, boughtAt, hours, unit: row.project_code, expiry: row.expires_on,
        unitName: cleanName(row.project_name), buyer: cleanName(row.bought_by_name),
      };
    });
    const sent = new Set(this.state.sent);
    const fresh = entries.filter((row) => row.boughtAt >= this.state.since && !sent.has(row.id));
    fresh.sort((a, b) => a.boughtAt - b.boughtAt || a.id.localeCompare(b.id));
    let count = 0;
    for (const row of fresh) {
      if (sent.has(row.id)) continue;
      const unit = await this.#readUnit(row.projectId);
      const result = await this.feishu.sendMessage('chat_id', this.chatId, {
        msgType: 'text',
        content: { text: noticeText({ ...row, ...unit, review: Boolean(this.peer) }) },
        uuid: row.id,
      });
      if (!result?.message_id) throw new Error('飞书未返回兑换通报的消息 ID');
      sent.add(row.id);
      const reviews = this.peer
        ? [...this.state.reviews, { grantId: row.id, messageId: result.message_id, projectId: row.projectId, hours: row.hours, unit: row.unit, at: this.now(), id: '' }]
        : this.state.reviews;
      this.#save({ ...this.state, sent: [...sent], reviews });
      count += 1;
    }
    if (count) this.log.info(`已通报 ${count} 笔 GPU 卡时兑换`);
    // 刚发的通报立刻交给白皇后，不等下一分钟
    if (count && this.peer) await this.#followReviews().catch((error) => this.log.warn(`交兑换复核失败：${error.message}`));
    return count;
  }

  /** 研究单元的成员和 QOS（中台 cluster_quota）；读失败就整轮重试，不发缺成员的通报 */
  async #readUnit(projectId) {
    const response = JSON.parse(await this.clain.call('read_view', { view: 'cluster_quota', filters: { project_id: projectId }, limit: 5 }));
    const rows = Array.isArray(response) ? response : response?.rows;
    if (!Array.isArray(rows)) throw new Error('中台未返回研究单元的成员名单');
    if (rows.length !== 1) return {};
    const qos = String(rows[0].qos || '').toLowerCase();
    return { members: parseMembers(rows[0].members), qos: UNIT_QOS.test(qos) ? qos : '' };
  }

  /**
   * 每条通报发出后交给白皇后复核（POST /peer/redemption-review），之后按编号查结果。
   * 结果由白皇后自己回复在通报下面；这里只在她出错、查不到或超时时补一句，免得静悄悄没下文。
   * 白皇后重启过（编号查不到）就重新交。
   */
  async #followReviews() {
    const pending = this.state.reviews;
    if (!pending.length) return;
    if (!this.peer) {
      this.#save({ ...this.state, reviews: [] });
      return;
    }
    const keep = [];
    for (const item of pending) {
      let error = '';
      try {
        if (!item.id) {
          const { id } = await this.#peerCall('POST', '/peer/redemption-review', {
            chat_id: this.chatId, message_id: item.messageId, project_id: item.projectId, grant_id: item.grantId, hours: item.hours, from: 'RedQueen',
          });
          if (typeof id !== 'string' || !id) throw new Error('白皇后没有返回复核编号');
          keep.push({ ...item, id });
          continue;
        }
        const r = await this.#peerCall('GET', `/peer/ask/${encodeURIComponent(item.id)}`);
        if (r.status === 'done') {
          const passed = r.passed ?? /✅/.test(r.answer || '');
          this.log.info(`${item.unit} 兑换复核${passed ? '通过' : '未通过'}（白皇后已回复在通报下）`);
          continue;
        }
        if (r.status === 'failed') {
          await this.#replyNotice(item, `白皇后复核出错：${r.error || '未知原因'}。请管理员用 /卡时变化 ${item.unit} 查看。`);
          continue;
        }
      } catch (err) {
        if (err.status === 404 && item.id) {
          keep.push({ ...item, id: '' });
          continue;
        }
        error = err.message;
      }
      if (this.now() - item.at > REVIEW_TIMEOUT) {
        await this.#replyNotice(item, `白皇后 ${Math.round(REVIEW_TIMEOUT / 60_000)} 分钟内没有返回复核结果${error ? `（${error}）` : ''}。请管理员用 /卡时变化 ${item.unit} 查看。`);
        continue;
      }
      if (error && error !== item.error) this.log.warn(`${item.unit} 兑换复核暂未交上：${error}`);
      keep.push({ ...item, error });
    }
    this.#save({ ...this.state, reviews: keep });
  }

  async #peerCall(method, pathname, body) {
    const res = await this.fetch(`${this.peer.url}${pathname}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.peer.token}` },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw Object.assign(new Error(data.error || `白皇后返回 HTTP ${res.status}`), { status: res.status });
    return data;
  }

  async #replyNotice(item, text) {
    try {
      await this.feishu.replyMessage(item.messageId, { msgType: 'text', content: { text: `卡时兑换复核｜${item.unit}：${text}` } });
    } catch (error) {
      this.log.warn(`${item.unit} 复核提醒没有发出：${error.message}`);
    }
    this.log.warn(`${item.unit} 兑换复核没有结果：${text}`);
  }

  #load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (!Number.isFinite(data.since) || !Array.isArray(data.sent)) throw new Error('兑换通报状态格式错误');
      return { ...data, reviews: Array.isArray(data.reviews) ? data.reviews.filter((r) => r && typeof r.messageId === 'string') : [] };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const state = { since: this.now(), sent: [], reviews: [] };
      this.#save(state);
      this.log.info('GPU 卡时兑换通报已建立基线');
      return state;
    }
  }

  #save(state) {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const temporary = `${this.stateFile}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(state), 'utf8');
    fs.renameSync(temporary, this.stateFile);
    this.state = state;
  }
}
