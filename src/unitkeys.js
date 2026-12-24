/**
 * 研究单元 API key 对账：中台「研究单元换 API 额度」↔ GreatRouter 上的 key。
 *
 * 中台规则（0171 / 0186）：API 额度只能由研究单元用名义币换，key 发到研究单元，不发到个人；
 * 一个研究单元一个 key，上限 = 它累计换得的额度（中台视图 unit_api_key.api_quota，美元）。
 *
 * 每隔一段时间对一次（GREATROUTER_SYNC_MINUTES；生产上每 4 小时，按北京时间 00:00 起算）：
 * - 研究单元已有 key（中台存了，掩码尾号对得上 GreatRouter 上唯一一个 key）：仅自动上调已有限额，禁止自动降额。
 * - 研究单元换了额度但还没有 key：在 GreatRouter 建一个（名字 unit-<编号>，上限 = 累计换得），完整 key 私聊发给主人，
 *   由主人在中台「资产盘点 › 研究单元 API key」加密保存（中台现在只有浏览器能存）。存好之前不重复建，上限照样跟着调。
 * - 待换 key（有人移出名单）：只私聊提醒主人，不自动换。
 * - 资源岗在中台提交的 key 操作（0293 unit_key_op）：新建、增额，拒绝删除和降额，办完把结果回填中台。
 *   删除后这个单元的对账已暂停（unit_key_off），整段跳过，不会自动重建；恢复要在中台点「恢复对账」。
 * - 其余的 key 算个人的老 key（兑换规则出来之前开的，不记进中台）：不调、不删，只在快用完时私聊提醒一次，没上限的提醒一次。
 * - 每天中午 12:00（北京时间）私聊主人一份 API 用量日报：研究单元的 key 已用多少、上限多少，个人的 key 单列。
 *
 * 完整 key 只在建好那一刻经过这里，私聊发出去就丢掉，状态文件里只记 key 的编号和尾号。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fmtTime } from './greatrouter.js';

const USD = /^(美元|USD|\$|US\$)$/i;
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const usd = (n) => `$${Number(n).toFixed(2)}`;
const DAILY_AT = 12 * 60;   // 每天 12:00（北京时间）发 API 用量日报
const DAILY_GRACE = 15;     // 宽限 15 分钟：重启、接口慢都还赶得上，过点太久就不补发
const BEIJING_OFFSET = 8 * 3600_000;

/**
 * 下一次整点档还有多少毫秒。间隔按北京时间 00:00 起算：
 * 4 小时就是 00:00、04:00、08:00、12:00、16:00、20:00。
 */
export function nextSlotMs(intervalMs, now = Date.now()) {
  const step = Number(intervalMs);
  if (!(step > 0)) return step || 0;
  const pos = (((Number(now) + BEIJING_OFFSET) % step) + step) % step;
  return pos === 0 ? step : step - pos;
}

/** 中台的掩码（如「sk-…629f」）→ 尾 4 位 */
export function hintTail(hint) {
  const m = String(hint || '').match(/([A-Za-z0-9]{4,})\s*$/);
  return m ? m[1].slice(-4) : '';
}

/** 北京时间的日期（YYYY-MM-DD）和当天第几分钟 */
export function beijingClock(ms) {
  const d = new Date(Number(ms) + 8 * 3600_000);
  return { day: d.toISOString().slice(0, 10), minutes: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

// 英文名保留大小写，空格换成下划线：Sample User → Sample_User（key 名字里不要空格）
const enName = (s) => String(s || '').trim().replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

/**
 * 负责人的英文名（全名，名_姓）：本来就是拉丁字母的（比如 Sample User）直接用；中文名按 data/unit-owner-en.json 里的译名。
 * 没有译名就返回空串，key 只写研究单元编号，不瞎拼。
 */
export function englishName(name, map = {}) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  if (/^[A-Za-z][A-Za-z .'_-]*$/.test(raw)) return enName(raw);
  return map[raw] ? enName(map[raw]) : '';
}

/** key 的名字：unit-<研究单元编号>-<负责人英文名>；没有英文名就退回 unit-<编号> */
export function unitKeyName(code, ownerName, map = {}) {
  const base = `unit-${code}`;
  const en = englishName(ownerName, map);
  return en ? `${base}-${en}` : base;
}

/** 平台上的这把 key 是不是这个研究单元的：unit-<编号> 本身或 unit-<编号>-<英文名> */
function sameUnitKey(k, u) {
  const base = `unit-${u.code || u.id.slice(0, 8)}`;
  const name = String(k.name || '').trim().toLowerCase();
  return name === base.toLowerCase() || name.startsWith(base.toLowerCase() + '-');
}

/** 负责人中文名 → 英文名的映射表放在状态文件旁边；没有就当作没有译名 */
function loadOwnerNames(stateFile) {
  if (!stateFile) return {};
  try {
    return JSON.parse(fs.readFileSync(path.join(path.dirname(stateFile), 'unit-owner-en.json'), 'utf8'));
  } catch {
    return {};
  }
}

/**
 * API 用量日报的正文：研究单元的 key 按尾号（认不出再按名字 unit-<编号>）对上，个人的 key 单列。
 * 只拼文本，不改状态、不发消息，方便测试。
 */
export function buildUsageReport(units, keys, { day = '', balance = null } = {}) {
  const lines = [`API 用量日报${day ? `（${day}）` : ''}`];
  if (balance && Number.isFinite(Number(balance.balance))) {
    const consumed = Number.isFinite(Number(balance.consumed)) ? `，累计消耗 ${usd(balance.consumed)}` : '';
    lines.push(`账户余额 ${usd(balance.balance)}${consumed}`);
  }
  const unitLines = [];
  const matched = new Set();
  for (const u of units) {
    let hits = u.tail ? keys.filter((k) => k.tail === u.tail) : [];
    if (!hits.length) hits = keys.filter((k) => sameUnitKey(k, u));
    const label = `${u.code || u.id.slice(0, 8)}「${u.name}」`;
    if (u.paused) {
      for (const k of hits) matched.add(String(k.id)); // 暂停单元的 key 别当成个人的
      if (u.quota > 0) unitLines.push(`· ${label}：对账已暂停（key 已删除）`);
      continue;
    }
    if (!(u.quota > 0)) continue;
    if (hits.length === 1) {
      const k = hits[0];
      matched.add(String(k.id));
      const percent = k.limit == null ? '' : `（${Math.round((k.spent / k.limit) * 100)}%）`;
      unitLines.push(`· ${label}：已用 ${usd(k.spent)} / 上限 ${k.limit == null ? '不限' : usd(k.limit)}${percent}`);
    } else if (hits.length > 1) {
      unitLines.push(`· ${label}：有 ${hits.length} 把 key 对得上，未统计`);
    } else if (u.hasKey) {
      unitLines.push(`· ${label}：中台存的 key 在平台上认不出，未统计`);
    } else {
      unitLines.push(`· ${label}：还没有 key`);
    }
  }
  const personal = keys.filter((k) => !matched.has(String(k.id)));
  if (unitLines.length) lines.push('', '研究单元：', ...unitLines);
  if (personal.length) {
    lines.push('', '个人 key：');
    for (const k of personal) {
      const percent = k.limit == null ? '' : `（${Math.round((k.spent / k.limit) * 100)}%）`;
      lines.push(`· ${k.name || '未命名'}：已用 ${usd(k.spent)} / 上限 ${k.limit == null ? '不限' : usd(k.limit)}${percent}`);
    }
  }
  if (!unitLines.length && !personal.length) lines.push('', '没有研究单元或 key。');
  return lines.join('\n');
}

export class UnitKeySync {
  /** units[研究单元 id] = { keyId, name, tail, createdAt }：红皇后建了、中台还没存的 key；alerts[keyId] = 提醒时的上限；told[事由] = 提醒过；daily = 日报发过的日期 */
  #state = { units: {}, alerts: {}, told: {}, daily: '' };
  #running = null;
  #timer = null;
  #firstTimer = null;
  #retryTimer = null;
  #reportTimer = null;
  #polling = false;
  #pollFailed = false;
  #reporting = false;
  #failing = false;

  /**
   * gr：GreatRouterClient；clain：ClainMcp；notify(text)：私聊主人；
   * dm(owner, text)：私聊研究单元负责人（owner 是 { name, union_id, open_id }）；
   * announce(text)：把 key 变动通报到群里（换上限、建新 key、私聊了谁）。
   * opts：{ intervalMs, nearCap（个人 key 花到上限的几成提醒，默认 0.9）, maxCreates（一次最多建几个 key）, stateFile }
   */
  constructor({ gr, clain, logger, notify, dm, announce = null, intervalMs = 0, nearCap = 0.9, maxCreates = 3, stateFile = '', ownerNames = null, now = () => Date.now() }) {
    this.gr = gr;
    this.clain = clain;
    this.log = logger;
    this.notify = notify;
    this.dm = dm;
    this.announce = announce;
    this.intervalMs = intervalMs;
    this.nearCap = nearCap;
    this.maxCreates = maxCreates;
    this.stateFile = stateFile;
    /** 负责人中文名 → 英文名；没传就读状态文件旁边的 unit-owner-en.json */
    this.ownerNames = ownerNames || loadOwnerNames(stateFile);
    this.now = now;
    /** 最近一次对账的结果，/gr 显示用 */
    this.last = null;
    this.#load();
  }

  get enabled() {
    return Boolean(this.gr?.configured && this.clain?.enabled);
  }

  #load() {
    if (!this.stateFile) return;
    try {
      this.#state = { units: {}, alerts: {}, told: {}, daily: '', ...JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) };
    } catch { /* 第一次运行没有文件 */ }
  }

  #save(required = false) {
    if (!this.stateFile) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.#state, null, 2));
      fs.renameSync(tmp, this.stateFile);
    } catch (err) {
      if (required) throw err;
      this.log?.warn(`保存研究单元 key 状态失败：${err.message}`);
    }
  }

  /** 同一件事只提醒一次：key 变了（比如换了一个掩码）才再提醒 */
  #once(key, text, out) {
    if (this.#state.told[key]) return;
    this.#state.told[key] = this.now();
    out.push(text);
  }

  /** 发给研究单元负责人的那段：完整 key、怎么用、怎么查余额 */
  #keyText(u, made, quota) {
    return [
      `研究单元 ${u.code}「${u.name}」的 API key 建好了。`,
      '',
      made.key,
      '',
      `额度上限 ${usd(quota)}，按中台里这个研究单元累计换得的额度设置，用完为止。`,
      '',
      '使用方法（兼容 OpenAI SDK）：',
      '· base_url：https://endpoint.greatrouter.com/v1（国内线路 https://endpoint.wendalog.com/v1）',
      '· api_key：上面这把',
      '· 例：POST <base_url>/chat/completions，body 写 model 和 messages',
      '',
      '查 API 额度：在飞书私聊红皇后，发送 /查询额度 查看本人所在研究单元的已用和可用额度。',
      `只查本单元可发送 /查询额度 ${u.code}。无需发送 Key，请勿把 Key 粘贴到聊天中。`,
      '',
      '这把 key 也已加密存进中台「资产盘点 › 研究单元 API key」，名单内成员在研究单元页自己取用。',
      '请勿转发给名单外的人；名单有变动时红皇后会换 key。',
    ].join('\n');
  }

  /**
   * 新 key 的落地：先存进中台，再私聊研究单元负责人。
   * 返回 { line（追加到动作行的一句）, fallback（存不进中台时发给主人的完整 key） }。
   */
  async #deliver(u, made, quota, label) {
    const result = await this.#storeAndSend(u, made, quota, label);
    if (this.announce) {
      const status = result.status || '未私聊负责人，中台登记失败';
      try {
        await this.announce('研究单元 API key 变动\n' + label + ' 已创建，额度上限 ' + usd(quota) + '\n' + status);
      } catch {
        this.log?.warn('Hive 建 key 通报失败：' + u.code);
        result.line += '；Hive 通报失败';
      }
    }
    return result;
  }

  async #storeAndSend(u, made, quota, label) {
    const fallback = (why) => ({
      line: why,
      fallback: [
        `研究单元 ${label} 换了 API 额度（累计 ${usd(quota)}），还没有 key。红皇后已在 GreatRouter 建好：`,
        made.key,
        `名字 ${made.name}，上限 ${usd(quota)}。${why === '；中台没配 MCP，请手工保存' ? '' : `存进中台失败（${why.replace(/^；/, '')}），`}请在「资产盘点 › 研究单元 API key」手工保存并转告负责人；存好后红皇后会自动对上，以后换了额度自动上调上限。存好后可以删掉这条消息。`,
      ].join('\n'),
    });
    if (!this.clain || typeof this.clain.setUnitKey !== 'function') return fallback('；中台没配 MCP，请手工保存');
    let stored = null;
    try {
      stored = await this.clain.setUnitKey(u.id, made.key, undefined, made.id);
    } catch (err) {
      return fallback(`；存进中台失败：${err.message}`);
    }
    const owner = stored?.owner;
    if (!owner || (!owner.union_id && !owner.open_id)) return { status: '未私聊负责人，缺少负责人身份信息', line: '；已存进中台，中台里没有这个研究单元的负责人，请转告名单内成员' };
    if (!this.dm) return { status: '未私聊负责人，未配置私聊', line: '；已存进中台，没有配置私聊，请转告负责人' };
    const who = owner.name ? ` ${owner.name}` : '';
    try {
      await this.dm(owner, this.#keyText(u, made, quota));
      return { status: '✅ 私聊成功，已私聊发给负责人' + who, line: `；已存进中台，已私聊发给负责人${who}` };
    } catch (err) {
      // 被主人禁止私聊：不是故障，群里通报会说清楚是谁、没发
      if (/禁止私聊|不知道负责人姓名/.test(err.message)) return { status: '未私聊负责人' + who, line: `；已存进中台，未私聊负责人${who}（${err.message}）` };
      return { status: '❌ 私聊失败，请核对负责人' + who, line: `；已存进中台，但私聊负责人${who}失败：${err.message}。请转告他，或让他在研究单元页自己取用` };
    }
  }

  async #units() {
    const data = JSON.parse(await this.clain.call('read_view', { view: 'unit_api_key', limit: 500 }));
    if (!Array.isArray(data?.rows) || data.count > data.rows.length) throw new Error('Incomplete unit snapshot');
    return data.rows.map((r) => ({
      platformId: r.key_id == null ? '' : String(r.key_id),
      stalled: Boolean(r.paused_stalled),
      id: r.project_id,
      code: r.project_code || '',
      name: r.project_name || '',
      owner: r.owner_name || '',
      quota: round2(r.api_quota || 0),
      unit: r.api_unit || '',
      hasKey: Boolean(r.has_key),
      tail: hintTail(r.key_hint),
      rotateSince: r.rotate_since || null,
      rotateWho: r.rotate_who || '',
      paused: Boolean(r.paused),
    }));
  }

  /** 中台里还没办完的 key 操作（资源岗提交的新建、删除） */
  async #ops() {
    const data = JSON.parse(await this.clain.call('read_view', { view: 'unit_key_op', filters: { status: 'open' }, limit: 100 }));
    if (!Array.isArray(data?.rows) || data.count > data.rows.length) throw new Error('Incomplete key operation snapshot');
    return data.rows;
  }

  /** 办结一项 key 操作：成功写 done，失败写 failed 和原因。
   *  中台在 set_unit_key 存回 key 时会自己把「新建」单办结，这时再办结会报「没有这项待办的 key 操作」——
   *  单子已经办结，按成功处理，不报执行失败。返回 'done'（这次写进去的）或 'closed'（此前已办结/撤回）。 */
  async #finish(op, ok, note) {
    try {
      await this.clain.callAction('finish_unit_key_op', { id: op.id, ok, note: String(note || '').slice(0, 300) });
      return 'done';
    } catch (err) {
      if (/没有这项待办的 key 操作/.test(err.message)) return 'closed';
      throw err;
    }
  }

  // Persist before sending. An ambiguous response must not become a second purchase on restart.
  async #create(u) {
    const code = u.code || u.id.slice(0, 8);
    const pending = this.#state.creating ??= {};
    if (pending[code] || this.#state.units[u.id]) throw new Error('已有创建记录，等待核实，不再重建');
    pending[code] = { at: this.now() };
    this.#save(true);
    let made;
    try {
      made = await this.gr.createKey(unitKeyName(code, u.owner, this.ownerNames), u.quota, 'unit-' + code);
    } catch (err) {
      // A confirmed local capacity refusal cannot have created a remote key.
      if (/到平台上限 [0-9]+ 了/.test(err.message)) delete pending[code];
      else {
        try { await this.announce?.(code + ' 建 key 结果未确认，已暂停重复创建，请核查平台和中台绑定。'); }
        catch { this.log?.warn('创建异常通报失败'); }
      }
      this.#save();
      throw err;
    }
    delete pending[code];
    return made;
  }

  async #audit(units, keys, warnings) {
    const seen = new Map();
    for (const k of keys) {
      const code = /^unit-(P-\d+-\d+)(?:-|$)/i.exec(String(k.name).trim())?.[1]?.toUpperCase();
      if (code) seen.set(code, [...(seen.get(code) || []), String(k.id)]);
    }
    const alerts = this.#state.duplicates ??= {};
    const current = new Set();
    for (const u of units) {
      const hits = keys.filter(k => sameUnitKey(k,u));
      if (hits.length > 1) seen.set(u.code || u.id.slice(0,8), hits.map(k=>String(k.id)));
      if ((hits.length || u.hasKey) && this.#state.creating) delete this.#state.creating[u.code || u.id.slice(0,8)];
      u.duplicate = hits.length > 1;
    }
    for (const [code, ids] of seen) {
      if (ids.length < 2) continue;
      current.add(code);
      const sig = ids.sort().join(',');
      if (alerts[code] === sig) continue;
      const msg = '⚠️ ' + code + ' 在 GreatRouter 有 ' + ids.length + ' 把同单元 key，已暂停该单元自动操作。请管理员核对绑定。';
      warnings.push(msg);
      try {
        if (this.announce) { await this.announce(msg); alerts[code] = sig; }
      } catch { this.log?.warn('重复 key 通报失败，下次对账重试'); }
    }
    for (const code of Object.keys(alerts)) if (!current.has(code)) delete alerts[code];
    this.#save();
  }

  async ownerDecrease(args, identity) {
    if (this.#running) throw new Error('对账中，请稍后再试');
    const [code, value] = args;
    if (args.length !== 2 || !/^P-\d+-\d+$/.test(code) || !/^\d+(?:\.\d{1,2})?$/.test(value) || !(Number(value)>0)) {
      throw new Error('用法 /gr 降额 P-xx-xx 金额（美元）');
    }
    const matches = (await this.#units()).filter(u => u.code === code);
    const u = matches[0];
    if (matches.length !== 1 || !u.hasKey || !USD.test(u.unit)) throw new Error('中台绑定不明确');
    const list = (await this.gr.listKeys()).filter(k => sameUnitKey(k,u));
    const k = list[0];
    if (list.length !== 1 || (u.platformId ? k.id !== u.platformId : !u.tail || k.tail !== u.tail)) throw new Error('无法唯一核对 key，未操作');
    if (k.limit != null && Number(value) >= k.limit) throw new Error('目标须低于当前上限');
    await this.gr.setLimit(k.id, Number(value), {...identity, code, amount:Number(value), expected:k.limit});
    return code + ' 已按管理员指令调至 ' + usd(value);
  }

  async #doOps(units, keys, actions, warnings, secrets, attempted, deliveries) {
    let ops = [];
    try {
      ops = await this.#ops();
    } catch (err) {
      this.log?.warn(`读中台的 key 操作失败：${err.message}`);
      if (this.clain.reportApiHeartbeat) throw err;
      return 0;
    }
    for (const op of ops) {
      const u = units.find((x) => x.id === op.project_id) || {
        id: op.project_id, code: op.project_code || '', name: op.project_name || '', quota: 0, unit: '', hasKey: false, paused: false,
      };
      const label = `${u.code}「${u.name}」`;
      const fail = async (why) => {
        try { await this.#finish(op, false, why); } catch (err) { warnings.push(`${label} 的 key 操作办结失败：${err.message}`); }
        warnings.push(`${label} 的 key 操作没能办成：${why}`);
      };
      try {
        if (u.duplicate) { await fail('存在重复 key，禁止自动操作'); continue; }
        if (op.op === 'create') {
          if (attempted.has(u.id)) { await fail('本轮已尝试创建，不重复建'); continue; }
          if (u.paused) { await fail('对账已暂停，先恢复再建'); continue; }
          if (!(u.quota > 0)) { await fail('研究单元没有 API 额度'); continue; }
          if (!USD.test(u.unit)) { await fail(`额度按「${u.unit}」计，GreatRouter 的上限按美元设，对不上`); continue; }
          // 已经有 key 就不能再建一个：中台记着（has_key），或者平台上已有同名的（上次建好还没存进中台）
          if (u.hasKey) { await fail('中台里这个研究单元已经有 key，不重复建'); continue; }
          const sameName = keys.filter((k) => sameUnitKey(k, u));
          if (sameName.length) { await fail(`平台上已经有 key「${sameName[0].name}」（尾号 ${sameName[0].tail || '看不出'}），不重复建；存进中台或删掉后再试`); continue; }
          attempted.add(u.id);
          const made = await this.#create(u);
          this.#state.units[u.id] = { keyId: made.id, name: made.name, tail: made.tail, createdAt: this.now() };
          this.#save();
          const sent = await this.#deliver(u, made, u.quota, label);
          this.log?.info(`${label} 按资源岗的要求建了 key「${made.name}」（尾号 ${made.tail}）：${sent.line.replace(/^；/, '')}`);
          if (sent.fallback) secrets.push(sent.fallback);
          actions.push(`${label} 按资源岗的要求建了 key「${made.name}」（尾号 ${made.tail}），上限 ${usd(u.quota)}${sent.line}`);
          deliveries.add(actions.at(-1));
          await this.#finish(op, true, `建了 key「${made.name}」（尾号 ${made.tail}），上限 ${usd(u.quota)}`);
        } else if (op.op === 'quota') {
          u.ticketHandled = true;
          if (u.paused || !u.hasKey || !USD.test(op.api_unit || u.unit)) { await fail('未绑定可用的美元 key 或已暂停'); continue; }
          const target = round2(op.api_quota);
          const id = String(op.current_key_id || u.platformId || op.key_id || '');
          let hits = id ? keys.filter(k => k.id === id) : keys.filter(k => u.tail && k.tail === u.tail);
          if (!id && !hits.length) hits = keys.filter(k => sameUnitKey(k, u) && !k.tail);
          if (hits.length !== 1 || !Number.isFinite(target) || target <= 0 || (u.platformId && u.platformId !== id)) {
            await fail('无法唯一核实平台 key 或额度，请检查绑定'); continue;
          }
          const key = hits[0];
          if (!Number.isFinite(key.limit) || target < key.limit) {
            await fail('禁止自动降额，原上限保持不变。需管理员明确指定降额'); continue;
          }
          if (target > key.limit) {
            await this.gr.setLimit(key.id, target);
            actions.push(label + ' 已按工单调整上限至 ' + usd(target));
          }
          u.quota = target;
          await this.#finish(op, true, '已核对额度上限');
        } else if (op.op === 'delete') {
          await fail('禁止自动删除或停用 key，请管理员核实');
        } else await fail('未知操作，未修改任何 key');
      } catch (err) {
        await fail(err.message);
      }
      this.#save();
    }
    return ops.length;
  }

  /**
   * 对一次账。manual：主人发 /gr 对账 触发，调了哪些上限直接回给主人，不再私聊；新建的 key 总是私聊（不发到群里）。
   * 返回 { at, units, owners, actions, warnings }。
   */
  run({ manual = false } = {}) {
    if (this.#running) return this.#running;
    this.#running = this.#run(manual).finally(() => { this.#running = null; });
    return this.#running;
  }

  async #run(manual) {
    const actions = [];
    const warnings = [];
    const notes = [];
    const secrets = [];
    const units = await this.#units();
    let keys = await this.gr.listKeys();
    if (this.clain.reportApiHeartbeat && !keys.length && units.some(u => u.hasKey && !u.paused)) {
      throw new Error('GreatRouter 返回空列表，中台仍有已绑定 key，暂停本轮对账');
    }
    // 先办资源岗在中台提交的操作（新建、删除 key），办完的单元在本轮按最新状态处理
    await this.#audit(units, keys, warnings);
    const attempted = new Set();
    const deliveries = new Set();
    const did = await this.#doOps(units, keys, actions, warnings, secrets, attempted, deliveries);
    if (did) keys = await this.gr.listKeys(); // 操作改过平台的 key，重新取一份，免得下面把刚建的又建一遍
    const byId = new Map(keys.map((k) => [k.id, k]));
    /** keyId → 研究单元 */
    const owners = new Map();
    let creates = 0;

    // 暂停的单元（删过 key）不参与对账；它们留下的 key 也别当成「个人的老 key」去提醒
    const pausedKeys = new Set();
    const pausedNames = [];
    for (const u of units) {
      if (!u.paused) continue;
      if (u.tail) pausedKeys.add(u.tail);
      if (u.code) pausedNames.push(`unit-${u.code}`);
    }
    for (const u of units) {
      if (u.duplicate || u.paused) continue; // 删除 key 后暂停对账：不重建、不调上限、不提醒
      if (!(u.quota > 0)) continue;
      const label = `${u.code}「${u.name}」`;
      if (!USD.test(u.unit)) {
        this.#once(`unit:${u.id}:${u.unit}`, `${label} 的额度按「${u.unit}」计，GreatRouter 的上限按美元设，对不上，没有自动处理。`, warnings);
        continue;
      }
      const pending = this.#state.units[u.id];
      let key = null;
      if (u.hasKey) {
        // 官方 /api/v1/keys 不返回完整 key，认不出尾号；我们建的 key 名字是 unit-<编号>[-<英文名>]，按名字认
        let hits = u.platformId ? keys.filter(k => k.id === u.platformId) : u.tail ? keys.filter((k) => k.tail === u.tail) : [];
        if (!u.platformId && !hits.length) hits = keys.filter((k) => sameUnitKey(k, u));
        if (hits.length !== 1) {
          this.#once(`missing:${u.id}:${u.tail}`, hits.length
            ? `${label} 在中台存的 key 尾号 ${u.tail}，GreatRouter 上有 ${hits.length} 个 key 是这个尾号，认不出是哪个，没有自动调上限。`
            : `${label} 在中台存的 key（尾号 ${u.tail || '看不出'}）在 GreatRouter 上找不到，没有自动调上限。是不是在平台上删了，或者存的是别的账号的 key？`, warnings);
          continue;
        }
        key = hits[0];
        if (pending) {
          if (pending.keyId !== key.id && byId.has(pending.keyId)) {
            this.#once(`unused:${pending.keyId}`, `${label} 在中台存的是尾号 ${key.tail} 的 key，红皇后之前建的「${pending.name}」（尾号 ${pending.tail}）没用上。不用的话到 GreatRouter 控制台删掉。`, warnings);
          }
          delete this.#state.units[u.id];
        }
      } else if (pending && byId.has(String(pending.keyId))) {
        key = byId.get(String(pending.keyId));
      } else if (keys.some((k) => sameUnitKey(k, u))) {
        // 平台上有同名 key（old 或带英文名的），但本地不记得建过（状态文件换过、删过）：认它，不再建第二个
        const existing = keys.find((k) => sameUnitKey(k, u));
        key = existing;
        this.#state.units[u.id] = { keyId: existing.id, name: existing.name, tail: existing.tail, createdAt: this.now() };
        this.#save();
      } else if (attempted.has(u.id) || pending || this.#state.creating?.[u.code || u.id.slice(0,8)]) {
        if (!attempted.has(u.id)) this.#once('uncertain:'+u.id, label+' 有建 key 记录但尚未核实，已暂停自动重建。', warnings);
        // A failed or ambiguous create must not be retried during the same reconciliation.
        continue;
      } else if (creates >= this.maxCreates) {
        warnings.push(`${label} 换了额度还没有 key，这一轮建的 key 已经够多了，下一轮再建。`);
        continue;
      } else {
        try {
          const made = await this.#create(u);
          creates += 1;
          this.#state.units[u.id] = { keyId: made.id, name: made.name, tail: made.tail, createdAt: this.now() };
          this.#save();
          owners.set(made.id, u);
          // 存进中台 + 私聊负责人。存不进去才退回原来的做法：把完整 key 私聊给主人，由主人手工保存
          const sent = await this.#deliver(u, made, u.quota, label);
          actions.push(`${label} 建了 key「${made.name}」（尾号 ${made.tail}），上限 ${usd(u.quota)}${sent.line}`);
          deliveries.add(actions.at(-1));
          if (sent.fallback) secrets.push(sent.fallback);
        } catch (err) {
          warnings.push(`${label} 换了额度还没有 key，自动建 key 失败：${err.message}`);
        }
        continue;
      }

      owners.set(key.id, u);
      if (!u.stalled && !u.ticketHandled && Number.isFinite(key.limit) && u.quota > key.limit) {
        await this.gr.setLimit(key.id, u.quota);
        actions.push(label + ' 的 key 上限 ' + usd(key.limit) + ' → ' + usd(u.quota));
      }
      if (!u.hasKey) {
        const ago = this.now() - (pending?.createdAt || this.now());
        if (ago > 86_400_000) this.#once(`store:${u.id}:${Math.floor(ago / 86_400_000)}`, `${label} 的 key「${pending.name}」（尾号 ${pending.tail}）建好一天多了，中台里还没存。完整 key 在之前的私聊里。`, notes);
      }
      if (u.rotateSince) {
        this.#once(`rotate:${u.id}:${u.rotateSince}`, `${label} 待换 key（${u.rotateWho || '有人'} 移出了名单）。现在要手工换：在 GreatRouter 建新 key、作废旧 key，新 key 存进中台。`, notes);
      }
    }

    // 个人的老 key：只盯着。状态里的键一律用字符串：控制台接口的编号是数字，Map 里按数字存、Object.keys 取出来是字符串，
    // 不统一就会每轮把刚设的提醒当成「key 已经不在列表里」删掉，于是同一条提醒每 10 分钟重发一次。
    const pendingIds = new Set(Object.values(this.#state.units).map((p) => String(p.keyId)));
    const near = [];
    for (const k of keys) {
      const id = String(k.id);
      if (owners.has(k.id) || pendingIds.has(id)) continue;
      if (pausedKeys.has(k.tail) || pausedNames.some((b) => k.name === b || String(k.name || '').startsWith(`${b}-`))) continue; // 暂停单元留下的 key，不提醒
      if (k.limit == null) {
        this.#once(`unlimited:${id}`, `个人 key「${k.name}」没有设上限，拿到它的人能花光整个账户余额。`, notes);
        continue;
      }
      if (k.spent >= k.limit * this.nearCap) {
        if (this.#state.alerts[id] !== k.limit) {
          near.push(k);
          this.#state.alerts[id] = k.limit;
        }
      } else if (this.#state.alerts[id] != null) {
        delete this.#state.alerts[id];
      }
    }
    for (const id of Object.keys(this.#state.alerts)) if (!byId.has(id)) delete this.#state.alerts[id];
    if (near.length) {
      notes.push([
        `这些个人 key 快用完了（已花到上限的 ${Math.round(this.nearCap * 100)}% 以上）：`,
        ...near.map((k) => `· ${k.name}：已花 ${usd(k.spent)} / 上限 ${usd(k.limit)}`),
        '要加额度请到 GreatRouter 控制台改，红皇后不动个人 key。',
      ].join('\n'));
    }

    this.#save();
    this.last = { at: this.now(), units: units.filter((u) => u.quota > 0), owners, actions, warnings };
    // 换了上限、建了新 key、私聊了谁：通报到群里，主人一眼能看到通知了谁
    const changes = actions.filter(action => !deliveries.has(action));
    if (this.announce && changes.length) {
      try {
        await this.announce(`研究单元 API key 变动：\n${changes.map((a) => `· ${a}`).join('\n')}`);
      } catch (err) {
        this.log?.warn(`研究单元 key 变动通报失败：${err.message}`);
      }
    }
    for (const text of secrets) await this.notify?.(text, { remember: false }); // 带完整 key：不进对话上下文
    const tell = manual ? notes : [...(actions.length ? [`研究单元 API key 已自动调整：\n${actions.map((a) => `· ${a}`).join('\n')}`] : []), ...warnings, ...notes];
    for (const text of tell) await this.notify?.(text);
    if (actions.length || warnings.length) this.log?.info(`研究单元 key 对账：${[...actions, ...warnings].join('；')}`);
    if (this.clain.reportApiHeartbeat) {
      const active = this.last.units.filter(u => !u.paused);
      const matched = new Set([...owners.values()].map(u => u.id));
      const unresolved = active.filter(u => !matched.has(u.id)).length;
      if(this.clain.work) {
        const current=new Set(active.filter(u=>!matched.has(u.id) && /^P-\d+-\d+$/.test(u.code)).map(u=>'API Key 未匹配 '+u.code));
        // Disappearing from the active list is not evidence of a successful match.
        for(const u of active) {
          if(matched.has(u.id) && /^P-\d+-\d+$/.test(u.code)) await this.clain.work.observe('API Key 未匹配 '+u.code,null);
        }
        for(const name of current) await this.clain.work.observe(name,new Error('未匹配'),{threshold:1});
      }
      const summary = '停滞标记 ' + active.filter(u => u.stalled).length + ' 个，核对 ' + active.length + ' 个单元，未匹配 ' + unresolved + ' 个，操作 ' + actions.length + ' 项，警告 ' + warnings.length + ' 项';
      await this.clain.reportApiHeartbeat(summary);
      this.log?.info('API 对账心跳已上报：' + summary);
    }
    return { ...this.last, notes };
  }

  /** 定时对账。GreatRouter 没登录时跳过（不在后台触发邮箱验证码登录）；主账户授权过就不用控制台的登录令牌。 */
  async tick() {
    if (!this.enabled || !(this.gr.loggedIn || this.gr.oauthReady)) return null;
    try {
      const r = await this.run();
      this.#failing = false;
      await this.clain.work?.observe('API 额度对账',null);
      return r;
    } catch (err) {
      this.log?.warn(`研究单元 key 对账失败：${err.message}`);
      if(this.clain.work) await this.clain.work.observe('API 额度对账',err,{threshold:1});
      else if (!this.#failing) await this.notify?.(`研究单元 API key 对账失败：${err.message}\n之后每轮还会再试，恢复前不再提醒。`);
      this.#failing = true;
      return null;
    }
  }

  /**
   * 每天中午 12:00（北京时间）私聊主人一份 API 用量日报：研究单元的 key 已用多少、上限多少，个人的 key 单列。
   * 同一天只发一次（发过的日期落盘，重启不重复发）；过了宽限窗口才启动就不补发。
   */
  async reportTick(now = this.now()) {
    if (!this.enabled || this.#reporting) return null;
    if (!(this.gr?.loggedIn || this.gr?.oauthReady)) return null; // 没登录先别去碰平台
    const { day, minutes } = beijingClock(now);
    if (minutes < DAILY_AT || minutes >= DAILY_AT + DAILY_GRACE) return null;
    if (this.#state.daily === day) return null;
    this.#reporting = true;
    try {
      const units = await this.#units();
      const keys = await this.gr.listKeys();
      let balance = null;
      try { balance = await this.gr.me(); } catch (err) { this.log?.warn(`API 用量日报取账户余额失败：${err.message}`); }
      await this.notify?.(buildUsageReport(units, keys, { day, balance }));
      this.#state.daily = day;
      this.#save();
      this.log?.info(`API 用量日报已发给主人（${day}）`);
      return { day, units: units.length, keys: keys.length };
    } finally {
      this.#reporting = false;
    }
  }

  // Poll only the open queue. Re-read it inside the serialized reconciliation
  // so an overlapping manual or scheduled run cannot replay an old ticket.
  async pollOrders() {
    if (!this.enabled || !this.intervalMs || this.#running || this.#polling ||
        !(this.gr.loggedIn || this.gr.oauthReady)) return null;
    this.#polling = true;
    try {
      const pending = await this.#ops();
      if (this.#pollFailed) {
        await this.clain.work?.observe('API 兑换工单查询', null);
        this.#pollFailed = false;
      }
      if (this.#running || !pending.some(op => op.status === 'open' &&
          (op.op === 'quota' || op.op === 'create'))) return null;
      this.log?.info('发现待办理 API 兑换工单，提前对账');
      return await this.tick();
    } catch (err) {
      this.log?.warn('API 兑换工单查询失败，下一分钟重试');
      if (!this.#pollFailed) {
        await this.clain.work?.observe('API 兑换工单查询', err, {threshold:1});
        this.#pollFailed = true;
      }
      return null;
    } finally {
      this.#polling = false;
    }
  }

  start() {
    if (!this.enabled) return;
    if (!this.#timer && !this.#firstTimer && this.intervalMs) {
      this.log?.info('API 兑换工单每分钟检查一次，启动时立即检查');
      void this.pollOrders().catch(() => this.log?.warn('API 兑换检查异常'));
      const go = async (retry = true) => {
        const result = await this.tick().catch(err => this.log?.warn('API sync: ' + err.message));
        if (!result && retry && this.#firstTimer && this.intervalMs > 300000) {
          this.#retryTimer = setTimeout(() => void go(false), 300000);
          this.#retryTimer.unref?.();
        }
      };
      // 第一次等到下一个整点档（北京时间的 00:00 起算），之后按同一间隔走；重启不会打乱
      const delay = nextSlotMs(this.intervalMs, this.now());
      this.#firstTimer = setTimeout(() => {
        go();
        this.#timer = setInterval(go, this.intervalMs);
        this.#timer.unref?.();
      }, delay);
      this.#firstTimer.unref?.();
    }
    if (!this.#reportTimer) {
      this.#reportTimer = setInterval(() => {
        void this.pollOrders().catch(() => this.log?.warn('API 兑换检查异常'));
        this.reportTick().catch((err) => this.log?.warn(`API 用量日报出错：${err.message}`));
      }, 60_000);
      this.#reportTimer.unref?.();
    }
  }

  stop() {
    clearTimeout(this.#retryTimer);
    clearTimeout(this.#firstTimer);
    clearInterval(this.#timer);
    clearInterval(this.#reportTimer);
    this.#timer = null;
    this.#firstTimer = null;
    this.#reportTimer = null;
  }

  /** /gr 状态 用：某个 key 属于哪个研究单元（没对上的算个人） */
  ownerOf(keyId) {
    const u = this.last?.owners.get(keyId);
    if (u) return `研究单元 ${u.code}`;
    const p = Object.entries(this.#state.units).find(([, v]) => v.keyId === keyId);
    return p ? '研究单元（待存进中台）' : '';
  }

  statusRow() {
    if (!this.enabled) return ['研究单元 key', '未开启（要配中台 MCP）'];
    if (!this.last) return ['研究单元 key', `工单每分钟检查，尚未全量对账（每 ${Math.round(this.intervalMs / 60_000)} 分钟一次，/gr 对账 立即对）`];
    const pending = Object.keys(this.#state.units).length;
    return ['研究单元 key', `${this.last.units.length} 个研究单元换过额度${pending ? `，${pending} 个 key 待存进中台` : ''}；上次对账 ${fmtTime(this.last.at)}`];
  }
}
