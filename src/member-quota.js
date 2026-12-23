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

  async query(openId, code = '') {
    const { chatId, people, legacy } = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    const userId = Object.hasOwn(people, openId) && people[openId];
    if (!userId || !chatId || Object.values(people).filter(id => id === userId).length !== 1) return unbound;
    // IDs authorize the lookup. Names are only a veto on stale/ambiguous bindings.
    const [group, directory] = await Promise.all([
      this.feishu.listChatMembers(chatId), rows(this.clain, 'person_pick'),
    ]);
    const person = one(directory.filter(p => p.user_id === userId));
    const member = one(group.filter(m => m.open_id === openId));
    if (!person?.name || !person.id || person.linked !== true || member?.name !== person.name ||
        !one(directory.filter(p => p.name === person.name)) || !one(group.filter(m => m.name === person.name))) return unbound;
    if (this.contacts && !this.contacts.canDm(person.name)) return null;

    // Match on_unit_roster: owner or a currently linked direct unit member.
    // The MCP token's can_get flag belongs to the operator and is never used here.
    const [projects, memberships, units] = await Promise.all([
      rows(this.clain, 'project', { owner_id: userId }),
      rows(this.clain, 'project_member', { user_id: userId }),
      rows(this.clain, 'unit_api_key'),
    ]);
    const ids = new Set(projects.filter(p => p.owner_id === userId).map(p => p.id));
    for (const m of memberships) {
      if (m.user_id === userId && m.person_id === person.id && m.linked === true && m.left_on === null) ids.add(m.project_id);
    }
    const mine = units.filter(u => u.project_id && ids.has(u.project_id) && codePattern.test(u.project_code) &&
      (!code || u.project_code === code) && one(units.filter(x => x.project_code === u.project_code)))
      .sort((a,b) => a.project_code.localeCompare(b.project_code));
    if (!mine.length) return unavailable;
    const budgets = mine.some(u => u.has_key === true) ? await this.gr.listBudgets() : [];
    return '研究单元 API 额度（美元）\n\n' + mine.map(u =>
      u.project_code + '\n' + renderUnit(u, units, budgets, legacy)).join('\n\n');
  }
}
