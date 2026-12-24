import fs from 'node:fs';

const unbound = '暂时无法核实你的飞书账号与中台成员身份，请联系管理员核对绑定。无需发送 Key。';
const unavailable = '没有可查询的研究单元。请核对编号和当前成员名单。';
const unknown = '暂时无法核实这把 Key 的额度，请联系管理员。';
const codePattern = /^P-\d{2,}-\d{2,}$/;
const one = rows => rows.length === 1 ? rows[0] : null;

async function rows(clain, view, filters = {}) {
  const data = JSON.parse(await clain.call('read_view', { view, filters, limit: 500 }));
  if (!Array.isArray(data?.rows) || Number(data.count) !== data.rows.length) throw new Error('Incomplete roster');
  return data.rows;
}

function dollars(value) {
  return '$' + (value / 100000).toFixed(5).replace(/(\.\d\d\d*?)0+$/, '$1');
}

export function formatBudget(k) {
  const { limit, used, remaining, available } = k;
  if (![limit, used, remaining, available].every(Number.isSafeInteger) ||
      limit <= 0 || used < 0 || available < 0 || remaining < available) return unknown;
  const pct = 100 * used / limit;
  const usage = pct > 0 && pct < 0.01 ? '<0.01' : pct.toFixed(2);
  return [
    `额度上限 ${dollars(limit)} · 已用 ${dollars(used)}（${usage}%）`,
    `剩余 ${dollars(remaining)} · 当前可用 ${dollars(available)}`,
    available < remaining ? '当前可用额度已扣除进行中请求的占用。' : '',
  ].filter(Boolean).join('\n');
}

// Never match an unbound key by its label alone. Older portal records lack key_id;
// pin the original platform ID and invalidate it on any replacement.
function renderUnit(u, all, budgets, legacy) {
  if (u.has_key === false) return '尚未登记 API Key。';
  if (u.has_key !== true || u.rotate_since || u.paused !== false) return unknown;
  const saved = legacy?.[u.project_id];
  const id = u.key_id ? String(u.key_id) :
    (saved?.at && saved.at === u.key_set_at && saved.hint === u.key_hint ? saved.id : '');
  if (!id || all.some(other => other.project_id !== u.project_id &&
      String(other.key_id || legacy?.[other.project_id]?.id || '') === id)) return unknown;
  const base = 'unit-' + u.project_code.toLowerCase();
  const key = one(budgets.filter(b => b.name === base || b.name.startsWith(base + '-')));
  if (!key || key.id !== id || budgets.filter(b => b.id === id).length !== 1) return unknown;
  if (key.status !== 'active') return 'Key 当前不可用，请联系管理员。';
  return formatBudget(key);
}

export class MemberQuota {
  constructor({ gr, clain, feishu, contacts, file }) {
    Object.assign(this, { gr, clain, feishu, contacts, file });
  }

  // Bootstrap once from the configured internal roster. Never transfer an existing binding.
  async bindNewMember(chatId, openId) {
    if (!/^ou_[a-zA-Z0-9]+$/.test(openId) || !this.feishu.request) return false;
    const path = '/im/v1/chats/' + encodeURIComponent(chatId);
    const [info, directory] = await Promise.all([
      this.feishu.request('GET', path), rows(this.clain, 'person_pick'),
    ]);
    if (info?.data?.external !== false) return false;
    const group = [];
    let token = '';
    for (let page = 0; page < 20; page++) {
      const {data} = await this.feishu.request('GET', path + '/members', {
        query: {member_id_type:'open_id', page_size:100, page_token:token},
      });
      if (!Array.isArray(data?.items)) return false;
      group.push(...data.items);
      if (data.has_more === false) break;
      if (!data.page_token || page === 19) return false;
      token = data.page_token;
    }
    const member = one(group.filter(m => m.member_id === openId));
    if (!member?.name?.trim() || member.is_agent !== false || !member.tenant_key ||
        !one(group.filter(m => m.name === member.name))) return false;
    const person = one(directory.filter(p => p.name === member.name));
    if (!person?.id || person.linked !== true || !person.user_id ||
        !one(directory.filter(p => p.user_id === person.user_id)) ||
        (this.contacts && !this.contacts.canDm(person.name))) return false;
    // Re-read after network I/O. Keep the write synchronous and atomic across concurrent DMs.
    const state = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    if (state.chatId !== chatId) return false;
    if (Object.hasOwn(state.people, openId)) return state.people[openId] === person.user_id;
    if (Object.values(state.people).includes(person.user_id) ||
        !group.some(m => m.tenant_key === member.tenant_key && Object.hasOwn(state.people,m.member_id))) return false;
    state.people[openId] = person.user_id;
    const tmp = this.file + '.' + process.pid + '.' + Date.now() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), {flag:'wx', mode:0o600});
    try { fs.renameSync(tmp, this.file); }
    catch (err) { fs.unlinkSync(tmp); throw err; }
    return true;
  }

  async query(openId, code = '', { verified, partial, delayMs = 2500 } = {}) {
    let state = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    if (!state.chatId || !openId) return unbound;
    if (!Object.hasOwn(state.people, openId)) {
      if (!await this.bindNewMember(state.chatId, openId)) return unbound;
      state = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    }
    const { chatId, people, legacy } = state;
    const userId = Object.hasOwn(people, openId) && people[openId];
    if (!userId || !chatId || Object.values(people).filter(id => id === userId).length !== 1) return unbound;
    // IDs authorize the lookup. Names are only a veto on stale/ambiguous bindings.
    const [group, directory, projects, memberships] = await Promise.all([
      this.feishu.listChatMembers(chatId), rows(this.clain, 'person_pick'),
      rows(this.clain, 'project', { owner_id: userId }),
      rows(this.clain, 'project_member', { user_id: userId }),
    ]);
    const person = one(directory.filter(p => p.user_id === userId));
    const member = one(group.filter(m => m.open_id === openId));
    if (!person?.name || !person.id || person.linked !== true || member?.name !== person.name ||
        !one(directory.filter(p => p.name === person.name)) || !one(group.filter(m => m.name === person.name))) return unbound;
    if (this.contacts && !this.contacts.canDm(person.name)) return null;

    // Match on_unit_roster: owner or a currently linked direct unit member.
    // The MCP token's can_get flag belongs to the operator and is never used here.
    verified?.();
    const [units, quotas] = await Promise.all([
      rows(this.clain, 'unit_api_key').catch(() => null),
      rows(this.clain, 'cluster_quota').catch(() => null),
    ]);
    const ids = new Set(projects.filter(p => p.owner_id === userId).map(p => p.id));
    for (const m of memberships) {
      if (m.user_id === userId && m.person_id === person.id && m.linked === true && m.left_on === null) ids.add(m.project_id);
    }
    if (!units && !quotas) throw new Error('Quota views unavailable');
    const all = [...(units || []), ...(quotas || [])];
    const mine = new Map();
    for (const u of all) {
      const {project_id: id, project_code: key} = u;
      if (!id || !ids.has(id) || !codePattern.test(key) || (code && code !== key)) continue;
      if (all.some(x => (x.project_id === id) !== (x.project_code === key))) continue;
      const api = one(units?.filter(x => x.project_id === id) || []);
      const gpu = one(quotas?.filter(x => x.project_id === id) || []);
      const qos = 'unit_' + key.toLowerCase().replaceAll('-', '_');
      const verified = gpu?.qos === qos && Array.isArray(gpu.members) &&
        one(gpu.members.filter(m => m?.user_id === userId));
      if (api || verified) mine.set(key, {api, gpu: verified ? gpu : null});
    }
    if (!mine.size) return unavailable;
    const keys = [...mine.keys()].sort();
    let sentGpu = false;
    let budgets = [];
    if ([...mine.values()].some(x => x.api?.has_key === true)) {
      const pending = Promise.resolve().then(() => this.gr.listBudgets()).catch(() => []);
      if (partial && keys.some(key => mine.get(key).gpu)) {
        let timer;
        const slow = new Promise(resolve => { timer = setTimeout(() => resolve(true), delayMs); });
        const showGpu = await Promise.race([pending.then(() => false), slow]);
        clearTimeout(timer);
        if (showGpu) {
          sentGpu = await partial('共享 QOS（GPU 卡时，中台同步值）\n\n' +
            keys.map(key => unitHeader(key, mine.get(key)) + '\n' + formatGpu(mine.get(key).gpu)).join('\n\n') +
            '\n\nAPI 额度仍在查询，稍后单独回复。');
        }
      }
      budgets = await pending;
    }
    return (sentGpu ? '研究单元 API 额度（美元）\n\n' : '研究单元 API 额度（美元）与共享 QOS（GPU 卡时，中台同步值）\n\n') +
      keys.map(key => {
        const {api, gpu} = mine.get(key);
        const money = api ? renderUnit(api, units, budgets, legacy) : 'API 额度暂无可靠数据。';
        const header = unitHeader(key, {api, gpu});
        return (sentGpu ? [header, money] : [header, money, formatGpu(gpu)]).join('\n');
      }).join('\n\n');
  }
}

function formatGpu(q) {
  const fields = ['granted_hours', 'used_hours', 'left_hours', 'expired_hours'];
  if (!q || !fields.every(k => /^\d+(?:\.\d+)?$/.test(String(q[k])) && Number.isFinite(Number(q[k])))) {
    return 'QOS 暂无可核实的卡时数据。';
  }
  const [total, used, left, expired] = fields.map(k => Number(q[k]));
  return 'QOS ' + q.qos + (q.paused === true ? '（已暂停）' : '') +
    ' · 剩余 ' + left + ' 卡时\n累计发放 ' + total + ' · 已用 ' + used + ' · 已过期 ' + expired;
}

// Use only the already authorized unit and its verified portal roster.
function unitHeader(code, {api, gpu}) {
  const clean = value => typeof value === 'string'
    ? value.replace(/[\s<>\u0000-\u001f]+/g, ' ').trim() : '';
  const title = clean(gpu?.project_name) || clean(api?.project_name);
  const names = new Map();
  for (const member of gpu?.members || []) {
    const name = clean(member?.name);
    if (!name) continue;
    const id = member.user_id || name;
    names.set(id, {name, owner: member.owner === true || names.get(id)?.owner === true});
  }
  const members = [...names.values()].sort((a,b) => Number(b.owner) - Number(a.owner))
    .map(m => m.name + (m.owner ? '（负责人）' : ''));
  return code + (title ? '「' + title + '」' : '') + '\n成员：' +
    (members.join('、') || '暂无可核实名单');
}
